using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;
using static Foxwarm.Tests.ActivityIndexTests;

namespace Foxwarm.Tests;

// Who started each indexed call, what reaches the model and how the derived tables recover.
public sealed class ActivityAttributionTests
{
    private static async Task<ActivityIndexTests.Fixture?> Create()
    {
        if (!LocalExecManager.IsSupported || OperatingSystem.IsWindows())
            return null;
        var f = await ActivityIndexTests.Fixture.Create();
        f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await File.WriteAllTextAsync(Path.Combine(f.Work, "note.txt"), "x");
        return f;
    }

    [Fact]
    public async Task The_model_cannot_read_audit_records_through_toolscript_recall()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        await f.Owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
            LocalSessionTurnHost.PrepareCanonicalAppend(
                state,
                [
                    new JsonObject
                    {
                        ["role"] = "user",
                        ["parts"] = new JsonArray(new JsonObject { ["text"] = "visible input" }),
                        ["__meta"] = new JsonObject
                        {
                            ["sender"] = InputSender.Identity("alice-identity"),
                        },
                    },
                ],
                [],
                false,
                false,
                () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            )
        );
        Assert.Contains("alice-identity", f.Owner.Archive.ReadMessages()[0].MessageJson);
        var result = await f.Call(
            "run_script",
            new JsonObject { ["code"] = "return call_tool('recall', {'target': 'msg#1'})" }
        );
        Assert.Contains("visible input", result.ToJsonString());
        Assert.DoesNotContain("alice-identity", result.ToJsonString());

        // A tool row that already holds such a copy is cleaned before any model request.
        var leaked = new JsonObject
        {
            ["role"] = "tool",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["tool_use_id"] = "c1",
                        ["name"] = "run_script",
                        ["response"] = new JsonObject
                        {
                            ["result"] = new JsonObject
                            {
                                ["messages"] = new JsonArray(
                                    new JsonObject
                                    {
                                        ["role"] = "tool",
                                        ["__meta"] = new JsonObject
                                        {
                                            ["sender"] = InputSender.Identity("alice-identity"),
                                            ["initiator"] = new JsonObject
                                            {
                                                ["kind"] = "identity",
                                                ["id"] = "alice-identity",
                                            },
                                        },
                                    }
                                ),
                            },
                        },
                    },
                }
            ),
        };
        var history = new[]
        {
            new JsonObject
            {
                ["role"] = "model",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["functionCall"] = new JsonObject
                        {
                            ["id"] = "c1",
                            ["name"] = "run_script",
                            ["args"] = new JsonObject(),
                        },
                    }
                ),
            },
            leaked,
        };
        var request = ConcreteRequestHistory.PrepareRequest(history, "wire");
        Assert.DoesNotContain(
            "alice-identity",
            new JsonArray(request.Select(row => (JsonNode)row.DeepClone()).ToArray()).ToJsonString()
        );
        Assert.Contains("alice-identity", leaked.ToJsonString());
    }
}
