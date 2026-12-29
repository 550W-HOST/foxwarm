using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class PreviousCallTests
{
    private sealed class EditChat : IChatService
    {
        private int turn;

        public Task<ChatResult> ChatAsync(string id, IReadOnlyList<JsonObject> history, CancellationToken token)
        {
            JsonObject part;
            if (++turn == 1)
                part = new JsonObject
                {
                    ["functionCall"] = new JsonObject
                    {
                        ["id"] = "failed-edit", ["name"] = "edit",
                        ["args"] = new JsonObject
                        {
                            ["filePath"] = "input", ["oldText"] = "typo", ["newText"] = new string('x', 1500),
                        },
                    },
                };
            else if (turn == 2)
            {
                var hint = history.Last(row => row["role"]?.ToString() == "tool")["parts"]![0]!["functionResponse"]!["response"]!["retry"]!.ToString();
                var reference = hint.Split('\'')[1];
                part = new JsonObject
                {
                    ["functionCall"] = new JsonObject
                    {
                        ["id"] = "fix", ["name"] = "run_script",
                        ["args"] = new JsonObject
                        {
                            ["code"] = $$"""
                                c = previous_call('{{reference}}')
                                c['args']['oldText'] = 'original'
                                assert previous_call('failed-edit')['args']['oldText'] == 'typo'
                                return call_tool(c)
                                """,
                        },
                    },
                };
            }
            else
                part = new JsonObject { ["text"] = "done" };
            return Task.FromResult(new ChatResult(new JsonObject { ["role"] = "model", ["parts"] = new JsonArray(part) }));
        }
    }

    [Fact]
    public async Task Large_edit_failure_can_be_corrected_and_executed_in_the_next_script()
    {
        await using var f = await ScriptFixture.Create();
        var path = Path.Combine(f.Work, "input");
        Directory.CreateDirectory(f.Work);
        await File.WriteAllTextAsync(path, "original");
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new EditChat(), f.Tools);
        Assert.True(await host.TryClaimBusyAsync());
        await host.ChatAsync("edit");
        Assert.Equal(new string('x', 1500), await File.ReadAllTextAsync(path));
    }

    [Fact]
    public void Mcp_error_but_not_nonzero_exit_suggests_retry()
    {
        var calls = new PreviousToolCalls();
        var mcp = new JsonObject { ["isError"] = true };
        var exec = new JsonObject { ["exitCode"] = 1 };
        calls.Remember("mcp", "ctl", new() { ["command"] = new string('x', 1500) }, mcp);
        calls.Remember("exec", "exec", new() { ["command"] = new string('x', 1500) }, exec);
        Assert.NotNull(mcp["retry"]);
        Assert.Null(exec["retry"]);
    }

    [Theory]
    [InlineData("write")]
    [InlineData("edit")]
    [InlineData("exec")]
    [InlineData("send_to_session")]
    public async Task Only_host_execution_restores_previous_private_values(string name)
    {
        await using var f = await ScriptFixture.Create();
        Directory.CreateDirectory(f.Work);
        var path = Path.Combine(f.Work, "effect");
        var target = await f.Manager.CreateNamedAsync("main", "receiver", null, null);
        target.Registry.TriggerOverride = _ => Task.CompletedTask;
        if (name == "send_to_session")
        {
            f.Tools = new(new WorkspaceTools(f.Work), f.Owner, f.Manager, f.Manager.ToolRegistry);
            f.Tools.BeginTurn();
        }
        if (name == "edit")
            await File.WriteAllTextAsync(path, "before");
        const string original = "private-example";
        var mask = "[[PRIVATE_" + new string('a', 16) + "]]";
        JsonObject Call(string text) => new()
        {
            ["name"] = name, ["id"] = "proposal",
            ["args"] = name switch
            {
                "write" => new JsonObject { ["filePath"] = path, ["content"] = text },
                "edit" => new JsonObject { ["filePath"] = path, ["oldText"] = "typo", ["newText"] = text },
                "exec" => new JsonObject { ["summary"] = "Echo", ["command"] = $"printf '%s' '{text}' | tee '{path}'" },
                _ => new JsonObject { ["sessionId"] = target.Id, ["message"] = text },
            },
        };
        var wire = new JsonObject { ["parts"] = new JsonArray(new JsonObject { ["functionCall"] = Call(mask) }) };
        f.Tools.BeginBatch(new(), new ChatResult(null)
        {
            UsedTextRedaction = true, WireAssistant = wire,
            WireArgumentValues = new Dictionary<string, string> { [mask] = original },
        });
        f.Tools.RememberCall(Call(original), ToolFailure.Result("failed"));
        await f.Tools.EndBatchAsync();
        var result = await f.Call("run_script", new JsonObject
        {
            ["code"] = """
                c = previous_call('proposal')
                if c['name'] == 'edit': c['args']['oldText'] = 'before'
                c['args']['__confirm'] = True
                return [c, call_tool(c)]
                """,
        });
        Assert.True(result["status"]?.ToString() == "completed", result.ToJsonString());
        Assert.Contains(mask, result.ToJsonString());
        Assert.DoesNotContain(original, result.ToJsonString());
        if (name == "send_to_session")
        {
            var queued = target.Entry.WithState(state => Assert.Single(state.Queue));
            Assert.Contains(original, System.Text.Json.JsonSerializer.Serialize(queued));
        }
        else
            Assert.Equal(original, await File.ReadAllTextAsync(path));
    }

    [Fact]
    public async Task Unrestorable_secret_marker_cannot_be_executed()
    {
        using var temp = new TempDirectory();
        var config = new ModelConfiguration(HostPaths.ForDataRoot(
            temp.Path, resourceRoot: Environment.GetEnvironmentVariable("FOXWARM_REPO_ROOT"), environment: _ => null
        ));
        const string secret = "registered-test-value";
        config.Secrets.AddSource("fixture", () => [new KnownSecret("sample", secret)]);
        await using var f = await ScriptFixture.Create(models: config.Models);
        Directory.CreateDirectory(f.Work);
        var path = Path.Combine(f.Work, "effect");
        f.Tools.RememberCall(new JsonObject
        {
            ["id"] = "masked", ["name"] = "exec",
            ["args"] = new JsonObject { ["summary"] = "Echo", ["command"] = $"printf '{secret}' > '{path}'" },
        }, null);
        var result = await f.Call("run_script", new JsonObject { ["code"] = "c = previous_call('masked')\nprint(c)\nreturn call_tool(c)" });
        Assert.Contains("secret marker", result["error"]!.ToString());
        Assert.DoesNotContain(secret, result.ToJsonString());
        Assert.False(File.Exists(path));
    }

    [Fact]
    public async Task Paused_script_rejects_an_evicted_placeholder_instead_of_writing_it()
    {
        await using var f = await ScriptFixture.Create();
        Directory.CreateDirectory(f.Work);
        var mask = "[[PRIVATE_" + new string('b', 16) + "]]";
        f.Owner.PreviousCalls.Remember("input", "write", new() { ["filePath"] = "output", ["content"] = mask },
            null, new Dictionary<string, string> { [mask] = "private-example" });
        var paused = await f.Call("run_script", new JsonObject
        {
            ["code"] = "c = previous_call('input')\nask_agent('resume')\nreturn call_tool(c)",
        });
        for (var i = 0; i < 64; i++)
            f.Owner.PreviousCalls.Remember(i.ToString(), "read", new(), null);
        var failed = await f.Call("continue_script", new JsonObject
        {
            ["runId"] = paused["runId"]!.DeepClone(),
            ["continuationId"] = paused["continuationId"]!.DeepClone(),
            ["input"] = "go",
        });
        Assert.Equal("failed", failed["status"]!.ToString());
        Assert.False(File.Exists(Path.Combine(f.Work, "output")));
    }

    [Fact]
    public async Task Lookup_uses_wire_arguments_and_only_the_live_owner_window()
    {
        await using var f = await ScriptFixture.Create();
        JsonObject Call(string text) => new()
        {
            ["id"] = "run", ["name"] = "exec",
            ["args"] = new JsonObject { ["command"] = text, ["secretEnv"] = new JsonObject { ["KEY"] = "key-name" } },
        };
        var wire = new JsonObject { ["parts"] = new JsonArray(new JsonObject { ["functionCall"] = Call("masked") }) };
        f.Tools.BeginBatch(new(), new ChatResult(null) { UsedTextRedaction = true, WireAssistant = wire });
        var failure = ToolFailure.Result("failed");
        f.Tools.RememberCall(Call("restored"), failure);
        Assert.Null(failure["retry"]);
        var result = await f.Call("run_script", new JsonObject { ["code"] = "return previous_call('run')" });
        Assert.Equal("masked", result["result"]!["args"]!["command"]!.ToString());
        Assert.Equal("key-name", result["result"]!["args"]!["secretEnv"]!["KEY"]!.ToString());
        Assert.Throws<InvalidDataException>(() => new PreviousToolCalls().Get("run", new ToolScriptDataBudget(), new()));
        for (var i = 0; i < 64; i++)
            f.Owner.PreviousCalls.Remember(i.ToString(), "read", new(), null);
        Assert.Throws<InvalidDataException>(() => f.Owner.PreviousCalls.Get("run", new ToolScriptDataBudget(), new()));
    }
}