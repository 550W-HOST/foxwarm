using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class InContextCompactTests
{
    [Fact]
    public async Task A_summary_of_the_users_own_message_is_not_a_reply_to_it()
    {
        await using var fixture = await Fixture.CreateAsync(2, (_, index, _) => Task.FromResult(
            index == 0 ? new JsonArray(Call("plan", "submit_compact_plan", Plan(4))) : new JsonArray()));
        await fixture.RunAsync();
        Assert.Contains(fixture.Owner.History(), row => row["__meta"]?["contextBlock"] is not null);
        Assert.DoesNotContain(fixture.Owner.History(), row => row.ToJsonString().Contains("Deliberate compact task."));
        Assert.DoesNotContain(fixture.Owner.History(), row => row["__meta"]?["quietEnd"] is not null);
        Assert.True(SessionContinuation.IsIncomplete(fixture.Owner.History()));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Foreground_direct_and_unified_batches_apply_after_real_pairing_and_before_next_request(
        bool unified
    )
    {
        await using var fixture = await Fixture.CreateAsync(
            2,
            (f, index, request) =>
            {
                if (index == 1)
                {
                    var input = request["input"]!.ToJsonString();
                    Assert.Contains("Selected work is complete.", input);
                    Assert.Contains("Newest input is summarized.", input);
                    Assert.Contains("Keep the beginning.", input);
                    Assert.Contains("Keep the later context.", input);
                    Assert.Contains("correction during the batch", input);
                    Assert.Contains("real sibling file", input);
                    Assert.DoesNotContain("Completed middle detail.", input);
                    Assert.Equal(1, f.Owner.Entry.Snapshot().HistoryVersion);
                    f.InputTokens = 50;
                    return Task.FromResult(Final());
                }
                var args = Plan();
                args["replaceAsBlocks"]!
                    .AsArray()
                    .Add(
                        new JsonObject
                        {
                            ["level"] = 1,
                            ["sourceKind"] = "message",
                            ["sourceStart"] = 4,
                            ["sourceEnd"] = 4,
                            ["summary"] = "Newest input is summarized.",
                        }
                    );
                var call = unified
                    ? Call(
                        "plan",
                        "ctl",
                        CtlTestArgs.Unified(
                            new JsonObject
                            {
                                ["toolId"] = "builtin:submit_compact_plan",
                                ["args"] = args,
                            }
                        )
                    )
                    : Call("plan", "submit_compact_plan", args);
                return Task.FromResult(
                    new JsonArray(
                        call,
                        Call(
                            "sibling",
                            "read",
                            new JsonObject { ["filePath"] = Path.Combine(f.Work, "sibling.txt") }
                        )
                    )
                );
            }
        );
        await File.WriteAllTextAsync(
            Path.Combine(fixture.Work, "sibling.txt"),
            "real sibling file"
        );
        fixture.InputTokens = 21000;
        var observed = false;
        fixture.Owner.Entry.BeforeCanonicalNotification = async () =>
        {
            var snapshot = fixture.Owner.Entry.Snapshot();
            if (observed || SessionWait.Text(snapshot.History.Last().ToJson()["role"]) != "tool")
                return;
            observed = true;
            Assert.Equal(0, snapshot.HistoryVersion);
            Assert.True(fixture.Owner.Compactor.Active);
            Assert.True(fixture.ToolResponse("plan")["response"]!["accepted"]!.GetValue<bool>());
            Assert.False(fixture.ToolResponse("plan")["response"]!["applied"]!.GetValue<bool>());
            await fixture.Owner.Registry.Ingress.EnqueueAsync(
                fixture.Owner.Id,
                QueueItem.UserText("correction during the batch", clientMessageId: "during-batch")
            );
        };
        var original = fixture
            .Owner.Archive!.ReadMessages()
            .Select(row => row.MessageJson)
            .ToArray();
        await fixture.RunAsync();
        Assert.True(observed);
        Assert.False(fixture.Owner.Compactor.Active);
        Assert.Null(fixture.Owner.Entry.LastBackgroundProcessorFailure);
        Assert.Equal(2, fixture.Peer.RequestCount);
        Assert.Equal(
            original,
            fixture.Owner.Archive.ReadMessages().Take(3).Select(row => row.MessageJson)
        );
        var rows = fixture.Owner.History();
        var callRow = rows.Single(row =>
            row["parts"]!
                .AsArray()
                .Any(part => SessionWait.Text(part?["functionCall"]?["id"]) == "plan")
        );
        var toolRow = rows.Single(row =>
            row["parts"]!
                .AsArray()
                .Any(part => SessionWait.Text(part?["functionResponse"]?["tool_use_id"]) == "plan")
        );
        Assert.Equal(2, toolRow["parts"]!.AsArray().Count);
        Assert.True(
            CompactCandidateBuilder.Number(toolRow["__meta"]?["seq"])
                > CompactCandidateBuilder.Number(callRow["__meta"]?["seq"])
        );
        var toolSeq = CompactCandidateBuilder.Number(toolRow["__meta"]?["seq"]);
        var outputs = fixture.Requests[1]["input"]!
            .AsArray()
            .OfType<JsonObject>()
            .Where(row => SessionWait.Text(row["type"]) == "function_call_output")
            .ToArray();
        Assert.Equal(2, outputs.Length);
        Assert.All(
            outputs,
            output =>
                Assert.Contains(
                    "seq=\"" + toolSeq + "\"",
                    output["output"]!.AsArray()[0]!["text"]!.GetValue<string>()
                )
        );
        var saved = (await fixture.Owner.AuthorityStore.LoadAsync(fixture.Owner.Id))!;
        Assert.Equal(1, saved.HistoryVersion);
        Assert.Empty(saved.Queue);
    }
}
