using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.ChatGpt;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using SdkClient = ModelContextProtocol.Client.McpClient;

namespace Foxwarm.Tests;

// The status facts and the unfinished message leave by two ways: internal tools, whose results are
// masked again when they return, and the inbound MCP read, which has no later masking.
public sealed partial class SessionLiveStatusTests
{
    private sealed record Seen(JsonObject Status, string View, JsonObject External)
    {
        internal JsonNode Execution => External["executionState"]!;
        internal string Preview => SessionWait.Text(External["preview"])!;

        // Every text a reader got, unescaped, so a value split by JSON escapes can't hide.
        internal string All => string.Join('\n', Strings(Status).Append(View).Concat(Strings(External)));

        private static IEnumerable<string> Strings(JsonNode? node) =>
            node switch
            {
                JsonObject value => value.SelectMany(field => Strings(field.Value)),
                JsonArray value => value.SelectMany(Strings),
                _ => SessionWait.Text(node) is { } text ? [text] : [],
            };
    }

    private static async Task<Seen> Read(InboundMcpFixture f, SdkClient client, SessionOwner owner)
    {
        // As the tool registry returns it: masked again, after everything was shortened.
        async Task<JsonNode> Internal(string tool, JsonObject args) =>
            f.Configuration.Secrets.Redact(await f.Manager.ObserveAsync(f.Target, tool, args), "tool-output")!;
        var status = await Internal("session", new JsonObject { ["sessionId"] = owner.Id });
        var view = await Internal("view_session", new JsonObject { ["sessionId"] = owner.Id, ["toolDetail"] = "full" });
        var external = await InboundMcpFixture.CallAsync(
            client,
            "foxwarm_session",
            new JsonObject { ["action"] = "read", ["sessionId"] = owner.Id, ["toolDetail"] = "full" }
        );
        return new(status["runtime"]!.AsObject(), SessionWait.Text(view["output"])!, external["structuredContent"]!.AsObject());
    }

