using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class CompactLifecycleTests
{
    [Theory]
    [InlineData("direct", true)]
    [InlineData("dispatcher", true)]
    [InlineData("json-dispatcher", true)]
    [InlineData("legacy", true)]
    [InlineData("list", false)]
    [InlineData("resource", false)]
    [InlineData("ctl-resource", false)]
    [InlineData("external", false)]
    [InlineData("malformed", false)]
    [InlineData("duplicate", false)]
    [InlineData("unpaired", false)]
    public async Task Pruning_retains_only_genuine_uniquely_paired_skill_loads_and_keeps_archive_originals(
        string kind,
        bool retained
    )
    {
        await using var fixture = await CompactFixture.CreateAsync();
        fixture.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var skillArgs = new JsonObject { ["action"] = "load", ["skillName"] = "fixture" };
        var name = "skill";
        JsonObject args = skillArgs;
        if (kind is "dispatcher" or "json-dispatcher" or "external" or "malformed")
        {
            name = "call_tool";
            args =
                kind == "json-dispatcher"
                    ? new JsonObject
                    {
                        ["source"] = "builtin",
                        ["name"] = "skill",
                        ["argsJson"] = skillArgs.ToJsonString(),
                    }
                    : new JsonObject
                    {
                        ["toolId"] = kind == "external" ? "mcp:peer/skill" : "builtin:skill",
                        ["args"] = skillArgs.DeepClone(),
                    };
            if (kind == "malformed")
            {
                args.Remove("args");
                args["argsJson"] = "{broken";
            }
        }
        else if (kind == "legacy")
        {
            name = "load_skill";
            args = new JsonObject { ["skillName"] = "fixture" };
        }
        else if (kind == "list")
            args["action"] = "list";
        // A resource read prunes like an ordinary read.
        else if (kind == "resource")
            args["path"] = "references/guide.md";
        else if (kind == "ctl-resource")
        {
            name = "ctl";
            args = new JsonObject { ["command"] = "skill load fixture references/guide.md" };
        }
        var skillOutput = "SKILL_MIDDLE:" + new string('s', 10000);
        async Task Append(string role, JsonObject part)
        {
            var item = QueueItem.Prebuilt(
                new JsonObject { ["role"] = role, ["parts"] = new JsonArray(part) }
            );
            await fixture.Owner.Registry.Ingress.EnqueueAsync("s", item);
            await fixture
                .Owner.Registry.HostFor("s")
                .AppendQueuedInputsAsync(
                    fixture.Owner.Entry.WithState(state => state.Queue.ToArray())
                );
        }
        async Task Exchange(
            string id,
            string callName,
            JsonObject callArgs,
            string responseId,
            string output
        )
        {
            await Append(
                "model",
                new JsonObject
                {
                    ["functionCall"] = new JsonObject
                    {
                        ["id"] = id,
                        ["name"] = callName,
                        ["args"] = callArgs.DeepClone(),
                    },
                }
            );
            await Append(
                "tool",
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["tool_use_id"] = responseId,
                        ["name"] = callName,
                        ["response"] = new JsonObject { ["output"] = output },
                    },
                }
            );
        }
        await Exchange(
            "skill-id",
            name,
            args,
            kind == "unpaired" ? "different-id" : "skill-id",
            skillOutput
        );
        if (kind == "duplicate")
            await Exchange("skill-id", name, args, "skill-id", skillOutput);
        await Exchange(
            "ordinary-id",
            "read",
            new JsonObject { ["filePath"] = "fixture" },
            "ordinary-id",
            "ORDINARY_MIDDLE:" + new string('o', 100000)
        );
        for (var i = 0; i < 4; i++)
            await Append("user", new JsonObject { ["text"] = "tail " + i });
        var before = fixture.Owner.Entry.Snapshot();
        Assert.True(
            await fixture.Owner.Compactor.AutoAfterTurnAsync(
                new(null, new JsonObject { ["inputTokens"] = 18000d })
            )
        );
        Assert.Equal(0, fixture.Planner.Requests);
        Assert.Equal(1, fixture.Owner.Entry.Snapshot().HistoryVersion);
        var saved = (await fixture.Store.LoadAsync("s"))!;
        Assert.Equal(before.History.Count, saved.History.Count);
        Assert.DoesNotContain(saved.History, row => row.ToJsonString().Contains("pruningEstimate"));
        var page = Foxwarm.Channels.WebUi.WebUiContract.History(
            saved, fixture.Models, false, false, 1, null, null
        );
        var estimate = page["messages"]![0]!["__meta"]!["pruningEstimate"]!;
        Assert.Equal(saved.NextMessageSeq - 1, estimate["seq"]!.GetValue<long>());
        Assert.True(estimate["after"]!.GetValue<long>() < estimate["before"]!.GetValue<long>() * .6);
        var activeSkill = fixture.Owner.History()[1]["parts"]![0]!["functionResponse"]![
            "response"
        ]!["output"]!.ToString();
        if (retained)
            Assert.Equal(skillOutput, activeSkill);
        else
            Assert.Contains("historical tool response pruned", activeSkill);
        var ordinary = fixture
            .Owner.History()
            .Single(row =>
                row["parts"]!.ToJsonString().Contains("ordinary-id")
                && row["role"]!.ToString() == "tool"
            );
        Assert.Contains("historical tool response pruned", ordinary.ToJsonString());
        foreach (var row in fixture.Store.Archive.ReadMessages())
            Assert.True(
                JsonNode.DeepEquals(
                    row.Message,
                    before
                        .History.Materialize()
                        .Single(message =>
                            message["__meta"]!["seq"]!.ToString() == row.Seq.ToString()
                        )
                )
            );
    }
}
