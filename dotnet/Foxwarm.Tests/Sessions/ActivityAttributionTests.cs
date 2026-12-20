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
    public void Old_identity_messages_use_the_public_name_and_viewer_alignment_without_changing_history()
    {
        var message = new JsonObject { ["__meta"] = new JsonObject { ["sender"] = InputSender.Identity("alice") } };
        var own = InputSender.Without(message, sender => SessionWait.Text(sender["id"]) == "alice")!["__meta"]!;
        Assert.Equal("alice", (string?)own["author"]!["displayName"]);
        Assert.True((bool)own["author"]!["mine"]!);
        Assert.Null(own["sender"]);
        Assert.False((bool)InputSender.Without(message, _ => false)!["__meta"]!["author"]!["mine"]!);
        Assert.Null(InputSender.Without(message)!["__meta"]!["author"]);
        Assert.Null(message["__meta"]!["author"]);
    }

    [Theory]
    [InlineData(true, "administrator")]
    [InlineData(false, "user")]
    public void Account_initiators_retain_the_verified_account_and_name(bool administrator, string kind)
    {
        var sender = InputSender.Account("private-account", administrator);
        var message = new JsonObject
        {
            ["__meta"] = InputSender.With(new(), sender, new() { ["displayName"] = "Ada" }),
        };
        var initiator = TurnInitiator.FromInput(7, message);
        Assert.Equal(new ToolEffectInitiator(7, kind, "private-account", "Ada"), initiator);
        message["__meta"]!["initiator"] = initiator!.ToJson();
        Assert.DoesNotContain("private-account", InputSender.Without(message)!.ToJsonString());
    }

    [Fact]
    public async Task Pure_granted_calls_keep_runner_attribution_only_in_administrator_views()
    {
        if (!Foxwarm.ToolScript.MontyWorker.IsSupported || !OperatingSystem.IsLinux())
            return;
        await using var f = await ActivityIndexTests.Fixture.Create();
        f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await f.Manager.CreateAgentAsync("runner", createMainSession: false);
        var runner = await f.Manager.CreateNamedAsync("runner", "main", null, null);
        SkillRunGrantTests.InstallSkill(
            f.Manager,
            runner,
            "print('private stdout')\nreturn 'public result'\n"
        );
        await f.Manager.Authorization.InstallAsync(
            System.Text.Encoding.UTF8.GetBytes(
                SkillRunGrantTests.Policy.Replace("session: script", "session: effects")
            ),
            default
        );
        await f.TurnAsync([
            Call("direct", "run_skill", SkillRunGrantTests.Invocation()),
            Call(
                "nested",
                "run_script",
                new JsonObject
                {
                    ["code"] = "return call_tool('run_skill', args)",
                    ["args"] = SkillRunGrantTests.Invocation(),
                }
            ),
        ]);
        var rows = Items(
            f.Manager.Activity.Query(new ActivityQuery(Kind: "all", Tool: "run_skill"))
        );
        Assert.Equal(2, rows.Length);
        foreach (var row in rows)
        {
            var grant = row["refs"]?["skillRunGrant"];
            Assert.Equal("probe", SessionWait.Text(grant?["grantId"]));
            Assert.Equal(runner.Id, SessionWait.Text(grant?["runAs"]));
            Assert.Equal(f.Owner.Id, SessionWait.Text(grant?["requester"]?["session"]));
            var run = await f.Manager.ToolScript.Store.ReadAsync(
                SessionWait.Text(row["runId"])!,
                default
            );
            Assert.Equal("public result", SessionWait.Text(run?["lastResult"]));
        }
        var history = f.Owner.History();
        var projected = ConcreteRequestHistory.PrepareRequest(history, "wire");
        foreach (
            var view in new[]
            {
                string.Join('\n', projected.Select(message => message.ToJsonString())),
                string.Join(
                    '\n',
                    history.Select(message => InputSender.Without(message)!.ToJsonString())
                ),
            }
        )
        {
            Assert.Contains("public result", view);
            Assert.DoesNotContain(runner.Id, view);
            Assert.DoesNotContain("private stdout", view);
        }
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
