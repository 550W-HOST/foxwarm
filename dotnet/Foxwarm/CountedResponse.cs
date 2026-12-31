using System.IO.Pipelines;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm;

// Count after compression without buffering, replacing the server's PipeWriter with a
// stream adapter, or disabling sendfile and the server's streaming controls.
internal sealed class CountedResponse(IHttpResponseBodyFeature body) : IHttpResponseBodyFeature
{
    internal long Written { get; private set; }
    public Stream Stream => field ??= new Output(body.Stream, this);
    public PipeWriter Writer => field ??= new WriterCounter(body.Writer, this);
    public void DisableBuffering() => body.DisableBuffering();
    public Task StartAsync(CancellationToken cancellationToken = default) => body.StartAsync(cancellationToken);
    public Task CompleteAsync() => body.CompleteAsync();

    public async Task SendFileAsync(string path, long offset, long? count, CancellationToken cancellationToken = default)
    {
        var length = count ?? new FileInfo(path).Length - offset;
        await body.SendFileAsync(path, offset, count, cancellationToken);
        Written += length;
    }

    private sealed class WriterCounter(PipeWriter inner, CountedResponse owner) : PipeWriter
    {
        public override bool CanGetUnflushedBytes => inner.CanGetUnflushedBytes;
        public override long UnflushedBytes => inner.UnflushedBytes;
        public override void Advance(int bytes)
        {
            inner.Advance(bytes);
            owner.Written += bytes;
        }
        public override Memory<byte> GetMemory(int sizeHint = 0) => inner.GetMemory(sizeHint);
        public override Span<byte> GetSpan(int sizeHint = 0) => inner.GetSpan(sizeHint);
        public override void CancelPendingFlush() => inner.CancelPendingFlush();
        public override void Complete(Exception? exception = null) => inner.Complete(exception);
        public override ValueTask CompleteAsync(Exception? exception = null) => inner.CompleteAsync(exception);
        public override ValueTask<FlushResult> FlushAsync(CancellationToken cancellationToken = default) =>
            inner.FlushAsync(cancellationToken);
    }

    private sealed class Output(Stream inner, CountedResponse owner) : Stream
    {
        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => inner.CanWrite;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Flush() => inner.Flush();
        public override Task FlushAsync(CancellationToken token) => inner.FlushAsync(token);
        public override void Write(byte[] buffer, int offset, int count)
        {
            inner.Write(buffer, offset, count);
            owner.Written += count;
        }
        public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken token) =>
            WriteAsync(buffer.AsMemory(offset, count), token).AsTask();
        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken token = default)
        {
            await inner.WriteAsync(buffer, token);
            owner.Written += buffer.Length;
        }
    }
}
