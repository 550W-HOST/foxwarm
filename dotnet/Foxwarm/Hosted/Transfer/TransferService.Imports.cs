using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

internal sealed partial class TransferService : IImportJobs, ITransferImports
{
    private PgTransferStore Uploads => (PgTransferStore)store;
    private CancellationTokenSource? receiving;

    partial void BindImports(ref IImportJobs? jobs)
    {
        if (store is PgTransferStore)
            jobs = this;
    }

    ITransferImports? IImportJobs.Receiver => Uploads.Storage.RestartForTransfer is null ? null : this;

    TransferJob? IImportJobs.Recover(TransferJob? occupied)
    {
        if (occupied is { State: "confirmed" } && Uploads.Lapsed(occupied))
        {
            if (current == occupied.Id)
                stop?.Cancel();
            Uploads.FailAttempt(occupied);
            occupied = store.Occupied();
        }
        return occupied;
    }

    JsonObject IImportJobs.Present(TransferJob job) =>
        job.State == "receiving" ? job.Public(missing: Uploads.Missing(job)) : job.Public();

    TransferJob IImportJobs.Retry(TransferJob job, int attempt)
    {
        var upload = job.Import!;
        if (attempt == upload.Round - 1 && attempt > 0)
            return job;
        if (attempt != upload.Round || !job.Retryable)
            throw TransferError.State();
        if (!Admissions)
            throw new TransferError(503, "admissions_closed", "New transfers are paused.");
        return StartValidation(job, upload.ImportAs, retry: true);
    }

    Task<TransferJob> IImportJobs.ValidateAsync(
        TransferJob job,
        Action<TransferProgress> progress,
        CancellationToken token
    ) => Uploads.ValidateAsync(job, manager, progress, token);

    void IImportJobs.Cancel(TransferJob job)
    {
        if (job.State == "receiving")
            receiving?.Cancel();
    }

    TransferJob ITransferImports.Receive(JsonObject body, string initiator)
    {
        if (
            body.Count != 4
            || body["requestId"] is not JsonValue request
            || !request.TryGetValue<string>(out var key)
            || !Guid.TryParseExact(key, "D", out var uuid)
            || body["bytes"] is not JsonValue size
            || !size.TryGetValue<long>(out var bytes)
            || bytes <= 0
            || body["partSha256"] is not JsonArray hashes
        )
            throw TransferError.Invalid();
        if (bytes > PortableBounds.Wire)
            throw new TransferError(413, "too_large", "The package exceeds 512 MiB.");
        if (
            hashes.Count
            != (bytes + TransferReadStream.PartBytes - 1) / TransferReadStream.PartBytes
        )
            throw TransferError.Invalid();
        var parts = new string[hashes.Count];
        for (var i = 0; i < hashes.Count; i++)
        {
            if (
                hashes[i] is not JsonValue value
                || !value.TryGetValue<string>(out var hash)
                || hash.Length != 64
                || !hash.All(char.IsAsciiHexDigitLower)
            )
                throw TransferError.Invalid();
            parts[i] = hash;
        }
        var declaration = Convert.ToHexStringLower(
            SHA256.HashData(Encoding.ASCII.GetBytes(string.Concat(parts)))
        );
        lock (gate)
        {
            var occupied = Refresh();
            if (store.Request(uuid) is { } existing)
                return
                    existing.Initiator == initiator
                    && existing.Import?.Declaration == declaration
                    && existing.Bytes == bytes
                    ? existing
                    : throw new TransferError(409, "request_conflict", "Request ID already used.");
            if (!Admissions)
                throw new TransferError(503, "admissions_closed", "New transfers are paused.");
            if (occupied != null || current != null || receiving != null)
                throw new TransferError(
                    409,
                    "job_occupied",
                    "Discard the existing transfer or wait for cleanup."
                );
            if (shutdown.IsCancellationRequested)
                throw Interrupted();
            var now = TransferJob.Now;
            var job = new TransferJob(
                Guid.NewGuid(),
                uuid,
                initiator,
                "",
                "",
                1,
                now,
                now,
                now + (long)TransferJob.Availability.TotalMilliseconds,
                "receiving",
                new("uploading", 0, 0, bytes),
                Bytes: bytes,
                Import: new(parts, declaration)
            );
            store.Save(job);
            return job;
        }
    }

