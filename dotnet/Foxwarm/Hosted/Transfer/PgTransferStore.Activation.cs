using System.Buffers;
using System.Diagnostics;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Limits;
using Foxwarm.Sessions;
using Foxwarm.Transfer;

namespace Foxwarm.Hosted.Transfer;

internal sealed partial class PgTransferStore
{
    internal async Task<TransferContents> PrepareAsync(
        TransferJob job,
        SessionManager manager,
        Action<int> progress,
        CancellationToken token
    )
    {
        var plan = job.Import!;
        var contents = ReadStage(job.Id, plan.StagedRows, plan.StagedDigest!, token);
        var limits = db.Read(tx =>
        {
            var limits = ImportKeys.Limits(tx);
            CheckQuota(tx, job, contents, limits);
            return limits;
        });
        var files = (PgAgentFileStore)tenant.AgentFiles;
        await files.ReadInlineAsync(contents, () => OpenParts(job), token);
        // A parked preview owns the verified immutable objects. On this same
        // generation we can adopt the claims directly, without another S3 pass.
        if (plan.PreparedEpoch != db.Epoch)
        {
            using var input = OpenParts(job);
            // Ordinary writes and imports share the running generation's admission state.
            var images = manager.Images.Blobs;
            foreach (var original in contents.Originals)
            {
                using var rental = MemoryPool<byte>.Shared.Rent(original.Length);
                var bytes = rental.Memory[..original.Length];
                await original.ReadAsync(input, bytes, token);
                if (!await images.ExistsAsync(original.Key, token))
                    await images.CreateAsync(original.Key, bytes, true, token);
                var stored = await images.ReadAllAsync(original.Key, token);
                if (!bytes.Span.SequenceEqual(stored))
                    throw Stale();
                progress(1);
            }
            await files.PrepareImportAsync(
                job.Id,
                plan.Destination!,
                contents,
                input,
                progress,
                token
            );
        }
        if (
            contents.Originals.Count > 0
            && await tenant.StoredBlobBytesAsync(token) > limits.BlobBytes
        )
            throw Quota();
        return contents;
    }

    private TransferReadStream OpenParts(TransferJob job) =>
        new(job.Bytes!.Value, (index, buffer, ct) => ReadPartAsync(job, index, buffer, ct));

    internal TransferJob Arm(
        TransferJob job,
        TransferContents contents,
        SessionManager manager,
        CancellationToken token
    )
    {
        var plan = job.Import! with { PreparedEpoch = db.Epoch };
        var prepared = job with { Import = plan };
        var previewScope = plan.Scope;
        ModelChoices? choices = null;
        TransferJob? result = null;
        while (true)
        {
            token.ThrowIfCancellationRequested();
            if (db.Write(Decide, new(Verify: Matches)))
                return result!;
            // Capture can open configuration and secrets transactions. Read it
            // outside the write, then bind it to the same scope in the next check.
            choices = new ModelChoices(manager.Models.Capture());
        }

        bool Decide(PgTx tx)
        {
            Check(tx, job, arming: true);
            CheckQuota(tx, job, contents, ImportKeys.Limits(tx));
            var scope = Scope(tx);
            if (scope != previewScope)
            {
                previewScope = scope;
                return false;
            }
            var conflicts = ImportKeys.Read(tx, job.Id, plan.Destination!).Conflicts(tx);
            var now = TransferJob.Now;
            result =
                choices != null || conflicts.Count != 0 || manager.SettlingForImport
                    ? ReturnToPreview(tx, prepared, manager, scope, conflicts, choices)
                    : prepared with
                    {
                        Progress = new("confirmed"),
                        UpdatedAt = now,
                        Import = plan with
                        {
                            Approval = plan.Approval! with
                            {
                                StartBy = Math.Min(plan.Approval.StartBy, now + 60000),
                            },
                        },
                    };
            Replace(tx, result);
            return true;
        }

        bool Matches(PgTx tx) =>
            result == null
            || Receipt(tx, job.Id) is { } saved
                && saved.State == result.State
                && saved.Progress.Phase == result.Progress.Phase
                && saved.Import?.Revision == result.Import!.Revision
                && saved.Import?.Approval?.RequestId == result.Import.Approval?.RequestId;
    }

