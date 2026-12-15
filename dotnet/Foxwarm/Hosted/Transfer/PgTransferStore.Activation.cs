using System.Buffers;
using System.Diagnostics;
using System.Security.Cryptography;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Limits;
using Foxwarm.Sessions;
using Foxwarm.Transfer;

namespace Foxwarm.Hosted.Transfer;

internal sealed partial class PgTransferStore
{
    private static string Pending(Guid id) => "pending:" + id.ToString("D");

    // The first database transaction after taking a fresh grant owns recovery. A complete
    // receipt and the installed rows committed together; neither can be replayed here.
    internal async Task ActivateAsync(CancellationToken lifetime)
    {
        var job = Occupied();
        if (job?.Import == null || !job.Committing)
            return;
        if (job.State != "confirmed")
        {
            FailAttempt(
                job,
                new(
                    409,
                    "interrupted",
                    "The attempt was interrupted. Review a fresh preview to retry."
                )
            );
            return;
        }
        var entered = TransferService.Worker.Wait(0);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime, Lost);
        timeout.CancelAfter(TimeSpan.FromSeconds(90));
        var token = timeout.Token;
        var elapsed = Stopwatch.StartNew();
        try
        {
            if (!entered)
                throw TransferError.Capacity();
            if (!Enabled)
                throw Stale();
            var plan = job.Import;
            var contents = ReadStage(job.Id, plan.StagedRows, plan.StagedDigest!, token);
            var agent = plan.Destination!;
            var adopted = contents.Adopted(agent);
            var claimed = job with
            {
                State = "applying",
                UpdatedAt = TransferJob.Now,
                Progress = new("publishing"),
                Import = plan with { ClaimEpoch = db.Epoch },
            };
            var limits = db.Write(
                tx =>
                {
                    Check(tx, job, "confirmed");
                    var limits = ImportKeys.Limits(tx);
                    CheckQuota(tx, job, contents, adopted, limits);
                    var already = (long)
                        tx.Scalar(
                            "SELECT coalesce(sum(bytes),0)::bigint FROM agent_import_charges WHERE content_key=ANY($1)",
                            [adopted]
                        )!;
                    tx.Execute(
                        "INSERT INTO agent_import_charges(content_key,bytes) VALUES($1,$2)",
                        Pending(job.Id),
                        plan.LogicalBytes!.Value - already
                    );
                    Replace(tx, claimed);
                    return limits;
                },
                new(Verify: tx => Receipt(tx, job.Id)?.Import?.ClaimEpoch == db.Epoch)
            );
            PgTx? publication = null;
            using var input = new TransferReadStream(
                job.Bytes!.Value,
                (index, buffer, ct) => ReadPartAsync(publication, claimed, index, buffer, ct)
            );
            var images = new BlobQuota.Store(
                tenant.ImageBlobs,
                new BlobQuota(limits.BlobBytes, tenant.StoredBlobBytesAsync)
            );
            foreach (var original in contents.Originals)
            {
                using var rental = MemoryPool<byte>.Shared.Rent(original.Length);
                var bytes = rental.Memory[..original.Length];
                await original.ReadAsync(input, bytes, token);
                if (!await images.ExistsAsync(original.Key, token))
                {
                    Dispatch(job, TransferContents.MediaKey(original), original.Length);
                    await images.CreateAsync(original.Key, bytes, true, token);
                }
                var stored = await images.ReadAllAsync(original.Key, token);
                if (!bytes.Span.SequenceEqual(stored))
                    throw Stale();
            }
            var files = (PgAgentFileStore)tenant.AgentFiles;
            await files.WithImportAsync(
                agent,
                contents,
                input,
                file => Dispatch(job, TransferContents.FileKey(agent, file), file.Length),
                async materialize =>
                {
                    if (
                        contents.Originals.Count > 0
                        && await tenant.StoredBlobBytesAsync(token) > limits.BlobBytes
                    )
                        throw Quota();
                    var start = Stopwatch.GetTimestamp();
                    var done = await db.WriteAsync(
                        async (tx, ct) =>
                        {
                            publication = tx;
                            Check(tx, claimed, "applying");
                            var current = ImportKeys.Limits(tx);
                            CheckQuota(tx, claimed, contents, adopted, current);
                            await materialize(tx, ct);
                            await InstallAsync(tx, claimed, ct);
                            tx.Execute(
                                "DELETE FROM agent_import_charges WHERE content_key=ANY($1) OR content_key=$2",
                                adopted,
                                Pending(job.Id)
                            );
                            tx.Execute(
                                "INSERT INTO agent_import_charges(content_key,bytes) VALUES($1,$2)",
                                "complete:" + job.Id,
                                plan.LogicalBytes!.Value
                            );
                            // Authorization, settings and grant still have to hold at the end.
                            Authorize(tx, plan.Approval!);
                            Require(
                                tx.Scalar(
                                    "SELECT 1 FROM tenant_leases WHERE tenant_id=$1 AND epoch=$2 AND state='active' AND expires_at>clock_timestamp() AND to_timestamp($3/1000.0)>clock_timestamp()",
                                    tx.TenantId,
                                    db.Epoch,
                                    job.ExpiresAt!.Value
                                ) != null
                            );
                            ct.ThrowIfCancellationRequested();
                            Replace(tx, claimed.End("complete"));
                            return true;
                        },
                        new(Verify: tx =>
                        {
                            var receipt = Receipt(tx, job.Id);
                            return receipt?.State == "complete"
                                && receipt.Import?.Approval?.RequestId == plan.Approval!.RequestId;
                        }),
                        token
                    );
                    Console.Error.WriteLine(
                        $"[transfer] Publication committed: transactionMs={Stopwatch.GetElapsedTime(start).TotalMilliseconds:F0}, activationWorkMs={elapsed.ElapsedMilliseconds}."
                    );
                    return done;
                },
                token
            );
        }
        catch (CommitOutcomeUnknownException)
        {
            // A fresh transaction could not resolve the outcome. Do not expose an owner
            // until acquisition can read the receipt under a new epoch.
            throw;
        }
        catch (Exception error)
            when (!Lost.IsCancellationRequested && !lifetime.IsCancellationRequested)
        {
            Console.Error.WriteLine($"[transfer] Publication stopped: {error.GetType().Name}.");
            FailAttempt(
                job,
                error switch
                {
                    TransferError known => known,
                    TenantLimitException or AgentStoreQuotaException => Quota(),
                    OperationCanceledException => new(
                        503,
                        "timeout",
                        "Import timed out before publication."
                    ),
                    _ => new(
                        503,
                        "publication_failed",
                        "The import could not be verified or published."
                    ),
                }
            );
        }
        finally
        {
            if (entered)
                TransferService.Worker.Release();
        }
    }

    private static TransferJob? Receipt(PgTx tx, Guid id, bool forUpdate = false) =>
        tx.Scalar(
            "SELECT receipt FROM agent_transfer_jobs WHERE id=$1"
                + (forUpdate ? " FOR UPDATE" : ""),
            id
        )
            is string row
            ? TransferJob.Parse(row)
            : null;

    private void Check(PgTx tx, TransferJob job, string state)
    {
        var plan = job.Import!;
        var locked = Locked(tx, job.Id);
        if (
            locked?.State != state
            || locked.Import == null
            || locked.Import.Approval?.RequestId != plan.Approval!.RequestId
            || locked.Import.Approval.DisplayName != plan.Approval.DisplayName
            || locked.Import.Revision != plan.Revision
            || plan.Approval.Revision != plan.Revision
            || plan.Revision == null
            || locked.Import.StagedDigest != plan.StagedDigest
            || locked.Sha256 != job.Sha256
            || locked.Import.Destination != plan.Destination
            || locked.ExpiresAt <= TransferJob.Now
            || state == "confirmed"
                && (
                    plan.Approval.StartBy <= TransferJob.Now
                    || db.Epoch <= plan.Approval.OriginEpoch
                )
            || state == "applying" && locked.Import.ClaimEpoch != db.Epoch
        )
            throw Stale();
        Authorize(tx, plan.Approval);
        if (
            Scope(tx) != plan.Scope
            || ImportKeys.Read(tx, job.Id, plan.Destination!).Conflicts(tx).Count != 0
        )
            throw Stale();
    }

    private static void CheckQuota(
        PgTx tx,
        TransferJob job,
        TransferContents contents,
        string[] adopted,
        TenantLimits limits
    )
    {
        var usage = ImportKeys.Usage(tx);
        if (
            ImportKeys.Charged(tx, [.. adopted, Pending(job.Id)]) + job.Import!.LogicalBytes
                > limits.AgentImportBytes
            || contents.Files.Sum(f => (long)f.Length) > limits.AgentStore.TotalBytes - usage.Bytes
            || contents.Files.Count + contents.Folders.Count
                > limits.AgentStore.Files - usage.Entries
            || contents.Files.Any(f => f.Length > limits.AgentStore.FileBytes)
        )
            throw Quota();
    }

    // Move the at-risk portion of this reservation to a content-addressed charge before
    // dispatch. A failed attempt releases only the rest. A retry can adopt equal content.
    private void Dispatch(TransferJob job, string key, int length) =>
        db.Write(tx =>
        {
            if (
                tx.Execute(
                    "INSERT INTO agent_import_charges(content_key,bytes) VALUES($1,$2) ON CONFLICT DO NOTHING",
                    key,
                    (long)length
                ) == 1
            )
                Require(
                    tx.Execute(
                        "UPDATE agent_import_charges SET bytes=bytes-$2 WHERE content_key=$1",
                        Pending(job.Id),
                        (long)length
                    ) == 1
                );
            return true;
        });

    private void FailAttempt(TransferJob expected, TransferError error) =>
        db.Write(tx =>
        {
            // Serialize recovery against a publication whose reply was lost. A terminal
            // receipt that won the race must never be demoted to a retryable failure.
            var current = Receipt(tx, expected.Id, forUpdate: true);
            if (
                current is not { Committing: true }
                || current.Import?.Approval?.RequestId != expected.Import?.Approval?.RequestId
            )
                return false;
            tx.Execute(
                "DELETE FROM agent_import_charges WHERE content_key=$1",
                Pending(current.Id)
            );
            Replace(tx, current.End("failed", error));
            return true;
        });
}
