using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

public sealed class ToolScriptLifecycleTests
{
    private static ToolScriptContext Context(
        ScriptFixture f,
        Func<JsonObject, ToolScriptDataBudget, CancellationToken, Task<JsonNode?>>? call = null
    ) =>
        new(
            f.Owner,
            f.Owner.Id,
            call ?? ((_, _, _) => throw new InvalidOperationException("No repeated effects.")),
            (_, _, _, _) => throw new InvalidOperationException("No model request."),
            (_, _, _) => throw new InvalidOperationException("No source reread.")
        );

    // The fixtures are real Monty 0.0.19 snapshots written by the earlier Source runtime. A Monty
    // upgrade accepts no earlier snapshot: continuation fails with the restart-the-run error and the
    // record and its snapshot stay as they were.
    [Trait("Backend", "neutral")]
    [Theory]
    [InlineData("native", "agent")]
    [InlineData("native", "return")]
    [InlineData("native", "exception")]
    [InlineData("wasm", "agent")]
    [InlineData("wasm", "return")]
    [InlineData("wasm", "exception")]
    public async Task Earlier_Monty_snapshots_fail_continuation_with_the_restart_error_and_stay_unchanged(
        string backend,
        string kind
    )
    {
        await using var f = await ScriptFixture.Create();
        var fixture = JsonNode
            .Parse(
                await File.ReadAllTextAsync(
                    Path.Combine(
                        AppContext.BaseDirectory,
                        "ToolScript",
                        "Fixtures",
                        $"source-{backend}-{kind}.json"
                    )
                )
            )!
            .AsObject();
        Assert.NotEqual(MontyWorker.Version, fixture["vmRuntime"]!["version"]!.GetValue<string>());
        Assert.NotEqual(
            MontyWorker.SnapshotFormat,
            fixture["vmRuntime"]!["snapshotFormat"]!.GetValue<string>()
        );
        var record = new JsonObject
        {
            ["runId"] = fixture["runId"]!.DeepClone(),
            ["ownerSessionId"] = f.Owner.Id,
            ["agentName"] = f.Owner.Agent,
            ["status"] = "waiting",
            ["mode"] = "background",
            ["timeoutSecs"] = 30,
            ["scriptName"] = "inline.py",
            ["scriptPath"] = "<inline>",
            ["filePath"] = "<inline>",
            ["vmRuntime"] = fixture["vmRuntime"]!.DeepClone(),
            ["snapshotBase64"] = fixture["snapshotBase64"]!.DeepClone(),
            ["stdout"] = fixture["stdout"]!.DeepClone(),
            ["executedTools"] = new JsonArray(),
            ["relatedManagedSessions"] = new JsonArray(),
            ["waiting"] = new JsonObject
            {
                ["reason"] = kind == "agent" ? "agent" : "timeout",
                ["continuationId"] = "source-continuation",
            },
        };
        if (kind != "agent")
            record["waiting"]!["timeout"] = new JsonObject
            {
                ["pendingResume"] = new JsonObject
                {
                    ["mode"] = "return",
                    ["value"] = fixture["resumeValue"]?.DeepClone(),
                },
            };
        await f.Manager.ToolScript.Store.WriteAsync(record, default);
        var runId = record["runId"]!.GetValue<string>();
        var original = await StoredRecord(f.Manager.ToolScript.Store, runId);
        var error = await Assert.ThrowsAsync<NotSupportedException>(() =>
            f.Manager.ToolScript.ExecuteAsync(
                "continue_script",
                new JsonObject
                {
                    ["runId"] = record["runId"]!.DeepClone(),
                    ["continuationId"] = "source-continuation",
                    ["input"] = "agent-input",
                },
                Context(f),
                default
            )
        );
        Assert.Contains("incompatible", error.Message);
        Assert.Equal(original, await StoredRecord(f.Manager.ToolScript.Store, runId));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Waiting_save_fault_preserves_truthful_pre_or_postrename_state_without_replaying_effects(
        bool afterRename
    )
    {
        await using var f = await ScriptFixture.Create();
        var calls = 0;
        var writes = 0;
        f.Manager.ToolScript.Store.File().StageForTests = (_, stage) =>
        {
            if (
                stage
                    == (
                        afterRename
                            ? AtomicJsonWriteStage.AfterRenameBeforeDirectorySync
                            : AtomicJsonWriteStage.BeforeRename
                    )
                && ++writes == 2
            )
                throw new IOException("record boundary fault");
            return Task.CompletedTask;
        };
        var run = await f.Manager.ToolScript.ExecuteAsync(
            "run_script",
            new JsonObject
            {
                ["code"] = "call_tool('write', {})\nask_agent('next')\nreturn True\n",
            },
            Context(
                f,
                (_, _, _) =>
                {
                    calls++;
                    return Task.FromResult<JsonNode?>(new JsonObject { ["value"] = 0 });
                }
            ),
            default
        );
        Assert.True(run["recordPersistenceFailed"]!.GetValue<bool>());
        Assert.Equal(1, calls);
        var record = await f.Manager.ToolScript.Store.ReadAsync(
            run["runId"]!.GetValue<string>(),
            default
        );
        Assert.Equal(afterRename ? "waiting" : "running", record!["status"]!.GetValue<string>());
        Assert.Equal(afterRename, record["snapshotBase64"] is not null);
        Assert.Equal(afterRename, record["waiting"] is not null);
        Assert.Equal(afterRename, run["continuationId"] is not null);
        f.Manager.ToolScript.Store.File().StageForTests = null;
        if (afterRename)
        {
            var done = await f.Manager.ToolScript.ExecuteAsync(
                "continue_script",
                new JsonObject
                {
                    ["runId"] = record["runId"]!.DeepClone(),
                    ["continuationId"] = record["waiting"]!["continuationId"]!.DeepClone(),
                },
                Context(f),
                default
            );
            Assert.Equal("completed", done["status"]!.GetValue<string>());
        }
        else
            await Assert.ThrowsAsync<InvalidDataException>(() =>
                f.Manager.ToolScript.ExecuteAsync(
                    "continue_script",
                    new JsonObject
                    {
                        ["runId"] = record["runId"]!.DeepClone(),
                        ["continuationId"] = "uncommitted",
                    },
                    Context(f),
                    default
                )
            );
    }

    private static async Task<string> StoredRecord(IToolScriptRunStore store, string id) =>
        store is ToolScriptRunStore file
            ? await File.ReadAllTextAsync(file.PathFor(id))
            : (await store.ReadAsync(id, default))!.ToJsonString();
}
