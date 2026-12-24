using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class InContextCompactTests
{
    // A block stores only the endpoints of its sources. A message deleted before
    // compaction stays in the Archive inside that range; recall names the range as
    // the block's raw span and does not claim the block summarized it.
    [Fact]
    public async Task Recall_labels_a_message_deleted_before_compaction_as_inside_the_raw_span()
    {
        await using var f = await Fixture.CreateAsync(
            2,
            (_, i, _) =>
                Task.FromResult(
                    i == 0
                        ? new JsonArray(Call("sparse", "submit_compact_plan", Plan(2, 4)))
                        : Final()
                ),
            AcpBinding.Create("device-one", "/project")
        );
        // Removes raw #3 from active history; the Archive keeps it.
        await f.Owner.Entry.SaveLane.DeleteMessagesAsync(-1);
        await f.AppendAsync(Text("Replacement with fresh sequence"));
        await f.RunAsync();
        Assert.NotNull(f.Owner.Archive.ReadEffectiveBlocksRange(1, 1).SingleOrDefault());

        var output = await RecallNavigationTests.Recall(
            f.Manager,
            f.Owner,
            new() { ["target"] = "msg#3" }
        );
        Assert.Contains("[msg#3 in raw span of B#1 (L1, in context)]", output);
        Assert.DoesNotContain("covered by", output);

        // Exact Archive recall keeps the row; editor replay follows the deletion.
        var replay = AcpConversation.Effective(f.Owner.Entry.Snapshot(), f.Owner.Archive).ToArray();
        Assert.DoesNotContain(3L, replay.Select(AcpConversation.Sequence));
        Assert.Contains(2L, replay.Select(AcpConversation.Sequence));
        Assert.Contains(4L, replay.Select(AcpConversation.Sequence));
        await f.Manager.ClearAsync(f.Owner);
        Assert.Empty(AcpConversation.Effective(f.Owner.Entry.Snapshot(), f.Owner.Archive));
    }
}