    async Task ITransferImports.UploadAsync(Guid id, int index, HttpRequest request)
    {
        if (request.Headers.ContentEncoding.Count != 0)
            throw new TransferError(
                415,
                "unsupported_encoding",
                "Send uncompressed transfer bytes."
            );
        TransferJob job;
        int size;
        CancellationTokenSource stopRead;
        lock (gate)
        {
            job = Get(id);
            if (job.State == "expired")
                throw new TransferError(410, "expired", "The upload expired.");
            if (job.State != "receiving" || job.Import is not { } upload)
                throw TransferError.State();
            if (receiving != null)
                throw TransferError.Capacity();
            size = (int)
                Math.Min(
                    TransferReadStream.PartBytes,
                    job.Bytes!.Value - (long)index * TransferReadStream.PartBytes
                );
            if (
                index < 0
                || index >= upload.PartSha256.Length
                || size != request.ContentLength
                || !string.Equals(
                    request.ContentType,
                    "application/octet-stream",
                    StringComparison.OrdinalIgnoreCase
                )
            )
                throw new TransferError(
                    400,
                    "invalid_part",
                    "Send the exact bytes of a declared part."
                );
            stopRead = receiving = CancellationTokenSource.CreateLinkedTokenSource(
                request.HttpContext.RequestAborted,
                shutdown.Token
            );
            stopRead.CancelAfter(
                TimeSpan.FromMilliseconds(
                    Math.Min(120000, Math.Max(1, job.ExpiresAt!.Value - TransferJob.Now))
                )
            );
        }
        try
        {
            using var storage = System.Buffers.MemoryPool<byte>.Shared.Rent(size);
            var bytes = storage.Memory[..size];
            await request.Body.ReadExactlyAsync(bytes, stopRead.Token);
            var digest = SHA256.HashData(bytes.Span);
            if (Convert.ToHexStringLower(digest) != job.Import!.PartSha256[index])
                throw new TransferError(
                    409,
                    "part_conflict",
                    "Part bytes do not match the upload declaration."
                );
            await store.WritePartAsync(job, index, bytes, digest, stopRead.Token);
        }
        finally
        {
            lock (gate)
            {
                stopRead.Dispose();
                receiving = null;
            }
        }
    }

    TransferJob ITransferImports.Plan(Guid id, JsonObject body)
    {
        string? name = null;
        if (
            body.Count != 0
            && (
                body.Count != 1
                || body["importAs"] is not JsonValue value
                || !value.TryGetValue<string>(out name)
            )
        )
            throw TransferError.Invalid();
        lock (gate)
        {
            var job = Get(id);
            if (job.State == "expired")
                throw new TransferError(410, "expired", "The upload expired.");
            if (job.State is not ("preview" or "receiving"))
                throw TransferError.State();
            return StartValidation(job, name, retry: false);
        }
    }

    private TransferJob StartValidation(TransferJob job, string? name, bool retry)
    {
        if (receiving != null || current != null)
            throw TransferError.Capacity();
        if (Uploads.Missing(job).Length != 0)
            throw new TransferError(
                409,
                "missing_parts",
                "Finish uploading all parts before validation."
            );
        var upload = job.Import!;
        return Queue(
            job with
            {
                State = "validating",
                UpdatedAt = TransferJob.Now,
                Progress = new("planning", 0, 0, job.Bytes),
                Error = null,
                Report = null,
                Import = new(
                    upload.PartSha256,
                    upload.Declaration,
                    upload.Round + (retry ? 1 : 0),
                    name,
                    StagedBytes: PortableBounds.Structured
                ),
            }
        );
    }

    TransferJob ITransferImports.Confirm(Guid id, JsonObject body, HttpContext context)
    {
        // Absent preserves validated metadata. A supplied blank deliberately clears it.
        string? displayName = null;
        if (body.TryGetPropertyValue("displayName", out var supplied))
        {
            if (supplied is not JsonValue value || !value.TryGetValue<string>(out var text))
                throw new TransferError(
                    400,
                    "invalid_display_name",
                    "Enter a single-line Agent display name."
                );
            try
            {
                displayName = AgentCatalog.NormalizeDisplayName(text) ?? "";
            }
            catch (InvalidDataException error)
            {
                throw new TransferError(400, "invalid_display_name", error.Message);
            }
        }
        if (
            body.Count != (displayName == null ? 3 : 4)
            || body["requestId"] is not JsonValue request
            || !request.TryGetValue<string>(out var uuid)
            || !Guid.TryParseExact(uuid, "D", out var requestId)
            || body["planRevision"] is not JsonValue raw
            || !raw.TryGetValue<string>(out var revision)
            || body["reviewed"] is not JsonValue review
            || !review.TryGetValue<bool>(out var yes)
            || !yes
        )
            throw TransferError.Invalid();
        lock (gate)
        {
            var job = Get(id);
            var upload = job.Import ?? throw TransferError.State();
            var login = context.Features.Get<TenantAccounts.Login>();
            var restart = Uploads.Storage.RestartForTransfer ?? throw TransferError.Missing();
            if (Uploads.AlreadyConfirmed(id, requestId, revision, login?.Account, displayName))
            {
                // An accepted commit can outlive its original HTTP response or even
                // the verifier of a lost acknowledgement. Re-arm only that exact
                // confirmation. Retiring an already latched generation is a no-op.
                if (
                    job.State == "confirmed"
                    && job.Progress.Phase == "confirmed"
                    && upload.Approval?.RequestId == requestId
                    && Worker.Wait(0)
                )
                    ScheduleHandoff(context, job, restart, prepare: false);
                return job;
            }
            if (job.State != "preview")
                throw TransferError.State();
            if (upload.Revision == null)
                throw new TransferError(
                    409,
                    "plan_blocked",
                    "Resolve all conflicts before importing."
                );
            if (upload.Revision != revision)
                throw new TransferError(
                    409,
                    "stale_plan",
                    "Review the current plan before importing."
                );
            if (manager.HasDrainWork)
                throw new TransferError(
                    409,
                    "busy",
                    "Wait for ongoing work to finish before importing.",
                    manager.TransferBusySessions()
                );
            var now = TransferJob.Now;
            var proof = new ImportApproval(
                requestId,
                revision,
                ((PgInstanceCredentials)Uploads.Storage.Credentials).Version,
                login?.Account,
                login?.Digest,
                now + (long)TransferJob.Deadline.TotalMilliseconds,
                Uploads.Storage.Database.Epoch,
                displayName
            );
            var confirmed = job with
            {
                State = "confirmed",
                Progress = new("preparing"),
                Error = null,
                UpdatedAt = now,
                Import = upload with { Approval = proof },
            };
            if (current != null || !Worker.Wait(0))
                throw TransferError.Capacity();
            ScheduleHandoff(context, confirmed, restart, prepare: true);
            return confirmed;
        }
    }

