using System.Text.Json.Nodes;
using Foxwarm.Tools;
using Foxwarm.ToolScript;

namespace Foxwarm.Tests;

public sealed class ToolScriptRetentionTests
{
    private static JsonObject Record(string id, string status, long time, string owner = "owner") =>
        new()
        {
            ["runId"] = id, ["ownerSessionId"] = owner, ["status"] = status,
            ["updatedAt"] = 1000 - time,
            [status == "cancelled" ? "cancelledAt" : "completedAt"] = time,
        };

    [Fact, Trait("Backend", "neutral")]
    public async Task Sweep_rechecks_under_lane_and_keeps_active_runs_and_live_grants()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var store = f.Manager.ToolScript.Store;
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        foreach (var status in new[] { "completed", "failed", "cancelled", "waiting", "running" })
            await store.WriteAsync(Record(status, status, now), default);
        await store.WriteAsync(Record("recent", "completed", now + 1), default);
        await store.WriteAsync(Record("pending-ack", "completed", now), default);
        await store.WriteAsync(Record("changed", "completed", now), default);
        var caller = new SkillRunRequester("main", "requester");
        foreach (var (id, status, deadline) in new[]
        {
            ("expired", "waiting", now), ("live", "waiting", now + 1),
            ("running", "running", now), ("done", "failed", now + 1),
        })
        {
            var record = Record("tsr_grant_" + id, status, now);
            record["skillRunGrant"] = new JsonObject { ["requester"] = caller.ToJson(), ["deadlineAt"] = deadline };
            await store.WriteAsync(record, default);
        }
        Task sweep;
        using (await store.AcquireAsync("changed", default))
        {
            sweep = store.SweepAsync(now, default, new HashSet<string> { "pending-ack" });
            await store.WriteAsync(Record("changed", "waiting", now), default);
        }
        await sweep;
        foreach (var gone in new[] { "completed", "failed", "cancelled", "tsr_grant_expired", "tsr_grant_done" })
            Assert.False(store.Exists(gone), gone);
        foreach (var kept in new[] { "recent", "changed", "waiting", "running", "tsr_grant_running", "tsr_grant_live" })
            Assert.True(store.Exists(kept), kept);
        Assert.True(store.Exists("pending-ack"));
        await store.SweepAsync(now, default);
        Assert.False(store.Exists("pending-ack"));
        var list = await store.ListAsync("requester", 10, "waiting", now, default, caller);
        Assert.Equal("tsr_grant_live", (string?)Assert.Single(list)["runId"]);
    }

    [Fact]
    public async Task Rebuild_serves_partial_lists_and_resumes_with_recent_runs_first()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var store = Assert.IsType<ToolScriptRunStore>(f.Manager.ToolScript.Store);
        await store.SweepAsync(0, default);
        File.Delete(store.IndexPath);
        Directory.CreateDirectory(Path.GetDirectoryName(store.PathFor("old"))!);
        for (var i = 1; i <= 65; ++i)
        {
            var id = $"tsr_{i}_job";
            await File.WriteAllTextAsync(store.PathFor(id), Record(id, "completed", i, f.Owner.Id).ToJsonString());
        }
        using var stop = new CancellationTokenSource();
        using (await store.AcquireAsync("tsr_1_job", default))
        {
            var building = store.SweepAsync(1, stop.Token);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            while ((await store.ListAsync(f.Owner.Id, 1, null, 0, timeout.Token)).Count == 0)
                await Task.Delay(20, timeout.Token);
            var partial = await f.Call("list_toolscript_runs", new() { ["limit"] = 100 });
            Assert.NotNull(partial["notice"]);
            Assert.Equal(64, partial["runs"]!.AsArray().Count);
            stop.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => building);
        }
        var reopened = new ToolScriptRunStore(f.Data);
        using (File.Open(store.PathFor("tsr_65_job"), FileMode.Open, FileAccess.Read, FileShare.None))
            await reopened.SweepAsync(1, default);
        Assert.False(reopened.IsIndexing);
        Assert.False(reopened.Exists("tsr_1_job"));
        Assert.Equal(64, (await reopened.ListAsync(f.Owner.Id, 100, null, 0, default)).Count);
    }

    [Fact]
    public async Task Warm_list_only_reads_the_selected_record_and_reconciliation_repairs_offline_changes()
    {
        using var temp = new TempDirectory();
        var store = new ToolScriptRunStore(temp.Path);
        await store.WriteAsync(Record("older", "completed", 20), default);
        await store.WriteAsync(Record("first", "completed", 10), default);
        await store.WriteAsync(Record("other", "failed", 1, "someone"), default);
        await store.SweepAsync(0, default);
        var reopened = new ToolScriptRunStore(temp.Path);
        using (File.Open(store.PathFor("older"), FileMode.Open, FileAccess.Read, FileShare.None))
        using (File.Open(store.PathFor("other"), FileMode.Open, FileAccess.Read, FileShare.None))
        {
            var list = await reopened.ListAsync("owner", 1, null, 0, default);
            Assert.Equal("first", (string?)Assert.Single(list)["runId"]);
            await reopened.SweepAsync(0, default);
        }
        await store.WriteAsync(Record("first", "waiting", 10), default);
        File.Delete(store.PathFor("older"));
        await File.WriteAllTextAsync(store.PathFor("first"), Record("first", "waiting", 1, "someone").ToJsonString());
        await File.WriteAllTextAsync(store.PathFor("new"), Record("new", "failed", 1).ToJsonString());
        reopened = new ToolScriptRunStore(temp.Path);
        Assert.Empty(await reopened.ListAsync("owner", 10, null, 0, default));
        await reopened.SweepAsync(30, default);
        Assert.True(store.Exists("first"));
        Assert.False(store.Exists("new"));
        Assert.Single(await reopened.ListAsync("someone", 10, "waiting", 0, default));
        await File.WriteAllTextAsync(store.IndexPath, "broken cache");
        reopened = new ToolScriptRunStore(temp.Path);
        Assert.Empty(await reopened.ListAsync("someone", 10, null, 0, default));
        Assert.True(reopened.IsIndexing);
        await reopened.SweepAsync(0, default);
        Assert.False(reopened.IsIndexing);
        Assert.Single(await reopened.ListAsync("someone", 10, null, 0, default));
    }
}
