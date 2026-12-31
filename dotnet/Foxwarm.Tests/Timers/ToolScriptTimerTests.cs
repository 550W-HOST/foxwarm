using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Foxwarm.Tools;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class ToolScriptTimerTests
{
    private static async Task MakePersistedTimerOverdue(IStateDocument timers)
    {
        var document = JsonNode.Parse((await timers.ReadTextAsync())!)!.AsObject();
        document["timers"]![0]!["at"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 1;
        timers.ReplaceText(document.ToJsonString());
    }

    private static SessionToolExecutor Dispatcher(ScriptFixture f, SessionOwner? owner = null)
    {
        var definitions = WorkspaceTools.Definitions();
        foreach (
            var item in ToolScriptToolDefinitions
                .Definitions()
                .Concat(TimerToolDefinitions.Definitions())
                .Concat(AgentToolDefinitions.Definitions())
                .Concat(UnifiedToolDefinitions.All())
                .Concat(LocalExecManager.Definitions())
        )
            definitions.Add(item?.DeepClone());
        definitions.Add(WaitToolDefinitions.Definition());
        return new(
            new WorkspaceTools(f.Work),
            owner ?? f.Owner,
            f.Manager,
            SessionToolExecutor.CreateRegistry(definitions, f.Mcp, _ => f.Work)
        );
    }

    private static async Task<JsonObject> Call(
        SessionToolExecutor tools,
        string name,
        JsonObject args
    ) =>
        (
            await tools.ExecuteAsync(new JsonObject { ["name"] = name, ["args"] = args }, default)
        )!.AsObject();

    private static Task<JsonObject> Register(
        ScriptFixture f,
        JsonObject script,
        double seconds = .03
    ) =>
        f.Manager.ExecuteTimerToolAsync(
            f.Owner,
            "create_timer",
            new JsonObject
            {
                ["action"] = "toolscript",
                ["script"] = script,
                ["afterSeconds"] = seconds,
            },
            default
        );

    private static async Task Until(Func<bool> ready)
    {
        var deadline = DateTime.UtcNow.AddSeconds(8);
        while (!ready() && DateTime.UtcNow < deadline)
            await Task.Delay(10);
        Assert.True(ready());
    }

    private static async Task Finished(ScriptFixture f, JsonObject receipt)
    {
        Assert.Null(receipt["error"]);
        var id = SessionWait.Text(receipt["timer"]!["id"])!;
        await Until(() =>
            !f.Manager.Timers.List(f.Owner.Id).Any(row => SessionWait.Text(row?["id"]) == id)
        );
    }

    private static JsonObject Send(string id) =>
        new() { ["sessionId"] = id, ["message"] = "monitor alert" };

    [Fact]
    public async Task A_timer_script_message_names_its_timer_for_display_only()
    {
        await using var f = await ScriptFixture.Create();
        var receipt = await Register(
            f,
            new JsonObject
            {
                ["code"] = "return call_tool('send_to_session', args)",
                ["args"] = Send(f.Owner.Id),
            }
        );
        await Finished(f, receipt);
        await Until(() => f.Owner.Entry.Snapshot().Queue.Count > 0);
        var sent = Assert.Single(f.Owner.Entry.Snapshot().Queue);
        var id = SessionWait.Text(receipt["timer"]!["id"])!;
        Assert.Equal("timer", SessionWait.Text(sent.OpenFields!["automation"]!["kind"]));
        Assert.Equal(id, SessionWait.Text(sent.OpenFields["automation"]!["id"]));
        Assert.True(sent.OpenFields["automation"]!["once"]!.GetValue<bool>());
        Assert.DoesNotContain(id, SessionWait.Text(sent.Parts[0]["system"]));
    }

    [Theory]
    [InlineData("run_script", "builtin")]
    [InlineData("read", "node")]
    [InlineData("write", "node")]
    public async Task Scheduled_execution_reauthorizes_starter_source_read_and_nested_effects(
        string name,
        string source
    )
    {
        await using var f = await ScriptFixture.Create();
        var path = Path.Combine(f.Work, "source.py");
        var output = Path.Combine(f.Work, "forbidden.txt");
        var receipt = await Register(f, new JsonObject { ["filePath"] = path }, 600);
        await File.WriteAllTextAsync(
            path,
            "call_tool('write', {'filePath':"
                + JsonValue.Create(output)!.ToJsonString()
                + ", 'content':'forbidden'})"
        );
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(
                $"version: 1\nrules:\n- id: deny-current\n  action: deny\n  match: {{ tool: {{ source: {source}, name: {name} }} }}\n"
            ),
            default
        );
        var updated = await f.Manager.ExecuteTimerToolAsync(
            f.Owner,
            "update_timer",
            new JsonObject { ["timerId"] = receipt["timer"]!["id"]!.DeepClone(), ["afterSeconds"] = .05 },
            default
        );
        Assert.Null(updated["error"]);
        await Finished(f, receipt);
        Assert.False(File.Exists(output));
        Assert.Empty(f.Owner.History());
        Assert.Empty(f.Owner.Entry.Snapshot().Queue);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Shutdown_settles_timer_and_webhook_host_effects_within_one_foreground_grace(
        bool interrupt
    )
    {
        await using var f = await ScriptFixture.Create();
        var deadline = TimeSpan.FromSeconds(8);
        var foreground = Task.CompletedTask;
        if (interrupt)
        {
            var chat = new ControlledChat();
            chat.QueueChatResult(new ChatResult(JsonNode.Parse("""
                {"role":"model","parts":[{"functionCall":{"id":"held","name":"held","args":{}}}]}
                """)!.AsObject()));
            var tools = new BarrierToolExecutor();
            var registry = new SessionRegistry(f.Owner.AuthorityStore, chat, tools);
            registry.BindIdentity(f.Owner.Id, f.Owner.Entry);
            f.Owner.Registry = registry;
            registry.TriggerOverride = _ => Task.CompletedTask;
            await registry.Ingress.EnqueueAsync(f.Owner.Id, QueueItem.UserText("seed"));
            foreground = registry.Runner.ProcessQueueAsync(f.Owner.Id);
            await tools.Started.WaitAsync(deadline);
        }

        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var timerCommitted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var webhookCommitted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        // create_session has committed the new authority, but its owner is not published yet.
        f.Manager.BeforeCreationPublication = async id =>
        {
            (id == "webhook-effect" ? webhookCommitted : timerCommitted).TrySetResult();
            await release.Task.WaitAsync(deadline + deadline);
        };
        string CreateEffect(string id) =>
            $"call_tool('create_session', {{'agentName':'main', 'sessionName':'{id}'}})\n"
            + (interrupt ? "import time\ntime.sleep(30)\n" : "") + "return 'done'";
        var activity = f.Manager.Webhooks;
        var webhookCancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var nested = JsonValue.Create(CreateEffect("webhook-effect"))!.ToJsonString();
        var handler = new JsonObject { ["code"] = $"return call_tool('run_script', {{'code':{nested}}})" };
        Assert.Equal(WebhookHandlerAdmission.Queued, activity.EnqueueHandler(
            "hook", null, null, "first", f.Owner.Id,
            async token =>
            {
                using var registration = token.Register(() => webhookCancelled.TrySetResult());
                return await f.Manager.RunWebhookScriptAsync(f.Owner.Id, handler, "hook", token);
            }
        ));
        await webhookCommitted.Task.WaitAsync(deadline);
        var pendingStarted = false;
        Assert.Equal(WebhookHandlerAdmission.Queued, activity.EnqueueHandler(
            "hook", null, null, "pending", f.Owner.Id, _ =>
            {
                pendingStarted = true;
                return Task.FromResult<JsonObject?>(null);
            }
        ));
        var receipt = await f.Manager.ExecuteTimerToolAsync(f.Owner, "create_timer", new JsonObject
        {
            ["cron"] = "* * * * * *",
            ["action"] = "toolscript",
            ["script"] = new JsonObject { ["code"] = CreateEffect("timer-effect"), ["timeoutSecs"] = 60 },
        }, default);
        Assert.Null(receipt["error"]);
        await timerCommitted.Task.WaitAsync(deadline);
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var phases = MainPhaseTimeline.StartNow();
        var shutdown = f.Manager.ShutdownAsync(phases);
        try
        {
            await foreground.WaitAsync(deadline);
            if (interrupt)
                await webhookCancelled.Task.WaitAsync(deadline);
            Assert.False(shutdown.IsCompleted);
        }
        finally
        {
            release.TrySetResult();
        }
        await shutdown.WaitAsync(deadline);
        Console.WriteLine($"Delivery shutdown (interrupted={interrupt}): {phases.Format()}");
        Assert.True(clock.Elapsed < (interrupt ? deadline : SessionTurnRunner.ShutdownGrace));
        if (interrupt)
            Assert.True(clock.Elapsed >= SessionTurnRunner.ShutdownGrace - TimeSpan.FromMilliseconds(100));
        var document = f.Manager.Storage.Documents.Open(StateDocumentName.Timers);
        var rows = JsonNode.Parse((await document.ReadTextAsync())!)!["timers"]!.AsArray();
        Assert.NotNull(f.Manager.Find("webhook-effect"));
        Assert.NotNull(f.Manager.Find("timer-effect"));
        var deliveries = activity.Status("hook")["deliveries"]!.AsArray();
        Assert.Equal("failed", SessionWait.Text(deliveries[0]!["outcome"]));
        Assert.False(pendingStarted);
        var delivery = deliveries[1]!;
        Assert.Equal(interrupt ? "interrupted" : "completed", SessionWait.Text(delivery["outcome"]));
        Assert.Equal(202, delivery["status"]!.GetValue<int>());
        var webhookRun = await f.Manager.ToolScript.Store.ReadAsync(delivery["runId"]!.GetValue<string>(), default);
        Assert.Equal(interrupt ? "cancelled" : "completed", SessionWait.Text(webhookRun!["status"]));
        var timer = rows.Single(row => SessionWait.Text(row?["action"]) == "toolscript")!;
        var last = timer["recentRuns"]![0]!;
        Assert.Equal(interrupt ? "interrupted" : "completed", SessionWait.Text(last["outcome"]));
        Assert.Equal(last["at"]!.GetValue<long>(), timer["lastTriggeredAt"]!.GetValue<long>());
        var run = await f.Manager.ToolScript.Store.ReadAsync(last["runId"]!.GetValue<string>(), default);
        Assert.Equal(interrupt ? "cancelled" : "completed", SessionWait.Text(run!["status"]));
    }

    [Fact]
    public async Task Restart_fires_persisted_once_and_continuation_uses_saved_VM_not_source_or_replayed_effects()
    {
        await using var f = await ScriptFixture.Create();
        var file = Path.Combine(f.Work, "restart.py");
        var effect = Path.Combine(f.Work, "before-pause.txt");
        await File.WriteAllTextAsync(
            file,
            "call_tool('write', {'filePath':"
                + JsonValue.Create(effect)!.ToJsonString()
                + ", 'content':'once'})\nask_agent('Need input')\nreturn call_tool('send_to_session', args)"
        );
        var receipt = await Register(
            f,
            new JsonObject { ["filePath"] = file, ["args"] = Send(f.Owner.Id) },
            600
        );
        var timerId = SessionWait.Text(receipt["timer"]!["id"])!;
        var ownerId = f.Owner.Id;
        await f.Manager.ShutdownAsync();
        await f.Manager.DisposeAsync();
        // Make the real persisted record overdue while the process is stopped.
        await MakePersistedTimerOverdue(f.Manager.Storage.Documents.Open(StateDocumentName.Timers));
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        f.Manager = new(f.Data, f.Work, options, HostModels.ForTest(options));
        // Keep explicit self-send durable without invoking a provider in this owned fixture.
        await f.Manager.LoadAsync();
        f.Owner = await f.Manager.RequiredAsync(ownerId);
        f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        f.Manager.Timers.Start();
        await Until(() =>
            !f.Manager.Timers.List(ownerId).Any(row => SessionWait.Text(row?["id"]) == timerId)
        );
        Assert.Equal("once", await File.ReadAllTextAsync(effect));
        Assert.Empty(f.Owner.Entry.Snapshot().Queue);
        var tools = Dispatcher(f);
        var runs = await Call(tools, "list_toolscript_runs", new());
        var listed = Assert.Single(runs["runs"]!.AsArray())!.AsObject();
        Assert.Equal("waiting", SessionWait.Text(listed["status"]));
        var paused = await Call(
            tools,
            "get_toolscript_run",
            new() { ["runId"] = listed["runId"]!.DeepClone() }
        );
        await File.WriteAllTextAsync(file, "raise ValueError('must not reread')");
        await File.WriteAllTextAsync(effect, "not replayed");
        var done = await Call(tools, "continue_script", new JsonObject
        {
            ["runId"] = paused["runId"]!.DeepClone(),
            ["continuationId"] = paused["continuationId"]!.DeepClone(),
            ["input"] = "yes",
        });
        Assert.Equal("completed", SessionWait.Text(done["status"]));
        Assert.Equal("not replayed", await File.ReadAllTextAsync(effect));
        var wrapper = Assert.Single(f.Owner.Entry.Snapshot().Queue).Parts![0]![
            "system"
        ]!.GetValue<string>();
        Assert.Contains("runId=\"" + SessionWait.Text(paused["runId"]) + "\"", wrapper);
        Assert.Empty(f.Owner.History());
    }
}