    private void ScheduleHandoff(
        HttpContext context,
        TransferJob job,
        Func<Task> restart,
        bool prepare
    )
    {
        IDisposable? hold = null;
        try
        {
            var producers = manager.ScheduledProducers;
            hold = producers?.TryEnterProducer();
            if ((hold == null && producers != null) || shutdown.IsCancellationRequested)
                throw Interrupted();
            var complete = new TaskCompletionSource(
                TaskCreationOptions.RunContinuationsAsynchronously
            );
            context.Response.OnCompleted(() =>
            {
                complete.TrySetResult();
                return Task.CompletedTask;
            });
            if (prepare)
                Uploads.Confirm(job);
            var deadline = Math.Min(job.Import!.Approval!.StartBy, job.ExpiresAt!.Value);
            current = job.Id;
            stop = CancellationTokenSource.CreateLinkedTokenSource(shutdown.Token);
            stop.CancelAfter(TimeSpan.FromMilliseconds(Math.Max(1, deadline - TransferJob.Now)));
            using (ExecutionContext.SuppressFlow())
                worker = Task.Run(() =>
                    PrepareAndHandOffAsync(job, hold, complete.Task, restart, stop.Token)
                );
        }
        catch
        {
            hold?.Dispose();
            Worker.Release();
            throw;
        }
    }

    private async Task PrepareAndHandOffAsync(
        TransferJob job,
        IDisposable? hold,
        Task response,
        Func<Task> restart,
        CancellationToken token
    )
    {
        ImportHandoff? handoff = null;
        try
        {
            await response.WaitAsync(token);
            var records = 0;
            long last = job.UpdatedAt;
            void Progress(int count)
            {
                records += count;
                var now = TransferJob.Now;
                if (now - last < 1000)
                    return;
                last = now;
                Uploads.PreparationProgress(job, new("preparing", Records: records));
            }
            var contents = await Uploads.PrepareAsync(job, manager, Progress, token);
            token.ThrowIfCancellationRequested();
            if (!manager.Accepting)
                throw Interrupted();
            manager.PauseForImport();
            var started = Stopwatch.GetTimestamp();
            if (manager.SettlingForImport)
            {
                job = Uploads.PreparationProgress(job, new("settling"));
                while (manager.SettlingForImport && Stopwatch.GetElapsedTime(started) < settle)
                    await Task.Delay(50, token);
            }
            lock (gate)
            {
                token.ThrowIfCancellationRequested();
                // A placement drain can latch while the serving worker holds
                // its original producer admission, before shutdown is signalled.
                var producers = manager.ScheduledProducers;
                using var admission = producers?.TryEnterProducer();
                if (!manager.Accepting || (producers != null && admission == null))
                    throw Interrupted();
                var result = Uploads.Arm(job, contents, manager, token);
                if (result.State == "confirmed")
                    handoff = new(result, contents, manager.ResumeAfterImport);
            }
        }
        catch (Exception error)
        {
            if (!store.Lost.IsCancellationRequested)
            {
                try
                {
                    Uploads.FailAttempt(
                        job,
                        shutdown.IsCancellationRequested || !manager.Accepting
                            ? Interrupted()
                            : PgTransferStore.Failure(error)
                    );
                }
                catch (Exception failure)
                {
                    Console.Error.WriteLine(
                        $"[transfer] Import recovery deferred: {failure.GetType().Name}."
                    );
                }
            }
        }
        finally
        {
            lock (gate)
            {
                current = null;
                stop?.Dispose();
                stop = null;
            }
            hold?.Dispose();
            if (handoff == null)
            {
                try
                {
                    manager.ResumeAfterImport();
                }
                finally
                {
                    Worker.Release();
                }
            }
            else
                handoff.Start(restart);
        }
    }
}
