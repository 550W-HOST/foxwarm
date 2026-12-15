using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

internal sealed partial class TransferService
{
    private PgTransferStore Uploads => (PgTransferStore)store;
    private CancellationTokenSource? receiving;

    internal TransferJob Receive(JsonObject body, string initiator)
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

    internal async Task UploadAsync(Guid id, int index, HttpRequest request)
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

    internal TransferJob Plan(Guid id, JsonObject body)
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

    internal TransferJob Confirm(Guid id, JsonObject body, HttpContext context)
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
                if (job.State == "confirmed" && upload.Approval?.RequestId == requestId)
                    AfterResponse(context, restart);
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
                now + 60000,
                Uploads.Storage.Database.Epoch,
                displayName
            );
            var confirmed = job with
            {
                State = "confirmed",
                Progress = new("confirmed"),
                UpdatedAt = now,
                Import = upload with { Approval = proof },
            };
            Uploads.Confirm(confirmed);
            AfterResponse(context, restart);
            return confirmed;
        }
    }

    // The front owns completion, after releasing admission. Never await the current
    // generation's own stop in its HTTP pipeline.
    private static void AfterResponse(HttpContext context, Func<Task> restart) =>
        context.Response.OnCompleted(() =>
        {
            using (ExecutionContext.SuppressFlow())
                _ = Task.Run(restart);
            return Task.CompletedTask;
        });
}