    private static void AssertNoPiece(string secret, string text)
    {
        for (var start = 0; start + 6 <= secret.Length; start++)
            Assert.DoesNotContain(secret.Substring(start, 6), text);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_retry_never_shows_what_the_provider_wrote(bool compaction)
    {
        await using var f = await InboundMcpFixture.CreateAsync();
        f.Configuration.Secrets.Store.Set("live-key", Secret);
        var owner = await Requesting(f.Manager);
        await using var client = await f.ClientAsync();
        if (compaction)
            owner.BeginCompactPhase();
        // Long enough for the value to straddle every limit the status text could be cut at.
        foreach (var before in new[] { 0, 180, 190, 1000 })
        {
            var failure = ModelAttemptFailure.Http(503, new string('y', before) + "quoted request " + Secret);
            var retry = new ModelRetryEvent(1, 6, failure.Kind, failure.Message, "wire", null, failure.Status, 2, 30_000, WaitId: "w")
            {
                Fault = ModelFault.Of(failure, null),
            };
            if (compaction)
                owner.SetCompactRuntime("op", "planning", background: false, SessionOwner.RetryProjection(retry), "auto", 1, "request");
            else
                owner.SetModelRetry(retry);
            var seen = await Read(f, client, owner);
            Assert.Equal("HTTP 503", SessionWait.Text(seen.Status["retry"]!["reason"]));
            Assert.Equal("HTTP 503", SessionWait.Text(seen.Execution["retry"]!["reason"]));
            Assert.Matches(@"; retry 2/6 in \d+s: HTTP 503\.", seen.View);
            Assert.Matches(@"; retry 2/6 in \d+s: HTTP 503\.", seen.Preview);
            Assert.DoesNotContain("quoted request", seen.All);
            Assert.DoesNotContain("yyy", seen.All);
            AssertNoPiece(Secret, seen.All);
        }
    }

    [Fact]
    public void Every_failure_has_a_fixed_name_without_the_provider_text()
    {
        static string Of(Exception error, string kind = "request-error") =>
            ModelFault.Of(new ModelAttemptFailure("private text", kind, true, true), error);
        static OpenAiResponsesTerminalException Terminal(string kind, string? status = null, string? code = null) =>
            new(kind, "private text", status, code, null);
        Assert.Equal("HTTP 503", ModelFault.Of(ModelAttemptFailure.Http(503, "private text"), null));
        Assert.Equal("HTTP 429 (rate limited)", ModelFault.Of(ModelAttemptFailure.Http(429, "private text"), null));
        Assert.Equal("timed out", Of(new TimeoutException("private text")));
        Assert.Equal("timed out", Of(new ResponsesStreamReadException(new TaskCanceledException())));
        Assert.Equal("connection failed", Of(new HttpRequestException("private text", new SocketException((int)SocketError.ConnectionRefused))));
        Assert.Equal("connection lost", Of(new ResponsesStreamReadException(new IOException("private text"))));
        Assert.Equal("connection lost", Of(new HttpRequestException("private text")));
        Assert.Equal("connection lost", Of(new ResponsesStreamException(ResponsesStreamErrorCategory.EofBeforeCompleted, "private text")));
        Assert.Equal("invalid response", Of(new MalformedSseEventJsonException("private text", new FormatException())));
        Assert.Equal("invalid response", Of(new InvalidOperationException("private text"), "response-error"));
        Assert.Equal("incomplete response", Of(Terminal("response.incomplete")));
        Assert.Equal("rate limited", Of(Terminal("response.failed", code: "rate_limit_exceeded")));
        Assert.Equal("HTTP 500", Of(Terminal("error", status: "500")));
        // A status that isn't one is the provider's text.
        Assert.Equal("provider error", Of(Terminal("error", status: "private text", code: "private text")));
        Assert.Equal("provider error", Of(new InvalidDataException("private text")));
        Assert.Equal("text redaction failed", Of(new InvalidOperationException("private text"), "text-redaction"));
        Assert.Equal("request failed", Of(new InvalidOperationException("private text")));
        Assert.Equal("address blocked", ModelFault.Of(ModelAttemptFailure.Refused(new InvalidOperationException("private text")), null));
        Assert.Equal("API key rejected", ModelFault.OfCause("authentication"));
        Assert.Equal("ChatGPT usage limit reached", ModelFault.OfCause(ChatGptFailures.UsageLimit));
        Assert.Null(ModelFault.OfCause("private text"));
    }

    [Theory]
    [InlineData("\n")]
    [InlineData("\r\n")]
    public async Task A_secret_with_several_lines_is_masked_in_written_arguments(string lineBreak)
    {
        const string secret = "first-line-A123\nsecond \"line\"-B456\nthird-line-C789";
        await using var f = await InboundMcpFixture.CreateAsync();
        f.Configuration.Secrets.Store.Set("live-key", secret);
        var owner = await Requesting(f.Manager);
        await using var client = await f.ClientAsync();
        var args = new JsonObject { ["content"] = "key: " + secret.Replace("\n", lineBreak) + " end" }.ToJsonString();
        var from = args.IndexOf("first", StringComparison.Ordinal);
        var end = args.IndexOf(" end", StringComparison.Ordinal);
        for (var written = from + 4; written <= end; written += written + 5 > end && written < end ? end - written : 5)
        {
            owner.PublishDraftProgress(Progress(calls: ("write", args[..written])));
            var seen = await Read(f, client, owner);
            foreach (var piece in new[] { "firs", "seco", "line", "thir", "A123", "B456" })
                Assert.DoesNotContain(piece, seen.All);
            Assert.Contains("key: ", seen.Preview);
        }
        owner.PublishDraftProgress(Progress(calls: ("write", args)));
        var complete = await Read(f, client, owner);
        Assert.Contains("key: [[FW_SECRET:live-key]] end", complete.Preview);
        Assert.Contains("key: [[FW_SECRET:live-key]] end", complete.View);
    }

    [Fact]
    public void An_unfinished_text_leaves_out_every_start_of_a_value()
    {
        // The last line of a key is too short to be known on its own.
        var lines = new[] { new string('A', 40) + "first", new string('B', 40) + "second", "shortLast=" };
        var pem = "-----BEGIN PRIVATE KEY-----\n" + string.Join('\n', lines) + "\n-----END PRIVATE KEY-----";
        var redactor = new SecretRedactor([new("deploy", pem), new("one", "abcdefghijklmnop"), new("two", "mnopqrstuvwxyz")]);
        foreach (var form in new[] { pem, pem.Replace("\n", "\r\n"), pem.Replace("\n", "\\n"), pem.Replace("\n", "\\r\\n") })
        {
            for (var written = 4; written < form.Length; written++)
                Assert.Equal("key ", redactor.RedactUnfinished("key " + form[..written]));
            Assert.Equal("key [[FW_SECRET:deploy]]", redactor.RedactUnfinished("key " + form));
        }
        // A complete value whose ending starts another one stays masked as a whole.
        Assert.Equal("[[FW_SECRET:one]]", redactor.RedactUnfinished("abcdefghijklmnop"));
        Assert.Equal("[[FW_SECRET:one]] ", redactor.RedactUnfinished("abcdefghijklmnop mnopq"));
        Assert.Equal("[[FW_SECRET:one]] and more", redactor.RedactUnfinished("abcdefghijklmnop and more"));
        Assert.Equal("plain text", redactor.RedactUnfinished("plain text"));
        Assert.Equal("", redactor.RedactUnfinished(""));
        Assert.Equal("text", SecretRedactor.Empty.RedactUnfinished("text"));
    }

    [Fact]
    public async Task Activity_and_tool_names_are_masked_before_they_are_shortened()
    {
        await using var f = await InboundMcpFixture.CreateAsync();
        f.Configuration.Secrets.Store.Set("live-key", Secret);
        var owner = await Requesting(f.Manager);
        await using var client = await f.ClientAsync();
        async Task<Seen> Check()
        {
            var seen = await Read(f, client, owner);
            AssertNoPiece(Secret, seen.All);
            AssertNoPiece(Secret, owner.RuntimeSnapshot().ToJsonString());
            AssertNoPiece(Secret, (await Internal()).ToJsonString());
            return seen;
        }
        Task<JsonObject> Internal() => f.Manager.ObserveAsync(f.Target, "session", new JsonObject { ["action"] = "list" });

        // The limit of an activity text falls inside the value.
        foreach (var before in new[] { 5, 180, 190 })
        {
            var opening = new string('r', before);
            owner.ClearDraft();
            owner.BeginDraft("request");
            owner.PublishDraftProgress(Progress($"**{opening} {Secret}**\n\nText"));
            Assert.Contains(opening, SessionWait.Text((await Check()).Status["activity"]));
            owner.PublishDraftProgress(
                Progress($"**{opening} {Secret}**\n\nText", calls: ("exec", new JsonObject { ["summary"] = $"Check {opening} {Secret}", ["command"] = "true" }.ToJsonString()))
            );
            Assert.StartsWith("Check " + opening, SessionWait.Text((await Check()).Status["activity"]));
        }
        Assert.Contains("[[FW_SECRET:live-key]]", SessionWait.Text((await ActivityOf($"**Review {Secret}**"))));

        owner.PublishDraftProgress(Progress(calls: ("ctl", new JsonObject { ["command"] = $"tool call mcp:example/{Secret} --args @a", ["a"] = new JsonObject(), ["values"] = new JsonObject { ["a"] = new JsonObject() } }.ToJsonString())));
        var named = await Check();
        Assert.Contains("tool-call", named.Preview);
        owner.PublishDraftProgress(Progress(calls: (Secret, "{}")));
        Assert.Equal("[[FW_SECRET:live-key]]", SessionWait.Text((await Check()).Status["generating"]!["tool"]));

        // Committed reasoning keeps its text for replay; only what is shown of it is masked.
        owner.ClearDraft();
        await Host(owner).AppendHistoryMessageStrictAsync(
            new JsonObject
            {
                ["role"] = "model",
                ["parts"] = new JsonArray(new JsonObject { ["thinking"] = $"**Committed {Secret}**\n\nText" }),
            }
        );
        Assert.Equal("Committed [[FW_SECRET:live-key]]", SessionWait.Text((await Check()).Status["activity"]));
        Assert.Contains(Secret, owner.History().Last().ToJsonString());

        async Task<JsonNode?> ActivityOf(string reasoning)
        {
            owner.ClearDraft();
            owner.BeginDraft("request");
            owner.PublishDraftProgress(Progress(reasoning));
            return (await Check()).Status["activity"];
        }
    }

    [Fact]
    public async Task A_page_read_across_a_retry_drops_the_old_attempts_text()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = await Requesting(f);
        owner.PublishDraftProgress(Progress(text: "OLD ATTEMPT"));
        var renderer = new ContextPreviewRenderer(new());
        Task<SessionViewPage>? reading = null;
        // The reader captures the draft, then waits for the state this holds.
        owner.Entry.WithState(_ =>
        {
            reading = Task.Run(() => owner.ViewPage(new(), renderer));
            Thread.Sleep(300);
            owner.ClearDraft();
            owner.BeginDraft("request-2");
            owner.BeginModelAttempt();
            owner.PublishDraftProgress(Progress("NEW REASONING"));
            return 0;
        });
        var page = await reading!.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("reasoning", page.Live!.Generation!.Phase);
        Assert.Null(page.Draft);
        Assert.Equal("NEW REASONING", owner.ViewPage(new(), renderer).Draft!.Progress.Reasoning);
    }

    [Fact]
    public async Task Interleaved_calls_name_the_one_that_grew_or_none()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = await Requesting(f);
        async Task<string?> Tool(string first, string second)
        {
            owner.PublishDraftProgress(Progress(calls: [("write", first), ("read", second)]));
            var generating = (await Status(f, owner.Id))["generating"]!;
            Assert.Equal("tool-call", SessionWait.Text(generating["phase"]));
            return SessionWait.Text(generating["tool"]);
        }
        owner.PublishDraftProgress(Progress(calls: ("write", "")));
        Assert.Equal("read", await Tool("", ""));
        Assert.Equal("write", await Tool("{\"a", ""));
        Assert.Equal("read", await Tool("{\"a", "{\"b"));
        Assert.Null(await Tool("{\"a\":1", "{\"b\":1"));
        Assert.Equal("write", await Tool("{\"a\":1}", "{\"b\":1"));
    }
}
