namespace Foxwarm.Transfer;

// Only the current part is held, regardless of caller read size or package length.
internal sealed class TransferReadStream(
    long length,
    Func<int, CancellationToken, Task<byte[]>> load
) : Stream
{
    internal const int PartBytes = 1 << 20;
    private byte[]? part;
    private int current = -1;
    private long offset;
    public override bool CanRead => true;
    public override bool CanWrite => false;
    public override bool CanSeek => false;
    public override long Length => length;
    public override long Position
    {
        get => offset;
        set => throw new NotSupportedException();
    }

    public override void Flush() { }

    public override void SetLength(long value) => throw new NotSupportedException();

    public override long Seek(long value, SeekOrigin origin) => throw new NotSupportedException();

    public override void Write(byte[] buffer, int index, int count) =>
        throw new NotSupportedException();

    public override int Read(byte[] buffer, int index, int count) =>
        throw new NotSupportedException();

    public override async ValueTask<int> ReadAsync(
        Memory<byte> buffer,
        CancellationToken token = default
    )
    {
        if (offset >= length || buffer.IsEmpty)
            return 0;
        var index = checked((int)(offset / PartBytes));
        if (current != index)
        {
            part = null;
            part = await load(index, token);
            if (part.Length != Math.Min(PartBytes, length - (long)index * PartBytes))
                throw new InvalidDataException("Unexpected transfer part length.");
            current = index;
        }
        var bytes = part!.AsMemory((int)(offset % PartBytes));
        var n = Math.Min(bytes.Length, buffer.Length);
        bytes[..n].CopyTo(buffer);
        offset += n;
        return n;
    }
}
