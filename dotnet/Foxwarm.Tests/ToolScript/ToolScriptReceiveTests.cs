using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class ToolScriptReceiveTests
{
    private static async Task<JsonObject> Run(ScriptFixture f, string code, bool background = true)
    {
        var definitions = WorkspaceTools.Definitions();
        foreach (var item in ToolScriptToolDefinitions.Definitions().Concat(UnifiedToolDefinitions.All()).Concat(AgentToolDefinitions.Definitions()))
            definitions.Add(item.DeepClone());
        foreach (var item in LocalExecManager.Definitions())
            definitions.Add(item.DeepClone());
        var registry = SessionToolExecutor.CreateRegistry(definitions, f.Mcp, _ => f.Work);
        f.Tools = new(new WorkspaceTools(f.Work), f.Owner, f.Manager, registry);
        f.Tools.BeginTurn();
        return await f.Call("run_script", new JsonObject
        {
            ["code"] = code,
            ["mode"] = background ? "background" : "foreground",
        });
    }

    private const string Dispatch = "listen()\nchild = call_tool('create_child_session', {'suffix':'worker'})['sessionId']\n";

    private static async Task Until(Func<bool> condition)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        while (!condition())
            await Task.Delay(20, timeout.Token);
    }

    private static async Task<JsonObject> Finish(ScriptFixture f, JsonObject receipt)
    {
        var id = SessionWait.Text(receipt["runId"])!;
        await Until(() => f.Owner.Entry.WithState(s => s.Meta[SessionSaveLane.Listeners]?[id] is null));
        return await f.Manager.ToolScript.ReadOwnedRunAsync(id, f.Owner.Id, default);
    }

    private static async Task Reopen(ScriptFixture f)
    {
        var id = f.Owner.Id;
        await f.Manager.ShutdownAsync();
        await f.Manager.DisposeAsync();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        f.Manager = new(f.Data, f.Work, options, HostModels.ForTest(options));
        await f.Manager.LoadMainHostAsync();
        f.Owner = (await f.Manager.GetExistingAsync(id))!;
        f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
    }

    [Fact]
    public async Task Nested_dispatch_survives_restart_and_only_the_summary_triggers_the_parent()
    {
        if (!MontyWorker.IsSupported) return;
        await using var f = await ScriptFixture.Create();
        var receipt = await Run(f, """
            listen()
            call_tool('run_script', {'code': "return call_tool('create_child_session', {'suffix':'worker'})"})
            reports = []
            for i in range(10):
                reports.append(receive(timeoutSecs=60)['text'])
            return sum([len(r) for r in reports])
            """);
        Assert.True(SessionWait.Text(receipt["status"]) == "running", receipt.ToJsonString());
        var id = SessionWait.Text(receipt["runId"])!;
        await f.Manager.DeclareWaitAsync(f.Owner, new JsonObject { ["waitExecIds"] = new JsonArray(id) });
        await Reopen(f);
        Assert.NotNull(f.Owner.WaitSnapshot());
        var child = (await f.Manager.GetExistingAsync(f.Owner.Id + "_worker"))!;
        for (var i = 0; i < 10; i++)
        {
            Assert.NotNull(f.Owner.WaitSnapshot());
            await f.Manager.SendAsync(child, f.Owner.Id, new string('稿', 19999) + i);
        }
        var result = await Finish(f, receipt);
        Assert.True(SessionWait.Text(result["status"]) == "completed", result["error"]?.ToString());
        Assert.Equal(200000, MainToolScript.Number(result["result"], 0));
        Assert.Equal(10, result["received"]!.AsArray().Count);
        Assert.Null(f.Owner.WaitSnapshot());
        var summary = Assert.Single(f.Owner.Entry.Snapshot().Queue);
        Assert.Contains("background-script-finished", summary.Parts![0].ToJsonString());
        Assert.DoesNotContain("稿", summary.Parts[0].ToJsonString());
    }

    [Fact]
    public async Task A_failed_consumer_releases_the_message_and_future_replies()
    {
        if (!MontyWorker.IsSupported) return;
        await using var f = await ScriptFixture.Create();
        var receipt = await Run(f, Dispatch + "receive()\nraise Exception('bad report')");
        var child = (await f.Manager.GetExistingAsync(f.Owner.Id + "_worker"))!;
        await f.Manager.SendAsync(child, f.Owner.Id, "first");
        var result = await Finish(f, receipt);
        Assert.Equal("failed", SessionWait.Text(result["status"]));
        await f.Manager.SendAsync(child, f.Owner.Id, "second");
        var replies = f.Owner.Entry.Snapshot().Queue.Where(q => q.SourceSessionId == child.Id).ToArray();
        Assert.Equal(2, replies.Length);
        Assert.All(replies, q => Assert.True(q.Trigger && SessionTurnRunner.Deliverable(q)));
    }

    [Fact]
    public async Task Cancellation_releases_reserved_items_but_not_to_another_listener()
    {
        if (!MontyWorker.IsSupported) return;
        await using var f = await ScriptFixture.Create();
        var paused = await Run(f, Dispatch + "ask_agent('ready?')\nreturn receive()");
        Assert.Equal("agent", SessionWait.Text(paused["waitingReason"]));
        var child = (await f.Manager.GetExistingAsync(f.Owner.Id + "_worker"))!;
        var other = await f.Manager.CreateNamedAsync("main", "other", null, null);
        await f.Manager.SendAsync(child, f.Owner.Id, "pending", delivery: QueueDelivery.NoWake);
        await f.Manager.SendAsync(other, f.Owner.Id, "other");
        var queue = f.Owner.Entry.Snapshot().Queue;
        Assert.False(SessionTurnRunner.Deliverable(queue[0]));
        Assert.True(SessionTurnRunner.Deliverable(queue[1]));
        await f.Call("cancel_toolscript_run", new JsonObject { ["runId"] = paused["runId"]!.DeepClone() });
        await Finish(f, paused);
        var released = f.Owner.Entry.Snapshot().Queue[0];
        Assert.True(SessionTurnRunner.Deliverable(released));
        Assert.False(released.Trigger);
    }

    [Fact]
    public async Task Timeout_returns_none_and_deletion_is_reported_without_a_timeout()
    {
        if (!MontyWorker.IsSupported) return;
        await using var f = await ScriptFixture.Create();
        var receipt = await Run(f, Dispatch + "assert receive(timeoutSecs=0) is None\nreturn receive()['event']");
        var child = (await f.Manager.GetExistingAsync(f.Owner.Id + "_worker"))!;
        await Until(() => f.Manager.NextScriptDue() > DateTimeOffset.UtcNow.AddMinutes(1));
        await f.Manager.DeleteAsync(child.Id);
        var result = await Finish(f, receipt);
        Assert.True(SessionWait.Text(result["result"]) == "deleted", result.ToJsonString());
    }

    [Theory]
    [InlineData("denied")]
    [InlineData("incompatible")]
    [InlineData("interrupted")]
    public async Task An_unavailable_continuation_returns_pending_input_to_the_owner(string reason)
    {
        if (!MontyWorker.IsSupported) return;
        await using var f = await ScriptFixture.Create();
        var receipt = await Run(f, Dispatch + "report = receive()['text']\n"
            + "return call_tool('write', {'filePath':'saved.txt','content':report})");
        var id = SessionWait.Text(receipt["runId"])!;
        await Until(() => f.Manager.NextScriptDue() > DateTimeOffset.UtcNow.AddMinutes(1));
        if (reason == "denied")
        {
            // A resumed VM must authorize each new effect against the current policy.
            await f.Manager.Authorization.InstallAsync(System.Text.Encoding.UTF8.GetBytes(
                "version: 1\nrules:\n- {id: deny-write, action: deny, tool: {source: node, name: write}}\n"), default);
        }
        else
        {
            using var lane = await f.Manager.ToolScript.Store.AcquireAsync(id, default);
            var saved = (await f.Manager.ToolScript.Store.ReadAsync(id, default))!;
            if (reason == "incompatible") saved["vmRuntime"]!["version"] = "old";
            else saved["status"] = "running";
            await f.Manager.ToolScript.Store.WriteAsync(saved, default);
        }
        var child = (await f.Manager.GetExistingAsync(f.Owner.Id + "_worker"))!;
        await f.Manager.SendAsync(child, f.Owner.Id, "report");
        var result = await Finish(f, receipt);
        Assert.True(SessionWait.Text(result["status"]) == "failed", result.ToJsonString());
        if (reason == "denied")
            Assert.Contains("deny-write", SessionWait.Text(result["error"]));
        var reply = Assert.Single(f.Owner.Entry.Snapshot().Queue.Where(q => q.SourceSessionId == child.Id));
        Assert.True(reply.Trigger && SessionTurnRunner.Deliverable(reply));
    }

    [Fact]
    public async Task Shutdown_checkpoints_a_finishing_host_call_and_does_not_repeat_it()
    {
        if (!OperatingSystem.IsLinux() || !MontyWorker.IsSupported) return;
        await using var f = await ScriptFixture.Create();
        var dir = f.Manager.IdentityWorkspace(f.Owner)!.ToolDirectory;
        var started = Path.Combine(dir, "started");
        var release = Path.Combine(dir, "release");
        var command = $"echo x >> '{started}'; for n in $(seq 1 300); do test -f '{release}' && break; sleep 0.04; done; echo ready";
        var run = Run(f, Dispatch + "result = call_tool('exec', {'command': "
            + System.Text.Json.JsonSerializer.Serialize(command) + ", 'timeout': 30})\n"
            + "return [result['content'], receive()['text']]");
        await Until(() => File.Exists(started));
        f.Manager.BeginShutdown();
        await File.WriteAllTextAsync(release, "go");
        var receipt = await run;
        Assert.True(SessionWait.Text(receipt["status"]) == "running", receipt.ToJsonString());
        await f.Manager.ShutdownAsync();
        var id = SessionWait.Text(receipt["runId"])!;
        var record = await f.Manager.ToolScript.Store.ReadAsync(id, default);
        Assert.Equal("restart", SessionWait.Text(record?["waiting"]?["reason"]));
        await Reopen(f);
        var child = (await f.Manager.GetExistingAsync(f.Owner.Id + "_worker"))!;
        await f.Manager.SendAsync(child, f.Owner.Id, "after restart");
        var result = await Finish(f, receipt);
        Assert.True(SessionWait.Text(result["result"]?[0]) == "ready\n", result.ToJsonString());
        Assert.Equal("after restart", SessionWait.Text(result["result"]?[1]));
        Assert.Single(await File.ReadAllLinesAsync(started));
    }

    [Fact]
    public async Task Task_completion_preserves_its_source_status_and_body()
    {
        if (!MontyWorker.IsSupported) return;
        await using var f = await ScriptFixture.Create();
        var receipt = await Run(f, Dispatch + "return receive()['event']");
        var child = (await f.Manager.GetExistingAsync(f.Owner.Id + "_worker"))!;
        var task = await f.Manager.Tasks.ExecuteAsync(new JsonObject
        {
            ["action"] = "create", ["title"] = "Check logs", ["ownerSessionId"] = child.Id,
        }, f.Owner.Id);
        var id = SessionWait.Text(task.Payload["task"]?["id"]);
        await f.Manager.Tasks.ExecuteAsync(new JsonObject
        {
            ["action"] = "complete", ["taskId"] = id, ["result"] = "checked logs",
        }, child.Id);
        var result = await Finish(f, receipt);
        var message = Assert.Single(result["received"]!.AsArray());
        Assert.Equal("task", SessionWait.Text(message?["type"]));
        Assert.Equal("completed", SessionWait.Text(message?["event"]));
        Assert.Equal("completed", SessionWait.Text(message?["status"]));
        Assert.Equal(id, SessionWait.Text(message?["taskId"]));
        Assert.Equal(child.Id, SessionWait.Text(message?["sourceSessionId"]));
        Assert.Contains("checked logs", SessionWait.Text(message?["text"]));
    }

    [Theory]
    [InlineData("listen()", false)]
    [InlineData("receive()", true)]
    [InlineData("listen()\nreceive()", true)]
    public async Task Invalid_scopes_do_not_park_a_worker(string code, bool background)
    {
        if (!MontyWorker.IsSupported) return;
        await using var f = await ScriptFixture.Create();
        var result = await Run(f, code, background);
        Assert.True(SessionWait.Text(result["status"]) == "failed", result.ToJsonString());
    }
}
