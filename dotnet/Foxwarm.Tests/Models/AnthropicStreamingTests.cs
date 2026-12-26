using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class AnthropicStreamingTests
{

    private static ResponsesClientOptions Options() =>
        new(new Uri("http://localhost"), "wire", "a/wire", "", "", 713);

    private static string Event(string json) => "data: " + json + "\n\n";

    private const string Start =
        """{"type":"message_start","message":{"id":"m","usage":{"input_tokens":40,"output_tokens":1,"cache_creation_input_tokens":99,"cache_read_input_tokens":12}}}""";
    private const string TextStart =
        """{"type":"content_block_start","index":0,"content_block":{"type":"text","text":"hé"}}""";
    private const string Close = """{"type":"content_block_stop","index":0}""";
    private const string Stop =
        """{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7,"output_tokens_details":{"thinking_tokens":3}}}""";
    private const string End = """{"type":"message_stop"}""";

    [Fact]
    public async Task Indexed_stream_orders_blocks_preserves_opaque_evidence_and_replaces_cumulative_usage_before_socket_EOF()
    {
        var stream = new PushStream();
        var updates = new List<ResponsesStreamProgress>();
        using var client = Client(stream);
        var service = new AnthropicMessagesService(
            client,
            Options(),
            progress: (_, value) => updates.Add(value)
        );
        var pending = service.ChatAsync("session", [], CancellationToken.None);
        var events = new[]
        {
            Start,
            """{"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"b","name":"read","input":{}}}""",
            """{"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"{\"filePath\":"}}""",
            """{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"reason"}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"opaque-signature"}}""",
            Close,
            """{"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"opaque-redacted"}}""",
            """{"type":"content_block_stop","index":1}""",
            """{"type":"content_block_start","index":2,"content_block":{"type":"text","text":"hé"}}""",
            """{"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"llo"}}""",
            """{"type":"content_block_stop","index":2}""",
            """{"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"\"file\"}"}}""",
            """{"type":"content_block_stop","index":3}""",
            Stop,
            """{"type":"message_delta","delta":{},"usage":{"output_tokens":9,"output_tokens_details":{"thinking_tokens":4}}}""",
            End,
        };
        var bytes = Encoding.UTF8.GetBytes(
            string.Concat(events.Select(Event)) + "data: not part of the message\n\n"
        );
        // Split a non-ASCII scalar across actual ReadAsync chunks.
        for (var offset = 0; offset < bytes.Length; offset += 7)
            stream.Push(bytes[offset..Math.Min(offset + 7, bytes.Length)]);
        var result = await pending.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.True(stream.Disposed);
        var parts = result.AssistantMessage!["parts"]!.AsArray();
        Assert.Equal("reason", parts[0]!["thinking"]!.ToString());
        Assert.Equal("opaque-signature", parts[0]!["providerMeta"]!["signature"]!.ToString());
        Assert.Equal("opaque-redacted", parts[1]!["providerMeta"]!["redactedThinking"]!.ToString());
        Assert.Equal("héllo", parts[2]!["text"]!.ToString());
        Assert.Equal("file", parts[3]!["functionCall"]!["args"]!["filePath"]!.ToString());
        Assert.Equal(139, result.Usage!["inputTokens"]!.GetValue<double>());
        Assert.Equal(12, result.Usage["cachedTokens"]!.GetValue<double>());
        Assert.Equal(9, result.Usage["outputTokens"]!.GetValue<double>());
        Assert.Equal(4, result.Usage["reasoningTokens"]!.GetValue<double>());
        Assert.Contains(updates, update => update.Reasoning == "reason");
        Assert.Contains(updates, update => update.Text == "héllo");
        Assert.Contains(
            updates,
            update =>
                update.ToolCalls.Any(call =>
                    call.Index == 3 && call.Arguments == "{\"filePath\":\"file\"}"
                )
        );
        Assert.DoesNotContain("opaque-", System.Text.Json.JsonSerializer.Serialize(updates));
    }

    [Fact]
    public async Task Confirmation_uses_the_concatenated_input_deltas()
    {
        var events = new[]
        {
            Start,
            """{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"w","name":"write","input":{}}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{ \"__con"}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"firm\": true, \"content\": \"x\" }"}}""",
            Close, Stop, End,
        };
        using var client = Client(new MemoryStream(Encoding.UTF8.GetBytes(string.Concat(events.Select(Event)))));
        var result = await new AnthropicMessagesService(client, Options()).ChatAsync("s", [], default);
        var call = result.AssistantMessage!["parts"]![0]!["functionCall"]!.AsObject();
        Assert.Equal("""{ "__confirm": true, "content": "x" }""", SessionWait.Text(call["rawArgsText"]));
        Assert.NotNull(Foxwarm.Tools.ToolCallControls.Plan([call], true)[0].Preset);
    }

    [Fact]
    public async Task Nested_duplicate_tool_input_is_rejected_without_losing_the_next_call()
    {
        var events = new[]
        {
            Start,
            """{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"bad","name":"edit","input":{}}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"filePath\":\"a\",\"edits\":[{\"oldText\":\"a\","}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\"oldText\":\"b\",\"newText\":\"c\"}]}"}}""",
            Close,
            """{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"good","name":"read","input":{}}}""",
            """{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"filePath\":\"file\"}"}}""",
            """{"type":"content_block_stop","index":1}""",
            """{"type":"message_delta","delta":{"stop_reason":"tool_use"}}""",
            End,
        };
        using var client = Client(new MemoryStream(Encoding.UTF8.GetBytes(string.Concat(events.Select(Event)))));
        var result = await new AnthropicMessagesService(client, Options()).ChatAsync("s", [], default);
        var parts = result.AssistantMessage!["parts"]!.AsArray();
        Assert.Equal(2, parts.Count);
        var bad = parts[0]!["functionCall"]!;
        Assert.Equal("bad", SessionWait.Text(bad["id"]));
        Assert.Empty(bad["args"]!.AsObject());
        Assert.Contains("oldText", SessionWait.Text(bad["argsParseError"]));
        var good = parts[1]!["functionCall"]!;
        Assert.Equal("good", SessionWait.Text(good["id"]));
        Assert.Null(good["argsParseError"]);
        Assert.Equal("file", SessionWait.Text(good["args"]!["filePath"]));
    }

    [Fact]
    public async Task Final_event_without_blank_line_is_flushed_at_EOF_and_partial_boundaries_fail()
    {
        var complete =
            Event(Start) + Event(TextStart) + Event(Close) + Event(Stop) + "data: " + End;
        using (var client = Client(new MemoryStream(Encoding.UTF8.GetBytes(complete))))
            Assert.Equal(
                "hé",
                (
                    await new AnthropicMessagesService(client, Options()).ChatAsync(
                        "s",
                        [],
                        CancellationToken.None
                    )
                ).AssistantMessage!["parts"]![0]!["text"]!.ToString()
            );
        foreach (
            var partial in new[]
            {
                Event(Start) + Event(TextStart) + Event(Close) + Event(Stop),
                Event(Start) + Event(TextStart) + Event(Stop) + Event(End),
                Event(Start) + Event(TextStart) + Event(Close) + Event(End),
                Event(Stop) + Event(End),
                Event(Start) + "data: {broken}\n\n",
                Event(Start)
                    + Event(
                        """{"type":"error","error":{"type":"overloaded_error","message":"busy"}}"""
                    ),
            }
        )
        {
            using var client = Client(new MemoryStream(Encoding.UTF8.GetBytes(partial)));
            await Assert.ThrowsAnyAsync<Exception>(() =>
                new AnthropicMessagesService(client, Options()).ChatAsync(
                    "s",
                    [],
                    CancellationToken.None
                )
            );
        }
    }

    [Theory]
    [InlineData("max_tokens")]
    [InlineData("model_context_window_exceeded")]
    public async Task Truncated_stream_reports_length_finish_reason(string reason)
    {
        var events = new[] { Start, TextStart, Close, Stop.Replace("end_turn", reason), End };
        using var client = Client(new MemoryStream(Encoding.UTF8.GetBytes(string.Concat(events.Select(Event)))));
        var result = await new AnthropicMessagesService(client, Options()).ChatAsync("s", [], default);
        Assert.Equal("length", result.FinishReason);
    }

    [Fact]
    public async Task An_explicit_refusal_is_still_a_non_retryable_provider_failure()
    {
        var events = new[] { Start, TextStart, Close, Stop.Replace("end_turn", "refusal"), End };
        using var client = Client(new MemoryStream(Encoding.UTF8.GetBytes(string.Concat(events.Select(Event)))));
        var failure = await Assert.ThrowsAsync<ModelAttemptFailure>(() =>
            new AnthropicMessagesService(client, Options()).ChatAsync("s", [], default));
        Assert.Equal(Foxwarm.Sessions.ModelStop.Refusal, failure.Stop);
        Assert.False(failure.Retryable);
    }

    private static HttpClient Client(Stream stream) =>
        new(
            new Handler(
                (_, _) =>
                    Task.FromResult(
                        new HttpResponseMessage(HttpStatusCode.OK)
                        {
                            Content = new StreamContent(stream),
                        }
                    )
            )
        )
        {
            Timeout = Timeout.InfiniteTimeSpan,
        };

    private sealed class Handler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send
    ) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken token
        ) => send(request, token);
    }

    private sealed class PushStream : Stream
    {
        private readonly Channel<byte[]> chunks = Channel.CreateUnbounded<byte[]>();
        private int reads;
        internal bool Disposed { get; private set; }

        internal void Push(string text) => Push(Encoding.UTF8.GetBytes(text));

        internal void Push(byte[] bytes) => chunks.Writer.TryWrite(bytes);

        internal async Task WaitForReads(int count)
        {
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            while (Volatile.Read(ref reads) < count)
                await Task.Delay(1, limit.Token);
        }

        public override async ValueTask<int> ReadAsync(
            Memory<byte> buffer,
            CancellationToken token = default
        )
        {
            Interlocked.Increment(ref reads);
            var bytes = await chunks.Reader.ReadAsync(token);
            bytes.CopyTo(buffer);
            return bytes.Length;
        }

        protected override void Dispose(bool disposing)
        {
            Disposed = true;
            chunks.Writer.TryComplete();
            base.Dispose(disposing);
        }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position
        {
            get => throw new NotSupportedException();
            set => throw new NotSupportedException();
        }

        public override void Flush() => throw new NotSupportedException();

        public override int Read(byte[] buffer, int offset, int count) =>
            throw new NotSupportedException();

        public override long Seek(long offset, SeekOrigin origin) =>
            throw new NotSupportedException();

        public override void SetLength(long length) => throw new NotSupportedException();

        public override void Write(byte[] buffer, int offset, int count) =>
            throw new NotSupportedException();
    }
}
