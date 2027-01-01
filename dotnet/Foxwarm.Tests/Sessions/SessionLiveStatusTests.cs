using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// What models read about a Session while it works: the request's phase and age, running tools and
// retries in every status, and the unfinished message in `session view`.
public sealed partial class SessionLiveStatusTests
{
    private const string Secret = "synthetic-live-value-0123456789";

    private static ResponsesStreamProgress Progress(string reasoning = "", string text = "", params (string Name, string Args)[] calls) =>
        new(reasoning, text, calls.Select((call, index) => new ResponsesToolCallProgress(index + 10, "c" + index, call.Name, call.Args)).ToArray());

    private static LocalSessionTurnHost Host(SessionOwner owner, params JsonObject[] calls) =>
        new(
            owner.Entry,
            owner.Registry.Store,
            new RequestChatService(new ActivityIndexTests.ScriptedChat(calls), owner),
            owner.Registry.HostFor(owner.Id).RuntimeTools
        );

    private static Task<SessionOwner> Requesting(MainToolScriptTests.Fixture f) => Requesting(f.Manager);

    private static async Task<SessionOwner> Requesting(SessionManager manager)
    {
        var owner = await manager.CreateNamedAsync("main", "busy", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await ForkClearLifecycleTests.AppendAsync(owner, VectorFixture.Message("write the report", "user"));
        Assert.True(await Host(owner).TryClaimBusyAsync());
        owner.BeginModelAttempt();
        owner.BeginDraft("request");
        return owner;
    }

    private static Task<string> View(MainToolScriptTests.Fixture f, string id, JsonObject? options = null) =>
        View(f.Manager, f.Owner, id, options);

    private static async Task<string> View(SessionManager manager, SessionOwner reader, string id, JsonObject? options = null)
    {
        var args = options is null ? new JsonObject() : (JsonObject)options.DeepClone();
        args["sessionId"] = id;
        return SessionWait.Text((await manager.ObserveAsync(reader, "view_session", args))["output"])!;
    }

    private static async Task<JsonObject> Status(MainToolScriptTests.Fixture f, string id) =>
        (await f.Manager.ObserveAsync(f.Owner, "session", new JsonObject { ["sessionId"] = id }))["runtime"]!.AsObject();

    private static async Task<JsonObject> Listed(MainToolScriptTests.Fixture f, string id) =>
        (await f.Manager.ObserveAsync(f.Owner, "session", new JsonObject { ["action"] = "list" }))["sessions"]!
            .AsArray()
            .Single(row => SessionWait.Text(row!["id"]) == id)!
            .AsObject();

    private static async Task<JsonObject> Until(Func<Task<JsonObject>> read, Func<JsonObject, bool> done)
    {
        for (var attempt = 0; attempt < 400; attempt++)
        {
            var value = await read();
            if (done(value))
                return value;
            await Task.Delay(25);
        }
        throw new TimeoutException();
    }

    [Fact]
    public async Task A_request_reports_the_kind_it_writes_with_counts_and_times()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = await Requesting(f);
        var waiting = (await Status(f, owner.Id))["generating"]!.AsObject();
        Assert.Equal(["phase", "seconds"], waiting.Select(field => field.Key));
        Assert.Equal("waiting", SessionWait.Text(waiting["phase"]));
        Assert.Contains("requesting-model; generating (0s): waiting, no output yet", await View(f, owner.Id));

        owner.PublishDraftProgress(Progress("**Plan** first"));
        Assert.Equal("reasoning", SessionWait.Text((await Status(f, owner.Id))["generating"]!["phase"]));
        owner.PublishDraftProgress(Progress("**Plan** first", "Hello"));
        Assert.Equal("text", SessionWait.Text((await Status(f, owner.Id))["generating"]!["phase"]));
        owner.PublishDraftProgress(Progress("**Plan** first", "Hello", ("write", "{\"filePath\":\"/private/x\",")));
        // Output that repeats itself is not new output.
        await Task.Delay(1100);
        owner.PublishDraftProgress(Progress("**Plan** first", "Hello", ("write", "{\"filePath\":\"/private/x\",")));

        var status = (await Status(f, owner.Id))["generating"]!;
        Assert.Equal("tool-call", SessionWait.Text(status["phase"]));
        Assert.Equal("write", SessionWait.Text(status["tool"]));
        Assert.Equal(
            """{"reasoning":14,"text":5,"toolArguments":25}""",
            status["characters"]!.ToJsonString()
        );
        Assert.True(SessionWait.Number(status["lastOutputSeconds"]) >= 1);

        var row = await Listed(f, owner.Id);
        Assert.Equal("requesting-model", SessionWait.Text(row["state"]));
        Assert.Equal(["phase", "tool", "seconds", "lastOutputSeconds"], row["generating"]!.AsObject().Select(field => field.Key));
        Assert.DoesNotContain("/private/x", row.ToJsonString());
        Assert.DoesNotContain("/private/x", status.ToJsonString());

        // A ctl call is named by its command once that is written.
        owner.PublishDraftProgress(Progress("**Plan** first", "Hello", ("ctl", "{\"command\":\"memory edit NOTES.md --new-text @next\",\"val")));
        Assert.Equal("memory edit", SessionWait.Text((await Status(f, owner.Id))["generating"]!["tool"]));
        // The published state that the WebUI reads is unchanged.
        Assert.False(owner.RuntimeSnapshot().ContainsKey("generating"));
    }

