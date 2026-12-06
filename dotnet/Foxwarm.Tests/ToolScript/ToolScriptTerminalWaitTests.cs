using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class ToolScriptTerminalWaitTests
{
    private const string Wait = "call_tool('wait', {'waitForInput': True})";

    private static SessionToolExecutor Dispatcher(ScriptFixture f)
    {
        var definitions = WorkspaceTools.Definitions();
        foreach (
            var item in ToolScriptToolDefinitions.Definitions().Concat(UnifiedToolDefinitions.All())
        )
            definitions.Add(item?.DeepClone());
        definitions.Add(WaitToolDefinitions.Definition());
        foreach (var item in AgentToolDefinitions.Definitions())
            if (SessionWait.Text(item["name"]) == "task")
                definitions.Add(item.DeepClone());
        var registry = SessionToolExecutor.CreateRegistry(definitions, f.Mcp, _ => f.Work);
        var tools = new SessionToolExecutor(
            new WorkspaceTools(f.Work),
            f.Owner,
            f.Manager,
            registry
        );
        tools.BeginTurn();
        return tools;
    }

    private static async Task<JsonObject> Call(
        SessionToolExecutor tools,
        string name,
        JsonObject args
    ) =>
        (
            await tools.ExecuteAsync(
                new JsonObject
                {
                    ["id"] = "wait-script",
                    ["name"] = name,
                    ["args"] = args,
                },
                default
            )
        )!.AsObject();

    private static JsonObject Batch(JsonObject response, bool error = false) =>
        new()
        {
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject { ["response"] = response.DeepClone() },
                },
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["response"] = error
                            ? new JsonObject { ["error"] = "sibling failed" }
                            : new JsonObject(),
                    },
                }
            ),
        };

    private static async Task<JsonObject> Checkpoint(
        ScriptFixture f,
        SessionToolExecutor tools,
        string tail,
        string? wait = null
    )
    {
        var delayed = false;
        void OnEvent(SessionRuntimeEvent e)
        {
            if (
                !delayed
                && e.Data?["type"]?.ToString() == "toolscript-progress"
                && e.Data["subCalls"] is JsonArray calls
                && calls.LastOrDefault()?["status"]?.ToString() == "completed"
            )
            {
                delayed = true;
                Assert.Null(f.Owner.WaitSnapshot());
                Thread.Sleep(160); // Hold the actual completed wait host boundary past the slice deadline.
            }
        }
        f.Owner.Changed += OnEvent;
        try
        {
            var result = await Call(
                tools,
                "run_script",
                new JsonObject { ["code"] = (wait ?? Wait) + "\n" + tail, ["timeoutSecs"] = .1 }
            );
            Assert.Equal("timeout", SessionWait.Text(result["waitingReason"]));
            Assert.Null(f.Owner.WaitSnapshot());
            return result;
        }
        finally
        {
            f.Owner.Changed -= OnEvent;
        }
    }

    [Theory]
    [InlineData("normal")]
    [InlineData("batch-error")]
    [InlineData("later")]
    [InlineData("old")]
    // A deny rule on wait no longer stops the resumed wait: wait is self-scoped.
    [InlineData("denied-self")]
    [InlineData("invalid-source")]
    public async Task Actual_checkpoint_fresh_runtime_and_canonical_finalization(string mode)
    {
        await using var f = await ScriptFixture.Create();
        var tools = Dispatcher(f);
        var tail =
            mode == "later"
                ? "try:\n    call_tool('read', {'filePath':'missing'})\nexcept RuntimeError:\n    pass\nreturn 'kept'"
                : "print('resumed')\nreturn 'kept'";
        string? target = null;
        if (mode == "invalid-source")
        {
            var other = await f.Manager.CreateNamedAsync("main", "wait-target", null, null);
            other.Registry.TriggerOverride = _ => Task.CompletedTask;
            target = other.Id;
        }
        var paused = await Checkpoint(
            f,
            tools,
            tail,
            target is null
                ? null
                : "call_tool('wait', {'waitAnySessions':["
                    + JsonValue.Create(target)!.ToJsonString()
                    + "]})"
        );
        var saved = (
            await f.Manager.ToolScript.Store.ReadAsync(SessionWait.Text(paused["runId"])!, default)
        )!;
        Assert.NotNull(saved["waiting"]!["timeout"]!["pendingSessionWait"]);
        Assert.Equal(
            "return",
            SessionWait.Text(saved["waiting"]!["timeout"]!["pendingResume"]!["mode"])
        );
        if (mode == "old")
        {
            saved["waiting"]!["timeout"]!.AsObject().Remove("pendingSessionWait");
            saved["lastHostCall"] = new JsonObject
            {
                ["pendingSessionWait"] = new JsonObject { ["waitForInput"] = true },
            };
            await f.Manager.ToolScript.Store.WriteAsync(saved, default);
        }
        if (mode == "invalid-source")
        {
            var deleted = await f.Manager.DeleteAsync(target!);
            Assert.Null(deleted["error"]);
        }
        if (mode == "denied-self")
        {
            await File.WriteAllTextAsync(
                Path.Combine(f.Data, "state", "tool-authorization.yaml"),
                "version: 1\nrules:\n- id: deny-wait\n  action: deny\n  match: { tool: { source: builtin, name: wait } }\n"
            );
        }
        // Reopen the actual Session manager and Monty runtime from their owned persisted data.
        var id = f.Owner.Id;
        await f.Manager.ShutdownAsync();
        await f.Manager.DisposeAsync();
        var options = new Foxwarm.Models.ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        f.Manager = new(f.Data, f.Work, options, Foxwarm.Models.HostModels.ForTest(options));
        await f.Manager.LoadMainHostAsync();
        f.Owner = (await f.Manager.GetExistingAsync(id))!;
        f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        tools = Dispatcher(f);
        var done = await Call(
            tools,
            "continue_script",
            new JsonObject
            {
                ["runId"] = paused["runId"]!.DeepClone(),
                ["continuationId"] = paused["continuationId"]!.DeepClone(),
                ["timeoutSecs"] = 30,
            }
        );
        if (mode is "invalid-source")
            Assert.NotNull(done["error"]);
        else
            Assert.True(SessionWait.Text(done["result"]) == "kept", done.ToJsonString());
        Assert.Equal(
            mode is "normal" or "batch-error" or "denied-self",
            f.Owner.WaitSnapshot() is not null
        );
        Assert.Equal(
            mode is "normal" or "denied-self" ? TurnBatchEnding.Suspended : TurnBatchEnding.Continue,
            await tools.CompleteBatchAsync(Batch(done, mode == "batch-error"), false)
        );
        if (mode == "batch-error")
            Assert.Null(f.Owner.WaitSnapshot());
    }
}
