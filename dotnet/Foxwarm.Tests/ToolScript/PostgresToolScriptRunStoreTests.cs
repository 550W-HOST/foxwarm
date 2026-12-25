using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Tests.Hosted;
using Foxwarm.ToolScript;

namespace Foxwarm.Tests;

[Trait("Backend", "postgres")]
public sealed class PostgresToolScriptRunStoreTests
{
    [Fact]
    public async Task Reopened_store_lists_by_owner_status_update_time_and_byte_order_ties()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        using var scratch = new TempDirectory();
        var id = await database.TenantIdAsync();
        var epoch = await database.TakeLeaseAsync(id);
        var tenant = new TenantDb(database.OpenApp(), id, epoch);
        var store = new PostgresStorageContext(tenant, scratch.Path).ToolScriptRuns;
        Assert.False(store.Exists("newest"));
        Assert.Null(await store.ReadAsync("newest", default));
        await store.WriteAsync(Record("\U00010000", 10), default);
        await store.WriteAsync(Record("\uE000", 10), default);
        await store.WriteAsync(Record("newest", 11, "waiting"), default);
        await store.WriteAsync(Record("other", 12, owner: "other"), default);
        var replacement = Record("newest", 13, "waiting");
        replacement["stdout"] = new string('é', 131072) + "🦊\0";
        await store.WriteAsync(replacement, default);
        tenant.Write(tx => tx.Execute(
            """
            INSERT INTO toolscript_runs (run_id, owner, status, updated_at, record)
            VALUES ('unreadable', 'owner', 'completed', 14, $1)
            """,
            "{unreadable"u8.ToArray()
        ));

        var reopened = new PostgresStorageContext(tenant, scratch.Path).ToolScriptRuns;
        Assert.True(reopened.Exists("newest"));
        Assert.True(JsonNode.DeepEquals(replacement, await reopened.ReadAsync("newest", default)));
        Assert.Equal(new[] { "newest", "\uE000", "\U00010000" }, await List(reopened, null, 3));
        Assert.Equal(new[] { "\uE000" }, await List(reopened, "completed", 1));
        Assert.Equal(new[] { "newest" }, await List(reopened, "waiting", 10));
    }

    [Fact]
    public async Task Grants_list_for_the_requester_and_runner_and_expire_before_paging()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        using var scratch = new TempDirectory();
        var id = await database.TenantIdAsync();
        var tenant = new TenantDb(database.OpenApp(), id, await database.TakeLeaseAsync(id));
        var store = new PostgresStorageContext(tenant, scratch.Path).ToolScriptRuns;
        var caller = new Foxwarm.Tools.SkillRunRequester("main", "requester");
        await store.WriteAsync(Record("regular", 5, "waiting", "requester"), default);
        var run = Record("tsr_grant_test", 10, "waiting", "runner");
        run["skillRunGrant"] = new JsonObject { ["requester"] = caller.ToJson(), ["deadlineAt"] = 100 };
        await store.WriteAsync(run, default);
        Assert.True(store.Exists("tsr_grant_test"));
        Assert.True(JsonNode.DeepEquals(run, await store.ReadAsync("tsr_grant_test", default)));
        // Pre-grant readers look up raw IDs and list by execution owner. Neither query
        // may hand an older dispatcher a snapshot it could resume as an ordinary run.
        Assert.Null(tenant.Read(tx => tx.Scalar("SELECT 1 FROM toolscript_runs WHERE run_id='tsr_grant_test' OR owner='runner'")));
        Assert.Throws<InvalidDataException>(() => ToolScriptRunLanes.ValidateId("grants/tsr_grant_test"));
        async Task<string?> First(string owner, string status, long at) => (string?)
            (await store.ListAsync(owner, 1, status, at, default, caller with { Session = owner })).SingleOrDefault()?["runId"];
        Assert.Equal("tsr_grant_test", await First("requester", "waiting", 99));
        Assert.Equal("regular", await First("requester", "waiting", 100));
        Assert.Equal("tsr_grant_test", await First("requester", "cancelled", 100));
        Assert.Equal("tsr_grant_test", await First("runner", "cancelled", 100));
        Assert.Null(await First("other", "cancelled", 100));
        await store.WriteAsync(Record("tsr_ordinary", 10, "waiting", "requester"), default);
        Assert.Equal("tsr_grant_test", await First("requester", "waiting", 99));
        await store.WriteAsync(Record("tsr_100", 10, "waiting", "requester"), default);
        Assert.Equal("tsr_100", await First("requester", "waiting", 99));
    }

    [Fact]
    public async Task Sweep_backfills_legacy_completion_times_and_is_fenced()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        using var scratch = new TempDirectory();
        var id = await database.TenantIdAsync();
        var epoch = await database.TakeLeaseAsync(id);
        var tenant = new TenantDb(database.OpenApp(), id, epoch);
        var store = new PostgresStorageContext(tenant, scratch.Path).ToolScriptRuns;
        var record = Record("old", 1);
        record["completedAt"] = 50;
        await store.WriteAsync(record, default);
        await store.WriteAsync(Record("unknown", 1), default);
        await store.WriteAsync(Record("legacy", 49, "failed"), default);
        tenant.Write(tx => tx.Execute("UPDATE toolscript_runs SET finished_at=NULL"));
        await store.SweepAsync(49, default);
        Assert.False(store.Exists("legacy"));
        Assert.Equal(50d, tenant.Read(tx => tx.Scalar("SELECT finished_at FROM toolscript_runs WHERE run_id='old'")));
        Assert.Equal(double.PositiveInfinity, tenant.Read(tx => tx.Scalar("SELECT finished_at FROM toolscript_runs WHERE run_id='unknown'")));
        var next = await database.TakeLeaseAsync(id, "new-owner");
        await Assert.ThrowsAsync<TenantFencedException>(() => store.SweepAsync(50, default));
        var current = new PostgresStorageContext(new TenantDb(database.OpenApp(), id, next), scratch.Path);
        Assert.True(current.ToolScriptRuns.Exists("old"));
    }

    [Fact]
    public async Task Fenced_inserts_and_replacements_preserve_the_committed_run()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        using var scratch = new TempDirectory();
        var id = await database.TenantIdAsync();
        var epoch = await database.TakeLeaseAsync(id);
        var pool = database.OpenApp();
        var store = new PostgresStorageContext(new TenantDb(pool, id, epoch), scratch.Path).ToolScriptRuns;
        var saved = Record("existing", 1, "waiting");
        await store.WriteAsync(saved, default);
        var nextEpoch = await database.TakeLeaseAsync(id, "next");
        await Assert.ThrowsAsync<TenantFencedException>(() => store.WriteAsync(Record("existing", 2), default));
        await Assert.ThrowsAsync<TenantFencedException>(() => store.WriteAsync(Record("new", 2), default));
        var current = new PostgresStorageContext(new TenantDb(pool, id, nextEpoch), scratch.Path).ToolScriptRuns;
        Assert.False(current.Exists("new"));
        Assert.True(JsonNode.DeepEquals(saved, await current.ReadAsync("existing", default)));
    }

    private static async Task<string[]> List(IToolScriptRunStore store, string? status, int limit) =>
        (await store.ListAsync("owner", limit, status, 0, default)).Select(row => (string)row["runId"]!).ToArray();

    private static JsonObject Record(string runId, long updatedAt, string status = "completed", string owner = "owner") =>
        new() { ["runId"] = runId, ["updatedAt"] = updatedAt, ["status"] = status, ["ownerSessionId"] = owner };
}
