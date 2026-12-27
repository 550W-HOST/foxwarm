using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using static Foxwarm.Tests.ActivityIndexTests;

namespace Foxwarm.Tests;

public sealed partial class ToolApprovalGateTests
{
    [Fact]
    public async Task Mixed_calls_request_all_approvals_before_effects_and_dispatch_each_once()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await MainToolScriptTests.Fixture.Create();
        await Policy(f.Manager, """
            version: 1
            rules:
              - {id: cmd, tool: {source: node, name: exec}, action: ask}
              - {id: file, tool: {source: node, name: read}, action: ask}
            """);
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(), f.Tools);
        var marker = Path.Combine(f.Work, "effects");
        var work = host.ExecuteToolBatchAsync(ToolCallControls.Plan([
            Call("missing", "read", new() { ["filePath"] = "missing" }),
            Call("command", "exec", new() { ["command"] = "printf x >> effects" }),
            Call("script", "run_script", new() { ["code"] = "return call_tool('write', {'filePath':'script','content':'ok'})" }),
        ]), default);
        var pending = await PendingAsync(f.Owner, 2);
        var script = Path.Combine(f.Work, "script");
        async Task Approve(string call) => await f.Manager.DecideToolApprovalAsync(f.Owner,
            SessionWait.Text(pending.Single(p => SessionWait.Text(p["toolCallId"]) == call)["id"])!, true, null, Administrator);
        await Approve("command");
        Assert.False(File.Exists(marker));
        Assert.False(File.Exists(script));
        await Approve("missing");
        var parts = await work.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.NotNull(parts[0]!["functionResponse"]!["response"]!["error"]);
        Assert.Equal("x", await File.ReadAllTextAsync(marker));
        Assert.Equal("ok", await File.ReadAllTextAsync(script));
        Assert.Equal(2, Approvals(f.Owner).Length);
        Assert.All(parts, part => Assert.NotNull(part!["functionResponse"]!["executionTiming"]));
    }
}

public sealed partial class ProviderFileConsumerTests
{
    [Fact]
    public async Task A_pending_read_keeps_the_Node_before_a_later_script_selection()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Directory.CreateDirectory(f.Work);
        await File.WriteAllTextAsync(Path.Combine(f.Work, "same"), "original");
        await f.Seed("same", "other"u8.ToArray());
        f.Owner.Entry.ToolProgress = (call, start) =>
        {
            if (!start && SessionWait.Text(call["id"]) == "select")
                File.WriteAllText(Path.Combine(f.Work, "release"), "");
        };
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(), f.Tools);
        var parts = await host.ExecuteToolBatchAsync(ToolCallControls.Plan([
            Call("command", "exec", new() { ["command"] = "for i in $(seq 1 500); do test -f release && break; sleep .02; done" }),
            Call("before", "read", new() { ["filePath"] = "same" }),
            Call("select", "run_script", new() { ["code"] = $"return call_tool('builtin:node', {{'action':'select','nodeId':'{f.Node}'}})" }),
            Call("after", "read", new() { ["filePath"] = "same" }),
        ]), default).WaitAsync(TimeSpan.FromSeconds(30));
        Assert.All(parts, p => Assert.Null(p!["functionResponse"]!["response"]!["error"]));
        Assert.StartsWith("original", SessionWait.Text(parts[1]!["functionResponse"]!["response"]!["output"]));
        Assert.StartsWith("other", SessionWait.Text(parts[3]!["functionResponse"]!["response"]!["output"]));
    }

    [Fact]
    public async Task Parallel_script_selects_privately_and_the_old_Node_command_cannot_move_its_cwd()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Directory.CreateDirectory(f.FilePath("after"));
        Directory.CreateDirectory(Path.Combine(f.Work, "local"));
        var code = $$"""
            call_tool('builtin:node', {'action':'select','nodeId':'{{f.Node}}'})
            call_tool('exec', {'command':'cd after'})
            return call_tool('builtin:node', {'action':'status'})
            """;
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(), f.Tools);
        var parts = await host.ExecuteToolBatchAsync(ToolCallControls.Plan([
            Call("select", "run_script", new() { ["code"] = code }),
            Call("command", "exec", new() { ["command"] = "cd local && touch marker" }),
            Call("read", "read", new() { ["filePath"] = "marker" }),
        ]), default).WaitAsync(TimeSpan.FromSeconds(30));
        var script = parts[0]!["functionResponse"]!;
        Assert.Null(script["response"]!["error"]);
        Assert.Equal(f.Node, SessionWait.Text(script["response"]!["result"]!["currentNode"]));
        Assert.Equal("opaque://root/after", SessionWait.Text(script["response"]!["result"]!["cwd"]));
        Assert.Equal("master", SessionWait.Text(script["__meta"]!["placementBefore"]!["node"]));
        Assert.True(File.Exists(Path.Combine(f.Work, "local", "marker")));
        Assert.Equal((f.Node, "opaque://root/after"), f.Manager.ExecutionPlacement(f.Owner));
        Assert.NotNull(parts[2]!["functionResponse"]!["response"]!["error"]);
        Assert.All(parts, p => Assert.Equal(f.Node, SessionWait.Text(p!["functionResponse"]!["__meta"]!["placementAfter"]!["node"])));
    }
}

