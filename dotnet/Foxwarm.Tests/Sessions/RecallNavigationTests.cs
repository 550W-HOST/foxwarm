using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed partial class RecallNavigationTests
{
    private static JsonObject Target(string target, int? previewLength = null)
    {
        var args = new JsonObject { ["target"] = target };
        if (previewLength is int length)
            args["previewLength"] = length;
        return args;
    }

    [Fact]
    public async Task Chains_follow_json_and_legacy_range_links_and_stop_at_interleaved_frontier_blocks()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        await SeedAsync(f.Owner);
        var archive = f.Owner.Archive;
        // B#3 names its children only by the ID range 1..2; B#8 lists [3,5] and skips 4.
        Assert.Equal(3, archive.EffectiveParentBlock(1)!.Id);
        Assert.Equal(3, archive.EffectiveParentBlock(2)!.Id);
        Assert.Equal(8, archive.EffectiveParentBlock(3)!.Id);
        Assert.Equal(8, archive.EffectiveParentBlock(5)!.Id);
        Assert.Equal(7, archive.EffectiveParentBlock(6)!.Id);
        Assert.Null(archive.EffectiveParentBlock(4));
        Assert.Null(archive.EffectiveParentBlock(7));
        Assert.Null(archive.EffectiveParentBlock(8));
        var reader = new ArchiveContextReader(archive);
        Assert.Equal(
            [4L, 7L, 8L, 9L],
            reader.Frontier(reader.Topology()).Select(row => row.Id).Order().ToArray()
        );

        var coverage = new ArchiveCoverage(archive, RecallActiveContext.For(f.Owner));
        var labels = coverage.MessageLabels(archive.ReadEffectiveMessagesRange(1, 40));
        Assert.Equal("in raw span of B#1 (L1) < B#3 (L2) < B#8 (L3, in context)", labels[1].Full);
        Assert.Equal("in raw span of B#5 (L1) < B#8 (L3, in context)", labels[23].Full);
        Assert.Equal("in raw span of B#4 (L1, in context)", labels[13].Full);
        Assert.Equal(
            "in raw span of B#4 (L1, in context); message in your active context",
            labels[12].Full
        );
        Assert.Equal("in raw span of B#6 (L1) < B#7 (L2, in context)", labels[17].Full);
        Assert.Equal("in your active context", labels[35].Full);

        var range = await Recall(f.Manager, f.Owner, Target("msg#9-17", 20000));
        Assert.Contains(
            "[msg#9-10 in raw span of B#2 (L1) < B#3 (L2) < B#8 (L3, in context)]",
            range
        );
        Assert.Contains("[msg#11 in raw span of B#4 (L1, in context)]", range);
        Assert.Contains("[msg#13-15 in raw span of B#4 (L1, in context)]", range);
        Assert.Contains("[msg#16-17 in raw span of B#6 (L1) < B#7 (L2, in context)]", range);
        // One label per contiguous group, not per message.
        Assert.Single(System.Text.RegularExpressions.Regex.Matches(range, @"\[msg#16"));
        // Under the default budget a shown message keeps its own run label.
        // A message shown after a gap (a skipped item) starts with its run label.
        var tight = await Recall(f.Manager, f.Owner, Target("msg#9-17"));
        var lines = tight.Split('\n');
        long? last = null;
        for (var index = 0; index < lines.Length; index++)
        {
            var match = System.Text.RegularExpressions.Regex.Match(lines[index], @"^\[#(\d+) ");
            if (!match.Success)
                continue;
            var seq = long.Parse(match.Groups[1].Value);
            if (last is null || seq != last + 1)
                Assert.StartsWith($"[msg#{seq}", lines[index - 1]);
            last = seq;
        }
        Assert.NotNull(last);

        var blocks = await Recall(f.Manager, f.Owner, Target("blocks"));
        Assert.Contains("B#8 L3 raw#1-25 (span; interleaved: B#4, B#7) ", blocks);
        Assert.Contains("B#4 L1 raw#11-15 2026-", blocks);
        Assert.Contains("B#7 L2 raw#16-20 2026-", blocks);

        Assert.Contains(
            "\nParent: B#3 (L2) < B#8 (L3, in context)\n",
            await Recall(f.Manager, f.Owner, Target("B#1"))
        );
        Assert.Contains(
            "\nFrontier block, in your active context.\n",
            await Recall(f.Manager, f.Owner, Target("B#8"))
        );
    }

    [Fact]
    public async Task Coverage_names_only_the_callers_own_active_context()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        await SeedAsync(f.Owner);
        var own = await Recall(f.Manager, f.Owner, Target("msg#29-32", 20000));
        Assert.Contains("[msg#29-30 in raw span of B#9 (L1, in context)]", own);
        Assert.Contains("[msg#31-32 in your active context]", own);

        var other = await f.Manager.CreateNamedAsync("main", "reader", null, null);
        var read = Target("msg#29-32", 20000);
        read["sessionId"] = f.Owner.Id;
        var foreign = await Recall(f.Manager, other, read);
        Assert.Contains("[msg#29-30 in raw span of B#9 (L1)]", foreign);
        Assert.Contains("[msg#31-32 in no block]", foreign);
        Assert.DoesNotContain("in context", foreign);
        read["target"] = "B#8";
        Assert.Contains("\nFrontier block.\n", await Recall(f.Manager, other, read));

        // A fork inherits the parent's tree and its active rows within the fork caps.
        var fork = await f.Manager.ForkAsync(f.Owner, "nav-fork");
        var inherited = await Recall(f.Manager, fork, Target("msg#1-2", 20000));
        Assert.Contains(
            "[msg#1-2 in raw span of B#1 (L1) < B#3 (L2) < B#8 (L3, in context)]",
            inherited
        );
    }

    [Fact]
    public async Task Literal_search_leaves_out_and_counts_hits_in_the_callers_active_context()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        await SeedAsync(f.Owner);
        var own = await Recall(f.Manager, f.Owner, new JsonObject { ["text_query"] = "needle" });
        Assert.Contains("[Left out 2 result(s) already in your active context.]", own);
        Assert.Contains("skipped 11 in your active context", own);
        Assert.Contains("[msg#23 in raw span of B#5 (L1) < B#8 (L3, in context)]", own);
        Assert.DoesNotContain("[#35 ", own);
        Assert.DoesNotContain("[#38 ", own);

        var other = await f.Manager.CreateNamedAsync("main", "reader", null, null);
        var foreign = await Recall(
            f.Manager,
            other,
            new JsonObject { ["text_query"] = "needle", ["sessionId"] = f.Owner.Id }
        );
        Assert.DoesNotContain("Left out", foreign);
        Assert.Contains("[#35 ", foreign);
        Assert.Contains("[#38 ", foreign);
        // #35 and #38 are not consecutive: each gets its own label.
        Assert.Contains("[msg#38 in no block]", foreign);
        Assert.Contains("[msg#35 in no block]", foreign);
    }

    [Fact]
    public async Task Opened_blocks_show_their_full_summary_and_budget_their_children()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        await SeedAsync(f.Owner);
        var summary = Summary(5, 1, "needle fix");
        Assert.True(summary.Length > 500);
        var leaf = await Recall(f.Manager, f.Owner, Target("B#5", 1000));
        Assert.Contains("\n\n" + summary + "\n\n", leaf);
        Assert.StartsWith("B#5 L1 raw#21-25 2026-", leaf);
        Assert.Contains("\nParent: B#8 (L3, in context)\n", leaf);
        // The budget covers the children only: some source messages still fit.
        Assert.Contains("[#21 ", leaf);
        Assert.True(leaf.Length > 1000 + summary.Length / 2);

        var parent = await Recall(f.Manager, f.Owner, Target("B#8"));
        Assert.Contains("\n\n" + Summary(8, 3, "first week") + "\n\n", parent);
        Assert.Contains("2 child blocks, source order:", parent);
        foreach (
            var (id, header, topic) in new[]
            {
                (3, "B#3 L2 raw#1-10 2026-", "foundation"),
                (5, "B#5 L1 raw#21-25 2026-", "needle fix"),
            }
        )
        {
            var start = parent.IndexOf("\n" + header, StringComparison.Ordinal);
            Assert.True(start >= 0, header);
            var line = parent[(start + 1)..].Split('\n');
            Assert.EndsWith(":", line[0]);
            Assert.StartsWith($"B#{id} summary ({topic}). Point 1:", line[1]);
        }
        Assert.DoesNotContain("[Truncated preview]", parent);
    }
}
