using System.Text.Json.Nodes;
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
        Assert.Throws<InvalidDataException>(() => new PreviousToolCalls().Get("run", new ToolScriptDataBudget()));
        for (var i = 0; i < 64; i++)
            f.Owner.PreviousCalls.Remember(i.ToString(), "read", new(), null);
        Assert.Throws<InvalidDataException>(() => f.Owner.PreviousCalls.Get("run", new ToolScriptDataBudget()));
    }
}