using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ParallelToolCommitTests
{
    private static JsonObject Assistant(string id) => new()
    {
        ["role"] = "model",
        ["parts"] = new JsonArray(new JsonObject
        {
            ["functionCall"] = new JsonObject
            {
                ["name"] = "write", ["id"] = id, ["args"] = new JsonObject { ["content"] = "test" },
            },
        }),
    };

    private static JsonObject Result(string id) => new()
    {
        ["role"] = "tool",
        ["parts"] = new JsonArray(new JsonObject
        {
            ["functionResponse"] = new JsonObject
            {
                ["name"] = "write", ["tool_use_id"] = id, ["response"] = new JsonObject { ["ok"] = true },
            },
        }),
    };

    [Fact]
    public async Task Overlap_and_crash_publish_each_pair_once_in_completion_order()
    {
        using var directory = new TempDirectory();
        const string id = "agent/main";
        var store = new PersistentSessionAuthorityStore(directory.Path, id, "agent");
        var entry = new SessionRegistry(store, new FakeChatService()).Add(id);
        var usage = new JsonObject { ["inputTokens"] = 12 };
        await entry.SaveLane.BeginThreadToolsAsync("ordinary", Assistant("a"), usage);
        await entry.SaveLane.BeginThreadToolsAsync("fast", Assistant("b"), usage);
        Assert.Empty((await store.LoadAsync(id))!.History);
        await entry.SaveLane.FinishThreadToolsAsync("fast", Result("b"), () => 500L);
        var persisted = (await store.LoadAsync(id))!;
        Assert.Equal(2, persisted.History.Count);
        var reopened = new SessionRegistry(store, new FakeChatService()).Add(id, persisted);
        await reopened.SaveLane.RecoverThreadToolsAsync();
        await reopened.SaveLane.RecoverThreadToolsAsync();
        var settled = (await store.LoadAsync(id))!;
        var rows = settled.History.Materialize();
        Assert.Equal([1L, 2L, 3L, 4L], settled.History.Select(row => row.Sequence!.Value));
        Assert.Equal("b", rows[0]["parts"]![0]!["functionCall"]!["id"]!.ToString());
        Assert.Equal("b", rows[1]["parts"]![0]!["functionResponse"]!["tool_use_id"]!.ToString());
        Assert.Equal("a", rows[2]["parts"]![0]!["functionCall"]!["id"]!.ToString());
        var interrupted = rows[3]["parts"]![0]!["functionResponse"]!;
        Assert.Equal("a", interrupted["tool_use_id"]!.ToString());
        Assert.Equal("tool_execution_interrupted", ToolFailure.Code(interrupted["response"]));
        Assert.False(settled.AuthorityEnvelope.ContainsKey(SessionSaveLane.PendingTools));
        Assert.Equal(24, settled.AuthorityEnvelope["stats"]!["totalInputTokens"]!.GetValue<int>());
        Assert.Equal(4, store.Archive.ReadMessages().Count);
    }

    [Fact]
    public async Task A_postcommit_error_does_not_recover_the_same_batch_again()
    {
        var store = new InMemorySessionAuthorityStore();
        var entry = new SessionRegistry(store, new FakeChatService()).Add("agent/main");
        await entry.SaveLane.BeginThreadToolsAsync("ordinary", Assistant("a"), null);
        store.Fail("agent/main", new AuthorityCommittedException("projection", new IOException()));
        await Assert.ThrowsAsync<AuthorityCommittedException>(() =>
            entry.SaveLane.FinishThreadToolsAsync("ordinary", Result("a"), () => 500L));
        await entry.SaveLane.RecoverThreadToolsAsync();
        Assert.Equal(2, entry.Snapshot().History.Count);
        Assert.False(entry.Snapshot().AuthorityEnvelope.ContainsKey(SessionSaveLane.PendingTools));
    }

    [Fact]
    public async Task Failed_writes_never_publish_a_half_exchange()
    {
        var store = new InMemorySessionAuthorityStore();
        var entry = new SessionRegistry(store, new FakeChatService()).Add("agent/main");
        var lane = entry.SaveLane;
        store.Fail("agent/main", new IOException("start failed"));
        await Assert.ThrowsAsync<IOException>(() => lane.BeginThreadToolsAsync("fast", Assistant("a"), null));
        Assert.False(entry.Snapshot().AuthorityEnvelope.ContainsKey(SessionSaveLane.PendingTools));
        store.ClearFailure("agent/main");
        await lane.BeginThreadToolsAsync("fast", Assistant("a"), null);
        store.Fail("agent/main", new IOException("finish failed"));
        await Assert.ThrowsAsync<IOException>(() =>
            lane.FinishThreadToolsAsync("fast", Result("a"), () => 500L));
        Assert.Empty(entry.Snapshot().History);
        Assert.Empty((await store.LoadAsync("agent/main"))!.History);
        store.ClearFailure("agent/main");
        await lane.RecoverThreadToolsAsync();
        Assert.Equal(2, entry.Snapshot().History.Count);
    }
}
