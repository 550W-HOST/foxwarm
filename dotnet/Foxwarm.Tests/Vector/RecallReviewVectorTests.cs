using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Semantic recall navigation: fork trees, cursor pages, filters and parent placement.
[Collection("Vector native")]
public sealed class RecallReviewVectorTests
{
    private static Task ReplaceActiveAsync(SessionOwner owner, params JsonObject[] rows) =>
        owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
        {
            var history = SessionHistory.FromJson(rows);
            return new CanonicalAppendPreparation(
                state.Snapshot() with
                {
                    History = history,
                },
                [],
                live => live.History.Reset(history)
            );
        });

    private static string Text(JsonObject result) =>
        result["output"]?.GetValue<string>() ?? result.ToJsonString();

    private static JsonObject Args(string query, int limit, bool currentSession = false) =>
        new()
        {
            ["vector_query"] = query,
            ["scope"] = currentSession ? "current-session" : "current-agent",
            ["limit"] = limit,
            ["previewLength"] = 20000,
        };

    [Fact]
    public async Task Cursor_pages_keep_the_rows_selected_outside_active_context_and_their_coverage()
    {
        await using var f = await VectorFixture.CreateAsync();
        await using var manager = await f.ManagerAsync();
        await manager.Vector.WaitForStartupAsync();
        var owner = await manager.CreateNamedAsync("main", "caller", null, null);
        var other = await manager.CreateNamedAsync("main", "other", null, null);
        await ForkClearLifecycleTests.AppendAsync(
            owner,
            VectorFixture.Message("orange archived start"),
            VectorFixture.Message("orange active-tail-marker")
        );
        await ReplaceActiveAsync(owner, owner.History()[^1].AsObject());
        await ForkClearLifecycleTests.AppendAsync(
            other,
            VectorFixture.Message("violet stronger hit")
        );
        await manager.ForceVectorIndexAsync(owner);
        await manager.ForceVectorIndexAsync(other);

        var full = await ArchiveRecallTool.ExecuteAsync(
            manager,
            owner,
            Args("violet", 20),
            programmatic: true
        );
        Assert.DoesNotContain("active-tail-marker", full.ToJsonString());
        var args = Args("violet", 1);
        var first = await ArchiveRecallTool.ExecuteAsync(manager, owner, args, programmatic: true);
        Assert.NotNull(first["nextCursor"]);
        args["cursor"] = first["nextCursor"]!.DeepClone();
        var page = await ArchiveRecallTool.ExecuteAsync(manager, owner, args, programmatic: true);
        var item = page["items"]!.AsArray().OfType<JsonObject>().Single();
        Assert.Contains("orange archived start", item.ToJsonString());
        Assert.DoesNotContain("active-tail-marker", page.ToJsonString());
        Assert.Equal("[msg#1 in no block]", item["coverage"]!.GetValue<string>());
    }

    [Fact]
    public async Task Fork_coverage_uses_the_fork_tree_in_text_and_structured_results()
    {
        await using var f = await VectorFixture.CreateAsync();
        await using var manager = await f.ManagerAsync();
        await manager.Vector.WaitForStartupAsync();
        var origin = await manager.CreateNamedAsync("main", "origin", null, null);
        await ForkClearLifecycleTests.AppendAsync(
            origin,
            VectorFixture.Message("violet old anchor"),
            VectorFixture.Message("violet old tail")
        );
        await manager.ForceVectorIndexAsync(origin);
        var fork = await manager.ForkAsync(origin, "forked");
        var block = f.Block(fork.Id, 1, 1, 2, "fork-only summary");
        fork.Archive.WriteBlocks([block]);
        await ReplaceActiveAsync(fork, block.ToMessage());
        // After the fork the parent summarizes the same rows into its own blocks.
        origin.Archive.WriteBlocks([
            f.Block(origin.Id, 1, 2, 2, "parent only second"),
            f.Block(origin.Id, 2, 1, 1, "parent only first"),
        ]);

        var text = Text(
            await ArchiveRecallTool.ExecuteAsync(manager, fork, Args("violet", 10, true))
        );
        var structured = await ArchiveRecallTool.ExecuteAsync(
            manager,
            fork,
            Args("violet", 10, true),
            programmatic: true
        );
        Assert.Contains("[msg#1-2 in raw span of B#1 (L1, in context)]", text);
        Assert.DoesNotContain("B#2", text);
        Assert.Contains("in raw span of B#1 (L1, in context)", structured.ToJsonString());
        Assert.Empty(fork.Archive.ReadEffectiveBlocksRange(2, 2));

        // The agent-wide search finds the parent's physical rows; the fork still sees
        // them through its own tree.
        var agent = Text(await ArchiveRecallTool.ExecuteAsync(manager, fork, Args("violet", 10)));
        Assert.Contains("[msg#1-2 in raw span of B#1 (L1, in context)]", agent);
    }

    [Fact]
    public async Task Filters_exclusion_and_parent_placement_use_the_same_rows()
    {
        await using var f = await VectorFixture.CreateAsync();
        await using var manager = await f.ManagerAsync();
        await manager.Vector.WaitForStartupAsync();
        var owner = await manager.CreateNamedAsync("main", "source", null, null);
        await ForkClearLifecycleTests.AppendAsync(
            owner,
            VectorFixture.Message("violet archive"),
            VectorFixture.Message("activefiltermarker")
        );
        var leaf = f.Block(owner.Id, 1, 1, 1, "violet leaf");
        var parent = RecallNavigationTests.Block(
            owner.Id,
            2,
            2,
            1,
            1,
            1,
            1,
            "violet parent",
            new JsonArray(1)
        );
        owner.Archive.WriteBlocks([leaf, parent]);
        await ReplaceActiveAsync(owner, parent.ToMessage(), owner.History()[^1].AsObject());
        await manager.ForceVectorIndexAsync(owner);

        var args = Args("violet", 10, true);
        var structured = await ArchiveRecallTool.ExecuteAsync(
            manager,
            owner,
            args,
            programmatic: true
        );
        var hit = structured["items"]!
            .AsArray()
            .OfType<JsonObject>()
            .Single(item => item["kind"]!.GetValue<string>() == "block");
        Assert.Equal("parent B#2 (L2, in context)", hit["placement"]!.GetValue<string>());
        var text = Text(await ArchiveRecallTool.ExecuteAsync(manager, owner, args));
        Assert.Contains("[parent B#2 (L2, in context)]", text);

        // The filter matches only the active msg#2: the source is left out and counted,
        // not shown as a match with msg#1 alone. The active B#2 does not match and is
        // not counted.
        args["contentFilter"] = "activefiltermarker";
        var filtered = Text(await ArchiveRecallTool.ExecuteAsync(manager, owner, args));
        Assert.DoesNotContain("violet archive", filtered);
        Assert.Contains("[Left out 1 result(s) already in your active context.]", filtered);

        // A fork reading its parent explicitly still recognizes its own active rows.
        var fork = await manager.ForkAsync(owner, "copy");
        var exact = await RecallNavigationTests.Recall(
            manager,
            fork,
            new() { ["target"] = "msg#2", ["sessionId"] = owner.Id }
        );
        Assert.Contains("[msg#2 in your active context]", exact);
        var literal = await RecallNavigationTests.Recall(
            manager,
            fork,
            new() { ["text_query"] = "activefiltermarker", ["sessionId"] = owner.Id }
        );
        Assert.Contains("[Left out 1 result(s) already in your active context.]", literal);
    }
}