public sealed class ToolBatchExecutionTests
{
    [Fact]
    public async Task Copy_uses_the_newly_built_file()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await MainToolScriptTests.Fixture.Create();
        await File.WriteAllTextAsync(Path.Combine(f.Work, "artifact"), "old");
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(),
            f.Owner.Registry.HostFor(f.Owner.Id).RuntimeTools);
        var parts = await host.ExecuteToolBatchAsync(ToolCallControls.Plan([
            Call("build", "exec", new() { ["command"] = "printf new > artifact" }),
            Call("copy", "ctl", new() { ["command"] = "node copy master artifact master copied" }),
        ]), default);
        Assert.All(parts, p => Assert.Null(p!["functionResponse"]!["response"]!["error"]));
        Assert.Equal("new", await File.ReadAllTextAsync(Path.Combine(f.Work, "copied")));
    }

    [Fact]
    public async Task First_command_records_the_default_directory_but_does_not_revert_a_script_change()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await MainToolScriptTests.Fixture.Create();
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(), f.Tools);
        var command = Call("unchanged", "exec", new() { ["command"] = "true" });
        await host.ExecuteToolBatchAsync(ToolCallControls.Plan([command]), default);
        Assert.Equal(f.Work, f.Manager.ExecutionPlacement(f.Owner).Cwd);
        await host.ExecuteToolBatchAsync(ToolCallControls.Plan([
            Call("script", "run_script", new() { ["code"] = "return call_tool('exec', {'command':'mkdir sub && cd sub'})" }),
            command,
        ]), default);
        Assert.Equal(Path.Combine(f.Work, "sub"), f.Manager.ExecutionPlacement(f.Owner).Cwd);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Only_an_actual_directory_change_overrides_a_sibling(bool explicitCwd)
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await MainToolScriptTests.Fixture.Create();
        var first = Directory.CreateDirectory(Path.Combine(f.Work, "first")).FullName;
        var second = Directory.CreateDirectory(Path.Combine(f.Work, "second")).FullName;
        var args = new JsonObject { ["command"] = "true" };
        if (explicitCwd)
            args["cwd"] = second;
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(), f.Tools);
        var parts = await host.ExecuteToolBatchAsync(ToolCallControls.Plan([
            Call("first", "exec", new() { ["command"] = "cd first" }), Call("second", "exec", args),
        ]), default);
        Assert.All(parts, p => Assert.Null(p!["functionResponse"]!["response"]!["error"]));
        Assert.Equal(explicitCwd ? second : first, f.Manager.ExecutionPlacement(f.Owner).Cwd);
    }

    [Theory]
    [InlineData(2)]
    [InlineData(3)]
    public async Task Limited_outer_scripts_leave_capacity_for_a_nested_run(int limit)
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await MainToolScriptTests.Fixture.Create(limits: new() { ToolScriptRuns = limit });
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(), f.Tools);
        var active = 0;
        var overlap = false;
        f.Owner.Entry.ToolProgress = (call, start) =>
        {
            if (Interlocked.Add(ref active, start ? 1 : -1) > 1)
                overlap = true;
        };
        var parts = await host.ExecuteToolBatchAsync(ToolCallControls.Plan([
            Call("first", "run_script", new() { ["code"] = "return call_tool('run_script', {'code':'return 7'})['result']" }),
            Call("second", "run_script", new() { ["code"] = "return call_tool('run_script', {'code':'return 2'})['result']" }),
        ]), default);
        Assert.False(overlap);
        Assert.Equal(7, SessionWait.Number(parts[0]!["functionResponse"]!["response"]!["result"]));
        Assert.Equal(2, SessionWait.Number(parts[1]!["functionResponse"]!["response"]!["result"]));
    }

    [Fact]
    public async Task Fast_script_uses_its_own_directory_before_publishing_to_the_fast_thread_only()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await MainToolScriptTests.Fixture.Create();
        var sub = Directory.CreateDirectory(Path.Combine(f.Work, "sub")).FullName;
        var version = f.Owner.Entry.WithState(state => state.HumanInputVersion);
        var run = new FastThreadRun(f.Owner.Entry, null!, null, null, 1, version, ("master", f.Work));
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(), f.Tools.ForFastThread(run));
        var parts = await host.ExecuteToolBatchAsync(ToolCallControls.Plan([
            Call("script", "run_script", new() { ["code"] = "call_tool('exec', {'command':'cd sub'})\nreturn call_tool('exec', {'command':'pwd'})['output']" }),
            Call("sibling", "exec", new() { ["command"] = "pwd" }),
        ]), default);
        Assert.StartsWith(sub + "\n", SessionWait.Text(parts[0]!["functionResponse"]!["response"]!["result"]));
        Assert.StartsWith(f.Work + "\n", SessionWait.Text(parts[1]!["functionResponse"]!["response"]!["output"]));
        Assert.Equal(sub, run.Placement.Cwd);
        Assert.Null(f.Manager.ExecutionPlacement(f.Owner).Cwd);
    }

    [Fact]
    public async Task Ordered_edits_feed_a_command_and_its_output_and_directory_feed_the_next_read()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await MainToolScriptTests.Fixture.Create();
        await File.WriteAllTextAsync(Path.Combine(f.Work, "input"), "one");
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(), f.Tools);
        JsonObject Edit(string id, string oldText, string newText) => Call(id, "edit", new()
        {
            ["filePath"] = "input", ["oldText"] = oldText, ["newText"] = newText,
        });
        var parts = await host.ExecuteToolBatchAsync(ToolCallControls.Plan([
            Edit("first", "one", "two"), Edit("second", "two", "three"),
            Call("command", "exec", new() { ["command"] = "mkdir out && cd out && cat ../input > result" }),
            Call("script", "run_script", new() { ["code"] = "return 1" }),
            Call("read", "read", new() { ["filePath"] = "result" }),
        ]), default).WaitAsync(TimeSpan.FromSeconds(30));
        Assert.All(parts, p => Assert.Null(p!["functionResponse"]!["response"]!["error"]));
        Assert.Contains("three", parts[4]!["functionResponse"]!["response"]!.ToJsonString());
        Assert.Equal(Path.Combine(f.Work, "out"), f.Manager.ExecutionPlacement(f.Owner).Cwd);
    }

    [Fact]
    public async Task A_failed_read_with_wait_produces_one_ordered_tool_message_and_another_model_request()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var chat = new ScriptedChat([
            Call("bad", "read", new() { ["filePath"] = "missing" }),
            Call("wait", "wait", new() { ["waitForInput"] = true }),
        ]);
        var owner = f.Owner;
        var host = new LocalSessionTurnHost(owner.Entry, owner.Registry.Store, chat, owner.Registry.HostFor(owner.Id).RuntimeTools);
        Assert.True(await host.TryClaimBusyAsync());
        await host.ChatAsync("batch").WaitAsync(TimeSpan.FromSeconds(30));
        await host.ReleaseBusyAsync();
        var history = owner.History();
        var parts = Assert.Single(history, row => SessionWait.Text(row["role"]) == "tool")["parts"]!.AsArray();
        Assert.Equal(2, parts.Count);
        Assert.NotNull(parts[0]!["functionResponse"]!["response"]!["error"]);
        Assert.Null(parts[1]!["functionResponse"]!["response"]!["error"]);
        Assert.Null(owner.WaitSnapshot());
        Assert.Equal("done", SessionWait.Text(history[^1]["parts"]![0]!["text"]));
    }
}