    // The first transaction under the new grant owns recovery. A complete receipt
    // and the installed rows committed together; neither can be replayed here.
    internal async Task ActivateAsync(CancellationToken lifetime)
    {
        var job = Occupied();
        if (job?.Import == null || !job.Committing)
            return;
        if (
            job.State != "confirmed"
            || job.Progress.Phase != "confirmed"
            || job.Import.Approval!.OriginEpoch + 1 != db.Epoch
            || job.Import.Approval.StartBy <= TransferJob.Now
        )
        {
            FailAttempt(job, Interrupted());
            return;
        }
        var entered = ImportHandoff.Take(job, out var contents);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime, Lost);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        var token = timeout.Token;
        var elapsed = Stopwatch.StartNew();
        try
        {
            if (!entered)
                throw TransferError.Capacity();
            if (!Enabled)
                throw Stale();
            var plan = job.Import;
            var claimed = job with
            {
                State = "applying",
                UpdatedAt = TransferJob.Now,
                Progress = new("publishing"),
                Import = plan with { ClaimEpoch = db.Epoch },
            };
            db.Write(
                tx =>
                {
                    Check(tx, job);
                    Replace(tx, claimed);
                    return true;
                },
                new(Verify: tx => Receipt(tx, job.Id)?.Import?.ClaimEpoch == db.Epoch)
            );
            var files = (PgAgentFileStore)tenant.AgentFiles;
            PgTx? publication = null;
            using var input = new TransferReadStream(
                job.Bytes!.Value,
                (index, buffer, ct) => ReadPartAsync(publication, claimed, index, buffer, ct)
            );
            if (contents == null)
            {
                // A different replica can reconstruct the bounded inline set from
                // the sealed parts. Never dispatch or re-fetch individual objects.
                contents = ReadStage(job.Id, plan.StagedRows, plan.StagedDigest!, token);
                using var refill = CancellationTokenSource.CreateLinkedTokenSource(token);
                refill.CancelAfter(TimeSpan.FromSeconds(5));
                await files.ReadInlineAsync(contents, () => OpenParts(job), refill.Token);
            }
            var start = Stopwatch.GetTimestamp();
            await db.WriteAsync(
                async (tx, ct) =>
                {
                    publication = tx;
                    Check(tx, claimed);
                    CheckQuota(tx, claimed, contents, ImportKeys.Limits(tx));
                    await files.InstallImportAsync(
                        tx,
                        job.Id,
                        plan.Approval!.OriginEpoch,
                        plan.Destination!,
                        contents,
                        input,
                        ct
                    );
                    await InstallAsync(tx, claimed, ct);
                    tx.Execute(
                        "INSERT INTO agent_import_charges(job_id,bytes) VALUES($1,$2)",
                        job.Id,
                        plan.LogicalBytes!.Value
                    );
                    Authorize(tx, plan.Approval);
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
        }
        catch (CommitOutcomeUnknownException)
        {
            // No writer can know the outcome until a fresh connection reads the
            // terminal receipt or the durable applying marker. Never replay blindly.
            throw;
        }
        catch (Exception error)
            when (!Lost.IsCancellationRequested && !lifetime.IsCancellationRequested)
        {
            FailAttempt(job, Failure(error));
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

    private void Check(PgTx tx, TransferJob job, bool arming = false)
    {
        var plan = job.Import!;
        var proof = plan.Approval!;
        var applying = job.State == "applying";
        var locked = Locked(tx, job.Id);
        if (
            locked?.State != job.State
            || locked.Progress.Phase != job.Progress.Phase
            || locked.Import?.Approval?.RequestId != proof.RequestId
            || locked.Import.Approval.DisplayName != proof.DisplayName
            || locked.Import.Revision != plan.Revision
            || proof.Revision != plan.Revision
            || plan.Revision == null
            || locked.Import.StagedDigest != plan.StagedDigest
            || locked.Sha256 != job.Sha256
            || locked.Import.Destination != plan.Destination
            || locked.ExpiresAt <= TransferJob.Now
            || (!applying && proof.StartBy <= TransferJob.Now)
            || db.Epoch != proof.OriginEpoch + (arming ? 0 : 1)
            || applying && locked.Import.ClaimEpoch != db.Epoch
        )
            throw Stale();
        Authorize(tx, proof);
        // Check all reverse references before retirement and once in the publication
        // transaction. The intervening claim need only fence authorization and epoch.
        if (
            applying
            && (
                Scope(tx) != plan.Scope
                || ImportKeys.Read(tx, job.Id, plan.Destination!).Conflicts(tx).Count != 0
            )
        )
            throw Stale();
    }

    private static void CheckQuota(
        PgTx tx,
        TransferJob job,
        TransferContents contents,
        TenantLimits limits
    )
    {
        var usage = ImportKeys.Usage(tx);
        if (
            ImportKeys.Charged(tx) + job.Import!.LogicalBytes > limits.AgentImportBytes
            || contents.Files.Sum(f => (long)f.Length) > limits.AgentStore.TotalBytes - usage.Bytes
            || contents.Files.Count + contents.Folders.Count
                > limits.AgentStore.Files - usage.Entries
            || contents.Files.Any(f => f.Length > limits.AgentStore.FileBytes)
        )
            throw Quota();
    }

    internal static TransferError Failure(Exception error)
    {
        Console.Error.WriteLine($"[transfer] Import stopped: {error.GetType().Name}.");
        return error switch
        {
            TransferError known => known,
            TenantLimitException or AgentStoreQuotaException => Quota(),
            OperationCanceledException => new(
                503,
                "timeout",
                "Import timed out before publication."
            ),
            _ => new(503, "publication_failed", "The import could not be verified or published."),
        };
    }

    private static TransferError Interrupted() =>
        new(409, "interrupted", "The attempt was interrupted. Review a fresh preview to retry.");

    internal bool Lapsed(TransferJob job) =>
        job.State == "confirmed"
        && job.Import?.Approval is { } proof
        && (
            proof.StartBy <= TransferJob.Now
            || job.ExpiresAt <= TransferJob.Now
            || proof.OriginEpoch != db.Epoch
        );

    internal void FailAttempt(TransferJob expected, TransferError? failure = null) =>
        db.Write(tx =>
        {
            // A receipt that won a race against recovery must remain terminal.
            var current = Receipt(tx, expected.Id, forUpdate: true);
            if (
                current is not { Committing: true }
                || current.Import?.Approval?.RequestId != expected.Import?.Approval?.RequestId
            )
                return false;
            if (failure == null && !Lapsed(current))
                return false;
            Replace(tx, current.End("failed", failure ?? Interrupted()));
            return true;
        });
}
