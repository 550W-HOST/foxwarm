using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class ResponsesStreamingTests
{

    [Fact]
    public async Task Collector_handles_fragmented_utf8_crlf_comments_data_lines_and_callbacks()
    {
        var body =
            "comment\r\nevent: ignored\r\ndata: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[]}}\r\n\r\ndata: {\"type\":\"response.output_text.delta\",\"output_index\":0,\"content_index\":0,\"delta\":\"hé😀\"}\r\n\r\ndata: {\r\ndata: \"type\":\"response.completed\",\r\ndata: \"response\":{\"output\":[]}}\r\n\r\ndata: [DONE]\r\n\r\n";
        var stream = new ChunkedStream(
            Encoding.UTF8.GetBytes(body),
            new[] { 1, 2, 3, 7, 11, 19, 23, 31 }
        );
        var raw = new StringBuilder();
        var blocks = new List<string>();
        var result = await ResponsesSseCollector.CollectAsync(
            stream,
            CancellationToken.None,
            new ResponsesStreamCallbacks
            {
                OnDecodedChunk = chunk => raw.Append(chunk),
                OnSseBlock = block => blocks.Add(block),
            }
        );
        Assert.Equal("hé😀", result["output"]![0]!["content"]![0]!["text"]!.GetValue<string>());
        Assert.Equal(body, raw.ToString());
        Assert.Equal(4, blocks.Count);
        Assert.True(stream.Disposed);
    }

    private sealed class ChunkedStream(byte[] data, int[] cuts) : Stream
    {
        private int position;
        private int cutIndex;
        public bool Disposed { get; private set; }
        public override bool CanRead => !Disposed;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => data.Length;
        public override long Position
        {
            get => position;
            set => throw new NotSupportedException();
        }

        public override int Read(byte[] buffer, int offset, int count) =>
            throw new NotSupportedException();

        public override ValueTask<int> ReadAsync(
            Memory<byte> buffer,
            CancellationToken cancellationToken = default
        )
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (position >= data.Length)
                return ValueTask.FromResult(0);
            var size = cutIndex < cuts.Length ? cuts[cutIndex++] : data.Length - position;
            size = Math.Min(size, data.Length - position);
            data.AsMemory(position, size).CopyTo(buffer);
            position += size;
            return ValueTask.FromResult(size);
        }

        protected override void Dispose(bool disposing)
        {
            Disposed = true;
            base.Dispose(disposing);
        }

        public override long Seek(long offset, SeekOrigin origin) =>
            throw new NotSupportedException();

        public override void SetLength(long value) => throw new NotSupportedException();

        public override void Flush() { }

        public override void Write(byte[] buffer, int offset, int count) =>
            throw new NotSupportedException();
    }
}
