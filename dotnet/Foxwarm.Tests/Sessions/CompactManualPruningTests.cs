using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class CompactLifecycleTests
{
    private static async Task SeedManualPruningAsync(CompactFixture fixture)
    {
        fixture.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        JsonObject[] messages =
        [
            new()
            {
                ["role"] = "model",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["functionCall"] = new JsonObject
                        {
                            ["id"] = "prune",
                            ["name"] = "read",
                            ["args"] = new JsonObject { ["filePath"] = "sample" },
                        },
                    }
                ),
            },
            new()
            {
                ["role"] = "tool",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["functionResponse"] = new JsonObject
                        {
                            ["tool_use_id"] = "prune",
                            ["name"] = "read",
                            ["response"] = new JsonObject { ["output"] = new string('x', 5000) },
                        },
                    }
                ),
            },
            new()
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(new JsonObject { ["text"] = new string('a', 20000) }),
            },
            new()
            {
                ["role"] = "model",
                ["parts"] = new JsonArray(new JsonObject { ["text"] = "recent" }),
            },
        ];
        foreach (var row in messages)
            await fixture.Owner.Registry.Ingress.EnqueueAsync("s", QueueItem.Prebuilt(row));
        await fixture
            .Owner.Registry.HostFor("s")
            .AppendQueuedInputsAsync(fixture.Owner.Entry.WithState(state => state.Queue.ToArray()));
    }

    [Theory]
    [InlineData("busy", 0)]
    [InlineData("always", 1)]
    public async Task Idle_pruning_can_warm_only_after_a_rewrite(string mode, int expected)
    {
        var catalog = HostModels.Parse(ConfigurationYaml.Parse($$"""
            providers:
              p: { models: [m], compactPrewarm: {{mode}} }
            """, "models"), new JsonObject());
        await using var fixture = await CompactFixture.CreateAsync(catalog);
        await SeedManualPruningAsync(fixture);
        var compactor = fixture.Owner.Compactor;
        Assert.True((await compactor.PruneToolsManuallyAsync()).Committed);
        await compactor.DrainAsync();
        Assert.Equal(expected, fixture.Planner.Requests);
        Assert.False((await compactor.PruneToolsManuallyAsync()).Committed);
        await compactor.DrainAsync();
        Assert.Equal(expected, fixture.Planner.Requests);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Manual_pruning_preserves_existing_compaction_pre_and_post_rename_truth(
        bool renamed
    )
    {
        await using var fixture = await CompactFixture.CreateAsync();
        await SeedManualPruningAsync(fixture);
        var original = fixture.Owner.Entry.Snapshot();
        fixture.FailingStage = renamed
            ? AtomicJsonWriteStage.AfterRenameBeforeDirectorySync
            : AtomicJsonWriteStage.BeforeRename;
        await Assert.ThrowsAnyAsync<IOException>(() =>
            fixture.Owner.Compactor.PruneToolsManuallyAsync()
        );

        var live = fixture.Owner.Entry.Snapshot();
        var loaded = await fixture.Store.LoadAsync("s");
        Assert.Equal(renamed ? 1 : 0, live.HistoryVersion);
        Assert.Equal(
            live.History.Select(row => row.ToJsonString()),
            loaded!.History.Select(row => row.ToJsonString())
        );
        Assert.Equal(
            renamed,
            live.History[1].ToJsonString().Contains("historical tool response pruned")
        );
        Assert.Equal(
            original.History.Select(row => row.ToJsonString()),
            fixture.Store.Archive.ReadMessages().Select(row => row.Message.ToJsonString())
        );
        Assert.Equal(0, fixture.Planner.Requests);
    }
}
