using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Collection("Vector native")]
public sealed class RecallActiveExclusionTests
{
    private static async Task<string> Recall(
        SessionManager manager,
        SessionOwner caller,
        string scope
    )
    {
        var result = await ArchiveRecallTool.ExecuteAsync(
            manager,
            caller,
            new JsonObject
            {
                ["vector_query"] = "violet",
                ["scope"] = scope,
                ["limit"] = 10,
                ["previewLength"] = 20000,
            }
        );
        Assert.Null(result["error"]);
        return result["output"]!.GetValue<string>();
    }

    // Leaves msg 1-2 summarized by B#1 and msg 3 raw in the caller's active history.
    private static async Task SeedAsync(SessionOwner owner)
    {
        await ForkClearLifecycleTests.AppendAsync(
            owner,
            VectorFixture.Message("violet archived decision"),
            VectorFixture.Message("plain filler", "model"),
            VectorFixture.Message("violet active tail")
        );
        var block = new ArchiveBlockRecord(
            owner.Id,
            "main",
            1,
            1,
            "message",
            1,
            2,
            null,
            1,
            2,
            1000,
            1000,
            "violet block summary already in context",
            null,
            2000
        );
        owner.Archive.WriteBlocks([block]);
        var active = new[] { block.ToMessage(), owner.History()[^1] };
        await owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
        {
            var history = SessionHistory.FromJson(active);
            return new CanonicalAppendPreparation(
                state.Snapshot() with
                {
                    History = history,
                },
                [],
                live => live.History.Reset(history)
            );
        });
    }

    [Fact]
    public async Task Semantic_search_leaves_out_only_the_callers_active_items_and_counts_them()
    {
        await using var f = await VectorFixture.CreateAsync();
        await using var manager = await f.ManagerAsync();
        await manager.Vector.WaitForStartupAsync();
        var owner = await manager.CreateNamedAsync("main", "caller", null, null);
        var other = await manager.CreateNamedAsync("main", "other", null, null);
        await SeedAsync(owner);
        await ForkClearLifecycleTests.AppendAsync(
            other,
            VectorFixture.Message("violet other session note")
        );
        await manager.ForceVectorIndexAsync(owner);
        await manager.ForceVectorIndexAsync(other);

        var session = await Recall(manager, owner, "current-session");
        Assert.Contains("violet archived decision", session);
        // The raw hit spans msg 1-3; msg 3 is still in the active history and is dropped.
        Assert.Contains("full hit msg#1-3; selected msg#1-2; omitted 1 message(s)]", session);
        Assert.Contains("[msg#1-2 in raw span of B#1 (L1, in context)]", session);
        Assert.DoesNotContain("violet active tail", session);
        // The block summary itself is in the active history.
        Assert.DoesNotContain("violet block summary already in context", session);
        Assert.DoesNotContain("violet other session note", session);
        Assert.Contains("[Left out 1 result(s) already in your active context.]", session);

        var agent = await Recall(manager, owner, "current-agent");
        Assert.Contains("violet archived decision", agent);
        // Another Session's active history is not in the caller's context.
        Assert.Contains("violet other session note", agent);
        Assert.DoesNotContain("violet active tail", agent);
        Assert.DoesNotContain("violet block summary already in context", agent);
        Assert.Contains("[Left out 1 result(s) already in your active context.]", agent);

        // The other Session sees everything of the caller's.
        var reverse = await Recall(manager, other, "current-agent");
        Assert.Contains("violet active tail", reverse);
        Assert.Contains("violet block summary already in context", reverse);
        Assert.DoesNotContain("violet other session note", reverse);
        Assert.Contains("[Left out 1 result(s) already in your active context.]", reverse);

        var structured = await ArchiveRecallTool.ExecuteAsync(
            manager,
            owner,
            new JsonObject { ["vector_query"] = "violet", ["scope"] = "current-session" },
            programmatic: true
        );
        Assert.Equal(1, structured["omittedActive"]!.GetValue<int>());
        Assert.DoesNotContain("violet active tail", structured.ToJsonString());
    }
}
