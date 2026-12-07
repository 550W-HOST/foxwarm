using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class CompletionsTests
{
    private static JsonObject Obj(string json) => JsonNode.Parse(json)!.AsObject();

    private static JsonObject Event(string json) =>
        Obj("{\"choices\":[{\"index\":0,\"delta\":" + json + "}]}");

    [Fact]
    public async Task Collector_reads_split_utf8_ignores_done_until_eof_and_discards_unterminated_tail()
    {
        var first = Event("""{"content":"hé🙂"}""").ToJsonString();
        var second = Event("""{"content":" after"}""").ToJsonString();
        await using var stream = new OneByteStream(
            Encoding.UTF8.GetBytes(
                "\uFEFFdata: "
                    + Event("""{"content":"source-ignored"}""").ToJsonString()
                    + "\n\ndata: "
                    + first
                    + "\r\n\r\ndata: [DONE]\n\ndata: "
                    + second
                    + "\n\ndata: {unterminated"
            )
        );
        var response = await CompletionsSseCollector.CollectAsync(stream, CancellationToken.None);
        Assert.Equal(
            "hé🙂 after",
            response["choices"]![0]!["message"]!["content"]!.GetValue<string>()
        );
        Assert.True(stream.Disposed);
    }

    private sealed class OneByteStream(byte[] bytes) : MemoryStream(bytes)
    {
        public bool Disposed { get; private set; }

        public override ValueTask<int> ReadAsync(
            Memory<byte> buffer,
            CancellationToken token = default
        ) => base.ReadAsync(buffer[..Math.Min(1, buffer.Length)], token);

        protected override void Dispose(bool disposing)
        {
            Disposed = true;
            base.Dispose(disposing);
        }
    }
}
