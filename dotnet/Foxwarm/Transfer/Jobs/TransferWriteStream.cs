using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Images;

namespace Foxwarm.Transfer;

internal sealed class TransferWriteStream(
    TransferJob job,
    TransferStore store,
    Action<long> progress
) : Stream
{
    private byte[] buffer = new byte[TransferReadStream.PartBytes];
    private int used,
        index;
    private long length;
    private readonly IncrementalHash hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
    public override bool CanRead => false;
    public override bool CanWrite => true;
    public override bool CanSeek => false;
    public override long Length => length;
    public override long Position
    {
        get => length;
        set => throw new NotSupportedException();
    }

    public override void Flush() { }

    public override void SetLength(long value) => throw new NotSupportedException();

    public override long Seek(long value, SeekOrigin origin) => throw new NotSupportedException();

    public override void Write(byte[] bytes, int offset, int count) =>
        throw new NotSupportedException();

    public override int Read(byte[] bytes, int offset, int count) =>
        throw new NotSupportedException();

    public override async ValueTask WriteAsync(
        ReadOnlyMemory<byte> bytes,
        CancellationToken token = default
    )
    {
        if (length + bytes.Length > PortableBounds.Wire)
            throw new TransferError(413, "too_large", "The package exceeds 512 MiB.");
        hash.AppendData(bytes.Span);
        length += bytes.Length;
        while (!bytes.IsEmpty)
        {
            var n = Math.Min(buffer.Length - used, bytes.Length);
            bytes[..n].CopyTo(buffer.AsMemory(used));
            used += n;
            bytes = bytes[n..];
            if (used == buffer.Length)
            {
                await PutAsync(token);
                progress(length);
            }
        }
    }

    private async Task PutAsync(CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var bytes = buffer.AsMemory(0, used);
        await store.WritePartAsync(job, index++, bytes, SHA256.HashData(bytes.Span), token);
        used = 0;
    }

    internal async Task<TransferJob> SealAsync(TenantImageDecoder decoder, CancellationToken token)
    {
        if (used > 0)
            await PutAsync(token);
        buffer = [];
        var sha = hash.GetHashAndReset();
        var page = new JsonArray();
        var number = 0;
        void FlushPage()
        {
            if (page.Count == 0)
                return;
            store.Details(job, number++, page);
            page = new();
        }
        void Detail(PortableNotice item)
        {
            page.Add(TransferReports.Detail(item));
            if (page.Count == 100)
                FlushPage();
        }
        using var input = new TransferReadStream(
            length,
            async (i, part, ct) =>
            {
                var count = await store.ReadPartAsync(job, i, part, ct);
                hash.AppendData(part.Span[..count]);
                return count;
            }
        );
        var plan = await PortablePackage.VerifyExportAsync(input, decoder, token, Detail);
        if (
            !hash.GetHashAndReset().AsSpan().SequenceEqual(sha)
            || plan.Inventory.Bytes != length
            || plan.Identity.Source != job.Agent
        )
            throw new TransferError(
                422,
                "verification_failed",
                "Could not verify the sealed export."
            );
        FlushPage();
        return job with
        {
            State = "ready",
            Bytes = length,
            Sha256 = Convert.ToHexStringLower(sha),
            Progress = new("ready", length, plan.Inventory.Counts.Sum(item => item.Count), length),
            Report = TransferReports.Preview(plan, true),
            UpdatedAt = TransferJob.Now,
            ExpiresAt = TransferJob.Now + (long)TransferJob.Availability.TotalMilliseconds,
        };
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
            hash.Dispose();
        base.Dispose(disposing);
    }
}
