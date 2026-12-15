using Foxwarm.Hosted.Blobs;

namespace Foxwarm.Hosted.Operator;

internal sealed partial class OperatorStore
{
    private async Task RecoverTransfersAsync(CancellationToken ct)
    {
        var sweep = new ObjectSweep();
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await MaintainTransfersAsync(sweep, ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (Exception error) when (!ct.IsCancellationRequested)
            {
                Console.Error.WriteLine(
                    $"[operator] Cannot advance transfer cleanup: {error.Message}"
                );
            }
            try
            {
                await Task.Delay(TimeSpan.FromSeconds(2), ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
        }
    }

    internal Task MaintainTransfersAsync(CancellationToken ct) =>
        MaintainTransfersAsync(new ObjectSweep(), ct);

    private async Task MaintainTransfersAsync(ObjectSweep sweep, CancellationToken ct)
    {
        sweep.BeginRound();
        var after = (Tenant: 0, Job: Guid.Empty, Attempt: 0);
        while (true)
        {
            var page = await AdvanceTransferPageAsync(sweep, after, ct);
            if (page is null)
                break;
            after = page.Value;
        }
        sweep.EndRound();
    }

    // A retained namespace or a destination mismatch must not starve later attempts.
    private async Task<(int, Guid, int)?> AdvanceTransferPageAsync(
        ObjectSweep sweep,
        (int Tenant, Guid Job, int Attempt) after,
        CancellationToken ct
    )
    {
        var pending = await database.ClusterAsync(
            async (tx, token) =>
            {
                using var cmd = tx.Command(
                    """
                    SELECT x.tenant_id,x.job_id,x.attempt,coalesce(t.object_identity,t.name)
                    FROM operator_transfers x JOIN tenants t USING(tenant_id) JOIN tenant_leases l USING(tenant_id)
                    WHERE t.state<>'deleting' AND (x.due<=clock_timestamp() OR x.owner_epoch<>l.epoch)
                        AND (x.owner_epoch IS DISTINCT FROM l.epoch OR l.state<>'active' OR l.expires_at<=clock_timestamp())
                        AND (x.tenant_id,x.job_id,x.attempt)>($1,$2,$3)
                    ORDER BY x.tenant_id,x.job_id,x.attempt LIMIT 64
                    """,
                    after.Tenant,
                    after.Job,
                    after.Attempt
                );
                await using var reader = await cmd.ExecuteReaderAsync(token);
                var page = new List<(int Tenant, Guid Job, int Attempt, string Identity)>();
                while (await reader.ReadAsync(token))
                    page.Add(
                        (
                            reader.GetInt32(0),
                            reader.GetGuid(1),
                            reader.GetInt32(2),
                            reader.GetString(3)
                        )
                    );
                return page;
            },
            ct
        );
        foreach (var row in pending)
        {
            try
            {
                Task<object?> Advance(bool empty) =>
                    database.ClusterAsync(
                        (tx, token) =>
                            Scalar(
                                tx,
                                "SELECT foxwarm_transfer_maintenance($1,$2,$3,$4)",
                                token,
                                row.Tenant,
                                row.Job,
                                row.Attempt,
                                empty
                            ),
                        ct
                    );
                if (await Advance(false) is not string destination)
                    continue;
                if (
                    deletionS3 == null
                    || destination
                        != S3BlobStore.Destination(
                            deletionS3.Endpoint.AbsoluteUri,
                            deletionS3.Bucket
                        )
                )
                    throw new InvalidDataException("Unexpected transfer storage destination.");
                if (
                    await sweep.SweepAsync(
                        deletionS3,
                        row.Tenant,
                        false,
                        row.Identity,
                        ct,
                        suffix: $"agent-transfers/{row.Job:D}/{row.Attempt}/"
                    )
                )
                    await Advance(true);
            }
            catch (Exception error) when (!ct.IsCancellationRequested)
            {
                Console.Error.WriteLine(
                    $"[operator] Transfer cleanup for tenant {row.Tenant} remains pending: {error.Message}"
                );
            }
        }
        return pending.Count < 64
            ? null
            : (pending[^1].Tenant, pending[^1].Job, pending[^1].Attempt);
    }
}
