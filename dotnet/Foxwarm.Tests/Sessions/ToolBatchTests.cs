using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using static Foxwarm.Tests.ActivityIndexTests;

namespace Foxwarm.Tests;

public sealed class ToolBatchTests
{
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(10);

    private static JsonObject Tool(string id, string name, string? argument = null) =>
        Call(id, name, new JsonObject { [name == "ctl" ? "command" : "filePath"] = argument });

    private sealed class Gate : ITurnToolExecutor
    {
        internal readonly TaskCompletionSource Release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal readonly List<string> Starts = [];

        public async Task<JsonNode?> ExecuteAsync(JsonObject call, CancellationToken token)
        {
            var id = SessionWait.Text(call["id"])!;
            Starts.Add(id);
            if (id == "fault")
                throw new HttpRequestException("unexpected host error");
            if (id != "second")
                await Release.Task.WaitAsync(Deadline);
            return new JsonObject { [id == "failure" ? "error" : "output"] = id };
        }

        internal Task<JsonArray> Run(CancellationToken token, params JsonObject[] calls)
        {
            var store = new InMemorySessionAuthorityStore();
            var chat = new ControlledChat();
            var host = new LocalSessionTurnHost(new SessionRegistry(store, chat, this).Add("s"), store, chat, this);
            return host.ExecuteToolBatchAsync(ToolCallControls.Plan(calls), token);
        }
    }

    [Theory]
    [InlineData("exec", null, "read", "a")]
    [InlineData("exec", null, "write", "a")]
    [InlineData("run_script", null, "edit", "a")]
    [InlineData("run_script", null, "read", "a")]
    [InlineData("edit", "a", "exec", null)]
    [InlineData("write", "a", "run_script", null)]
    [InlineData("write", "a", "read", "b")]
    [InlineData("edit", "a", "edit", "./a")]
    [InlineData("read", "dir/../a", "write", "a")]
    [InlineData("ctl", "node copy master a master b", "exec", null)]
    [InlineData("exec", null, "ctl", "node copy master a master b")]
    [InlineData("send_to_session", null, "ctl", "session archive sample")]
    [InlineData("exec", null, "send_to_session", null)]
    [InlineData("exec", null, "task", null)]
    [InlineData("run_script", null, "create_child_session", null)]
    [InlineData("read", "a", "ctl", "node select master")]
    [InlineData("ctl", "node select master", "read", "a")]
    [InlineData("send_to_session", null, "task", null)]
    [InlineData("task", null, "create_child_session", null)]
    [InlineData("ctl", "tool call mcp:one/click", "ctl", "tool call mcp:one/screenshot")]
    [InlineData("browser_click", null, "browser_screenshot", null)]
    [InlineData("desktop_action", null, "desktop_screenshot", null)]
    [InlineData("read", "a", "wait", null)]
    [InlineData("wait", null, "exec", null)]
    [InlineData("exec", null, "ask_user", null)]
    [InlineData("ask_user", null, "read", "a")]
    [InlineData("unknown", null, "exec", null)]
    public async Task Later_call_stays_behind_its_prerequisite(string first, string? a, string second, string? b)
    {
        var gate = new Gate();
        var work = gate.Run(default, Tool("first", first, a), Tool("second", second, b));
        // The synchronous part of Run has dispatched every ready call up to its first await.
        Assert.Equal(["first"], gate.Starts);
        gate.Release.SetResult();
        var parts = await work.WaitAsync(Deadline);
        if (a == "node select master")
        {
            Assert.Equal("tool_call_skipped", SessionWait.Text(parts[1]!["functionResponse"]!["response"]!["code"]));
            Assert.Single(gate.Starts);
        }
        else
            Assert.Equal(["first", "second"], gate.Starts);
    }

    [Fact]
    public async Task Independent_calls_overlap_and_an_early_finisher_does_not_reorder_the_receipt()
    {
        var gate = new Gate();
        var work = gate.Run(default, Tool("failure", "read", "a"), Tool("b", "read", "b"),
            Tool("script", "run_script"), Tool("second", "exec"), Tool("list", "ctl", "session list"),
            Tool("search", "ctl", "tool search word"), Tool("left", "ctl", "tool call mcp:left/a"),
            Tool("right", "ctl", "tool call mcp:right/a"));
        string[] ids = ["failure", "b", "script", "second", "list", "search", "left", "right"];
        Assert.Equal(ids, gate.Starts);
        gate.Release.SetResult();
        var parts = await work.WaitAsync(Deadline);
        Assert.Equal(ids, parts.Select(p => SessionWait.Text(p!["functionResponse"]!["tool_use_id"])));
        Assert.Equal("failure", SessionWait.Text(parts[0]!["functionResponse"]!["response"]!["error"]));
        Assert.Equal("second", SessionWait.Text(parts[3]!["functionResponse"]!["response"]!["output"]));
    }

    [Fact]
    public async Task Patch_waits_for_a_read_of_any_header_but_unrelated_writes_overlap()
    {
        var gate = new Gate();
        var work = gate.Run(default, Tool("read", "read", "a"), Tool("write", "write", "c"),
            Tool("edit", "edit", "d"), Call("second", "edit", new JsonObject
            {
                ["apply_patch"] = "*** Delete File: b\n*** Delete File: a",
            }));
        Assert.Equal(["read", "write", "edit"], gate.Starts);
        gate.Release.SetResult();
        await work.WaitAsync(Deadline);
        Assert.Equal("second", gate.Starts.Last());
    }

    [Fact]
    public async Task A_command_can_pass_a_message_and_Task_queries_can_pass_both()
    {
        var gate = new Gate();
        var work = gate.Run(default, Tool("message", "send_to_session"), Tool("command", "exec"),
            Call("get", "task", new() { ["action"] = "get" }), Call("list", "task", new() { ["action"] = "list" }));
        Assert.Equal(["message", "command", "get", "list"], gate.Starts);
        gate.Release.SetResult();
        await work.WaitAsync(Deadline);
    }

    [Fact]
    public async Task Unexpected_failure_drains_started_siblings_before_leaving_the_batch()
    {
        var gate = new Gate();
        var work = gate.Run(default, Tool("fault", "exec"), Tool("sibling", "run_script"), Tool("later", "wait"));
        Assert.Equal(["fault", "sibling"], gate.Starts);
        Assert.False(work.IsCompleted);
        gate.Release.SetResult();
        await Assert.ThrowsAsync<HttpRequestException>(() => work.WaitAsync(Deadline));
        Assert.DoesNotContain("later", gate.Starts);
    }

    [Fact]
    public async Task Stop_keeps_eight_started_calls_and_skips_queued_and_dependent_work()
    {
        using var stop = new CancellationTokenSource();
        var gate = new Gate();
        var work = gate.Run(stop.Token, [.. Enumerable.Range(0, 9).Select(i => Tool(i.ToString(),
            i switch { 6 => "run_script", 7 or 8 => "exec", _ => "read" }, "a")), Tool("last", "wait")]);
        Assert.Equal(8, gate.Starts.Count);
        stop.Cancel();
        gate.Release.SetResult();
        var parts = await work.WaitAsync(Deadline);
        Assert.Equal(8, gate.Starts.Count);
        Assert.All(parts.Take(8), p => Assert.NotNull(p!["functionResponse"]!["response"]!["output"]));
        Assert.All(parts.Skip(8), p => Assert.True(SessionCatalog.Flag(p!["functionResponse"]!["response"]!["canceled"])));
    }
}