    [Fact]
    public async Task The_newest_page_ends_with_the_unfinished_message_under_the_page_options()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = await Requesting(f);
        const string heading = "[in progress, not yet saved to history] model:";
        Assert.DoesNotContain(heading, await View(f, owner.Id));

        var reasoning = "first thought " + new string('r', 900) + " last thought";
        var text = "opening words " + new string('t', 9000) + " closing words";
        var args = "{\"filePath\":\"/tmp/a\",\"content\":\"" + new string('a', 9000) + " newest";
        owner.PublishDraftProgress(Progress(reasoning, text, ("write", args)));

        var names = await View(f, owner.Id);
        Assert.True(names.Length <= 6000, "length " + names.Length);
        Assert.True(names.IndexOf("write the report", StringComparison.Ordinal) < names.IndexOf(heading, StringComparison.Ordinal));
        Assert.Contains("[reasoning] [", names);
        Assert.Contains("last thought", names);
        Assert.DoesNotContain("first thought", names);
        Assert.Contains("earlier characters omitted] …t", names);
        Assert.Contains("closing words", names);
        Assert.DoesNotContain("opening words", names);
        Assert.Contains($"write — {args.Length:N0} characters of arguments so far", names);
        Assert.DoesNotContain("newest", names);

        var full = await View(f, owner.Id, new() { ["parts"] = new JsonArray("tools"), ["toolDetail"] = "full", ["previewLength"] = 2000 });
        Assert.True(full.Length <= 2000, "length " + full.Length);
        Assert.Contains("[call:write] [", full);
        Assert.Contains(" newest", full);
        Assert.DoesNotContain("closing words", full);
        Assert.DoesNotContain("[reasoning]", full);
        var snippets = await View(f, owner.Id, new() { ["toolDetail"] = "snippets" });
        Assert.Contains(" newest", snippets);
        Assert.DoesNotContain("/tmp/a", snippets);
        Assert.DoesNotContain("closing words", await View(f, owner.Id, new() { ["parts"] = new JsonArray("images") }));

        // A filter reads the whole message, not only the shown end.
        Assert.Contains("closing words", await View(f, owner.Id, new() { ["contentFilter"] = "opening words" }));
        Assert.DoesNotContain(heading, await View(f, owner.Id, new() { ["contentFilter"] = "absent" }));
        Assert.DoesNotContain(heading, await View(f, owner.Id, new() { ["excludeRegex"] = "opening" }));

