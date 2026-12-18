namespace Foxwarm.Transfer;

// Only the current part is held, regardless of caller read size or package length.
internal sealed class TransferReadStream(
    long length,
    Func<int, Memory<byte>, CancellationToken, Task<int>> load,
    long start = 0
) : Stream
{
    internal const int PartBytes = 1 << 20;
    private System.Buffers.IMemoryOwner<byte>? storage;
    private Memory<byte> part;
    private int current = -1;
    private long offset = start;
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

    internal void MoveTo(long position) =>
        offset =
            position >= 0 && position <= length
                ? position
                : throw new InvalidDataException("Invalid transfer payload location.");

    protected override void Dispose(bool disposing)
    {
        if (disposing)
            storage?.Dispose();
        base.Dispose(disposing);
    }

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
            storage ??= System.Buffers.MemoryPool<byte>.Shared.Rent(
                (int)Math.Min(PartBytes, length)
            );
            part = storage.Memory[..(int)Math.Min(PartBytes, length - (long)index * PartBytes)];
            if (await load(index, part, token) != part.Length)
                throw new InvalidDataException("Unexpected transfer part length.");
            current = index;
        }
        var bytes = part[(int)(offset % PartBytes)..];
        var n = Math.Min(bytes.Length, buffer.Length);
        bytes[..n].CopyTo(buffer);
        offset += n;
        return n;
    }
}
