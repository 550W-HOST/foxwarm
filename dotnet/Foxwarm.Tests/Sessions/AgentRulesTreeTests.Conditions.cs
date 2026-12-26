using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AgentRulesTreeTests
{
    [Fact]
    public async Task Cleanup_deletes_only_a_temporary_agent_that_is_archived_or_empty()
    {
        await using var f = await Fixture();
        var manager = f.Manager;
        await manager.CreateAgentAsync("ordinary", createMainSession: false);
        await Assert.ThrowsAsync<AgentNotFinishedException>(() => manager.DeleteAgentAsync("ordinary", finishedTemporaryOnly: true));

        await manager.CreateAgentAsync("empty", createMainSession: false, temporary: true);
        Assert.Empty(await manager.DeleteAgentAsync("empty", finishedTemporaryOnly: true));
        Assert.DoesNotContain("empty", manager.Agents());

        Successful(await f.ToolAsync("create_child_session", Obj(NewChild)));
        await Assert.ThrowsAsync<AgentNotFinishedException>(() => manager.DeleteAgentAsync("reader", finishedTemporaryOnly: true));
        // The refusal deletes nothing and releases its claim.
        Assert.NotNull(await manager.GetExistingAsync("reader/reader"));
        await manager.ChangePresentationAsync(catalog => catalog.ArchiveManyAsync(["reader/reader"], true));
        Assert.Equal(["reader/reader"], await manager.DeleteAgentAsync("reader", finishedTemporaryOnly: true));
        Assert.DoesNotContain("reader", manager.Agents());
    }

    [Fact]
    public async Task Cleanup_sees_a_session_accepted_before_its_claim_and_admits_none_after()
    {
        await using var f = await Fixture();
        var manager = f.Manager;
        Successful(await f.ToolAsync("create_child_session", Obj(NewChild)));
        await manager.ChangePresentationAsync(catalog => catalog.ArchiveManyAsync(["reader/reader"], true));
        Assert.True(manager.AgentListEntries().Single(row => row.Id == "reader").Archived);
        // A Session created after the list was read makes the Agent active again.
        await manager.CreateNamedAsync("reader", "again", null, null);
        await Assert.ThrowsAsync<AgentNotFinishedException>(() => manager.DeleteAgentAsync("reader", finishedTemporaryOnly: true));
        Assert.NotNull(await manager.GetExistingAsync("reader/again"));

        await manager.ChangePresentationAsync(catalog => catalog.ArchiveManyAsync(["reader/again"], true));
        manager.BeforeAgentDeletionStage = async (_, stage) =>
        {
            if (stage == "claimed")
                await Assert.ThrowsAsync<InvalidOperationException>(() => manager.CreateNamedAsync("reader", "late", null, null));
        };
        Assert.Equal(2, (await manager.DeleteAgentAsync("reader", finishedTemporaryOnly: true)).Length);
    }

    [Fact]
    public async Task Replacing_rules_can_require_the_stored_layer_it_was_based_on()
    {
        await using var f = await Fixture();
        var manager = f.Manager;
        await manager.CreateAgentAsync("reader", createMainSession: false);
        JsonNode Rules(string id) => JsonNode.Parse($$"""[{"id":"{{id}}","action":"deny","tool":"send_file"}]""")!;
        string? Stored() => (string?)manager.AgentMetadataSnapshot["reader"]?["rules"]?[0]?["id"];

        await manager.SetAgentRulesAsync("reader", Rules("one"), new JsonArray());
        await Assert.ThrowsAsync<AgentRulesChangedException>(() => manager.SetAgentRulesAsync("reader", Rules("two"), new JsonArray()));
        Assert.Equal("one", Stored());
        // Key order isn't a change.
        await manager.SetAgentRulesAsync("reader", Rules("two"), JsonNode.Parse("""[{"tool":"send_file","action":"deny","id":"one"}]"""));
        Assert.Equal("two", Stored());
        // Two replacements based on the same layer: one wins, the other is refused.
        var results = await Task.WhenAll(new[] { "three", "four" }.Select(async id =>
        {
            try { await manager.SetAgentRulesAsync("reader", Rules(id), Rules("two")); return true; }
            catch (AgentRulesChangedException) { return false; }
        }));
        Assert.Single(results, true);
        // The stored form is compared, not what a script expands to.
        await manager.SetAgentRulesAsync("reader", JsonNode.Parse("""{"script":"return []"}""")!);
        await Assert.ThrowsAsync<AgentRulesChangedException>(() => manager.SetAgentRulesAsync("reader", Rules("five"), new JsonArray()));
        await manager.SetAgentRulesAsync("reader", Rules("five"));
        Assert.Equal("five", Stored());
    }
}