        Assert.DoesNotContain(heading, await View(f, owner.Id, new() { ["start"] = -1 }));
        Assert.DoesNotContain(heading, await View(f, owner.Id, new() { ["before"] = 1 }));
        var header = await View(f, owner.Id, new() { ["count"] = 0 });
        Assert.DoesNotContain(heading, header);
        Assert.Contains("generating (", header);
        foreach (var length in new[] { 1000, 1500, 20000 })
            foreach (var detail in new[] { "names", "snippets", "full" })
            {
                var bounded = await View(f, owner.Id, new() { ["previewLength"] = length, ["toolDetail"] = detail });
                Assert.True(bounded.Length <= length, $"{bounded.Length} of {length} with {detail}");
                Assert.Contains("closing words", bounded);
            }
    }

    // `between`: the view runs after the commit and before the draft gives the part up.
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Committed_output_is_not_repeated_and_the_counts_keep_it(bool between)
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = await Requesting(f);
        if (between)
            owner.Entry.HistoryAppended = null;
        ResponsesStreamPart[] parts =
        [
            new(0, "text", 0, Text: "Committed commentary."),
            new(1, "text", 0, Text: "Still open"),
        ];
        owner.PublishDraftProgress(new("", "Committed commentary.Still open", [], parts));
        JsonObject Row(string text, int start, int end, bool complete) =>
            new()
            {
                ["role"] = "model",
                ["parts"] = new JsonArray(new JsonObject { ["text"] = text }),
                ["__meta"] = new JsonObject
                {
                    ["llmRequestId"] = "request",
                    ["llmSegment"] = new JsonObject { ["outputStart"] = start, ["outputEndExclusive"] = end, ["complete"] = complete },
                },
            };
        var host = Host(owner);
        await host.AppendHistoryMessageStrictAsync(Row("Committed commentary.", 0, 1, false));
        owner.PublishDraftProgress(new("", "Committed commentary.Still open now", [], [parts[0], parts[1] with { Text = "Still open now" }]));
        var page = await View(f, owner.Id);
        Assert.Equal(2, page.Split("Committed commentary.").Length);
        Assert.Contains("model:\nStill open now", page);
        Assert.Equal(35, SessionWait.Number((await Status(f, owner.Id))["generating"]!["characters"]!["text"]));

        await host.AppendHistoryMessageStrictAsync(Row("Still open now", 1, 2, true));
        page = await View(f, owner.Id);
        Assert.Equal(2, page.Split("Still open now").Length);
        Assert.DoesNotContain("in progress, not yet saved", page);
    }

    [Theory]
    [InlineData("text")]
    [InlineData("reasoning")]
    [InlineData("arguments")]
    public async Task Secrets_are_masked_before_the_end_is_kept_and_while_half_written(string kind)
    {
        await using var f = await InboundMcpFixture.CreateAsync();
        f.Configuration.Secrets.Store.Set("live-key", Secret);
        var owner = await Requesting(f.Manager);
        ResponsesStreamProgress Written(string value) =>
            kind switch
            {
                "text" => Progress(text: value),
                "reasoning" => Progress(reasoning: value),
                _ => Progress(calls: ("write", value)),
            };
        // Whatever the cut, no piece of the value survives it.
        for (var after = 0; after < 3000; after += 7)
        {
            owner.PublishDraftProgress(Written(new string('x', 3000) + Secret + new string('y', after)));
            var page = await View(f.Manager, f.Target, owner.Id, new() { ["toolDetail"] = "full", ["previewLength"] = 1000 });
            for (var start = 0; start + 6 <= Secret.Length; start++)
                Assert.DoesNotContain(Secret.Substring(start, 6), page);
        }
        for (var written = 4; written < Secret.Length; written++)
        {
            owner.PublishDraftProgress(Written("the key is " + Secret[..written]));
            Assert.DoesNotContain(Secret[..4], await View(f.Manager, f.Target, owner.Id, new() { ["toolDetail"] = "full" }));
        }
        owner.PublishDraftProgress(Written("the key is " + Secret));
        Assert.Contains("the key is [[FW_SECRET:", await View(f.Manager, f.Target, owner.Id, new() { ["toolDetail"] = "full" }));
    }

    [Fact]
    public async Task An_external_read_adds_the_same_facts_to_its_execution_state()
    {
        await using var f = await InboundMcpFixture.CreateAsync();
        var owner = await Requesting(f.Manager);
        owner.PublishDraftProgress(Progress(text: "half an answer"));
        await using var client = await f.ClientAsync();
        var result = await InboundMcpFixture.CallAsync(client, "foxwarm_session", new JsonObject { ["action"] = "read", ["sessionId"] = owner.Id });
        var page = result["structuredContent"]!;
        Assert.Equal(["state", "busy", "queueLength", "generating"], page["executionState"]!.AsObject().Select(field => field.Key));
        Assert.Equal("text", SessionWait.Text(page["executionState"]!["generating"]!["phase"]));
        Assert.Contains("[in progress, not yet saved to history] model:\nhalf an answer", SessionWait.Text(page["preview"]));
    }

    [Fact]
    public async Task A_retry_reports_its_attempt_delay_and_reason_instead_of_the_failed_output()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = await Requesting(f);
        owner.PublishDraftProgress(Progress(text: "half an answer"));
        owner.SetModelRetry(new(2, 6, "http", "synthetic\noverload", "wire", null, "503", 3, 30_000, WaitId: "w") { Fault = "HTTP 503" });
        var status = await Status(f, owner.Id);
        Assert.False(status.ContainsKey("generating"));
        Assert.Equal(["attempt", "maxAttempts", "inSeconds", "reason"], status["retry"]!.AsObject().Select(field => field.Key));
        Assert.Equal(3, SessionWait.Number(status["retry"]!["attempt"]));
        Assert.InRange(SessionWait.Number(status["retry"]!["inSeconds"])!.Value, 25, 30);
        Assert.Equal("HTTP 503", SessionWait.Text(status["retry"]!["reason"]));
        var page = await View(f, owner.Id);
        Assert.Contains("; retry 3/6 in ", page);
        Assert.DoesNotContain("half an answer", page);
        Assert.Equal(["attempt", "inSeconds"], (await Listed(f, owner.Id))["retry"]!.AsObject().Select(field => field.Key));

        owner.ClearDraft();
        owner.BeginModelAttempt();
        Assert.Equal("waiting", SessionWait.Text((await Status(f, owner.Id))["generating"]!["phase"]));
        Assert.False((await Status(f, owner.Id)).ContainsKey("retry"));
    }

    [Fact]
    public async Task Parallel_tools_name_one_and_count_the_others_until_one_is_left()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        static JsonObject Exec(string id, string command) =>
            ActivityIndexTests.Call(id, "exec", new JsonObject { ["summary"] = id, ["command"] = command, ["timeout"] = 30 });
        var owner = await f.Manager.CreateNamedAsync("main", "busy", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var host = Host(owner, Exec("long", "sleep 3"), Exec("other", "sleep 1"), Exec("third", "sleep 1"));
        Assert.True(await host.TryClaimBusyAsync());
        var turn = host.ChatAsync("turn");
        var three = await Until(() => Status(f, owner.Id), status => SessionWait.Number(status["tool"]?["moreRunning"]) == 2);
        Assert.Equal("running-tool", SessionWait.Text(three["state"]));
        Assert.Equal("exec", SessionWait.Text(three["tool"]!["name"]));
        Assert.Equal("master", SessionWait.Text(three["tool"]!["node"]));
        Assert.False(three.ContainsKey("generating"));
        Assert.Contains("exec on master, 2 more running", await View(f, owner.Id));
        var row = await Listed(f, owner.Id);
        Assert.Equal(["name", "seconds", "moreRunning"], row["tool"]!.AsObject().Select(field => field.Key));

        var one = await Until(() => Status(f, owner.Id), status => status["tool"] is JsonObject tool && !tool.ContainsKey("moreRunning"));
        Assert.True(SessionWait.Number(one["tool"]!["seconds"]) >= 1);
        await turn.WaitAsync(TimeSpan.FromSeconds(30));
        await host.ReleaseBusyAsync();
        Assert.Equal(["state"], (await Status(f, owner.Id)).Select(field => field.Key));
    }

    [Fact]
    public async Task A_call_that_waits_for_approval_says_so()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes("version: 1\nrules:\n- {id: confirm, tool: {source: node, name: exec}, action: ask}\n"),
            CancellationToken.None
        );
        var owner = await f.Manager.CreateNamedAsync("main", "busy", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var host = Host(owner, ActivityIndexTests.Call("held", "exec", new JsonObject { ["command"] = "true" }));
        Assert.True(await host.TryClaimBusyAsync());
        var turn = host.ChatAsync("turn");
        var held = await Until(() => Status(f, owner.Id), status => SessionCatalog.Flag(status["tool"]?["awaitingApproval"]));
        Assert.Equal("exec", SessionWait.Text(held["tool"]!["name"]));
        Assert.Contains("exec on master, waiting for approval", await View(f, owner.Id));
        Assert.True(SessionCatalog.Flag((await Listed(f, owner.Id))["tool"]!["awaitingApproval"]));
        var pending = owner.Entry.WithState(state => SessionWait.Text(SessionApprovals.Pending(state.Meta).First()["id"]))!;
        await f.Manager.DecideToolApprovalAsync(owner, pending, true, null, new JsonObject { ["kind"] = "administrator" });
        await turn.WaitAsync(TimeSpan.FromSeconds(30));
        await host.ReleaseBusyAsync();
    }

    [Fact]
    public void A_session_that_is_not_loaded_here_gets_no_invented_facts()
    {
        var state = SessionRuntimeState.Build(
            busy: true,
            stopping: false,
            busyStartedAt: 1000,
            queueLength: 0,
            wait: null,
            toolActive: false,
            compacting: false
        );
        Assert.Equal(["state"], SessionStatus.RuntimeFields(state, compact: true).Select(field => field.Key));
        state["active"]!["phase"] = "compaction";
        Assert.False(SessionStatus.RuntimeFields(state, live: new(2000, null, 0)).ContainsKey("generating"));
    }
}
