using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Postgres.Archive;
using Foxwarm.Hosted.Schema;
using Foxwarm.Hosted.Postgres.Vector;
using Foxwarm.Net;
using Foxwarm.Sessions;
using Foxwarm.Vector;

namespace Foxwarm.Tests.Hosted;

[Collection("Vector native")]
[Trait("Backend", "postgres")]
public sealed class HostedVectorTests
{
    private static VectorService Open(PostgresStorageContext tenant, VectorFixture fixture, EgressPolicy? policy = null) =>
        new(tenant.ScratchRoot, fixture.Configuration(lexical: true), factory: tenant, egress: policy ?? EgressPolicy.Hosted(
            EgressRules.Parse(JsonNode.Parse("""{"allow":{"hosted":["127.0.0.1"]}}"""))));

    private static void Append(PgArchiveStore store, string id, long seq, string text)
    {
        var source = store.ForSession(id);
        source.EnsureBranch();
        var message = VectorFixture.Message(text);
        message["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = seq * 1000 };
        source.WriteMessages([ArchiveMessageRecord.Create(id, id.Split('/')[0], seq, seq * 1000, message)]);
    }

    [Fact]
    public async Task Startup_embedding_in_flight_recovers_when_its_branch_moves_behind_the_cursor()
    {
        await using var fixture = await VectorFixture.CreateAsync();
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        await using var tenant = new PostgresStorageContext(db, fixture.Temp.Path);
        var archive = (PgArchiveStore)tenant.Archive;
        Append(archive, "main/z", 1, "move while embedding");
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Peer.BeforeResponse = async _ => { entered.TrySetResult(); await release.Task; };
        await using var owner = Open(tenant, fixture);
        try
        {
            await owner.StartAsync();
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
            archive.RenameIdentity("main/z", "main/a");
            await owner.RenameAsync("main/z", "main/a").WaitAsync(TimeSpan.FromSeconds(5));
        }
        finally { release.TrySetResult(); }
        await owner.WaitForStartupAsync();
        await VectorStorageTests.UntilAsync(() => db.Read(tx => tx.Scalar("SELECT raw_seq FROM vector_checkpoints WHERE session_id='main/a' AND lane='dense'")) is 1L);
        Assert.Equal(1L, VectorRuntime.Integer((await owner.StatusAsync("main/a"))["lastIndexedSeq"]));
    }

    [Fact]
    public async Task Repeated_literal_in_a_short_source_ranks_above_single_mentions_in_long_sources()
    {
        await using var fixture = await VectorFixture.CreateAsync();
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        await using var tenant = new PostgresStorageContext(db, fixture.Temp.Path);
        var archive = (PgArchiveStore)tenant.Archive;
        foreach (var id in new[] { "main/a", "main/b" })
            Append(archive, id, 1, "harbor " + string.Join(' ', Enumerable.Repeat("filler", 40)));
        Append(archive, "main/z", 1, string.Join(' ', Enumerable.Repeat("harbor", 8)));
        await using var owner = Open(tenant, fixture);
        await owner.StartAsync();
        await owner.WaitForStartupAsync();
        var page = await owner.SearchAsync("harbor", 2);
        var strong = Assert.Single(page.Hits, hit => (string?)hit["session_id"] == "main/z");
        Assert.Equal(0, VectorRuntime.Integer(strong["lexical_rank"]));
    }

    [Fact]
    public async Task Ordinary_appends_share_a_non_sliding_deadline_and_token_threshold_flushes_early()
    {
        await using var fixture = await VectorFixture.CreateAsync();
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        var archive = new PgArchiveStore(db);
        var clock = new ManualWsClock();
        await using var owner = new PgVectorOwner(db, archive, fixture.Configuration(), VectorRuntime.EmbeddingsClient(), null, clock);
        await owner.StartAsync(default);
        await owner.WaitForStartupAsync();
        const string id = "main/deferred";
        Append(archive, id, 1, "first");
        owner.Schedule(id, 1, 4, 0);
        clock.Advance(TimeSpan.FromMinutes(4));
        Append(archive, id, 2, "second");
        owner.Schedule(id, 2, 4, 0);
        Assert.Equal(300_000, VectorRuntime.Integer(owner.Status(id)["maxLatencyDeadline"]));
        Assert.Empty(fixture.Peer.Requests);
        clock.Advance(TimeSpan.FromMinutes(1));
        await VectorStorageTests.UntilAsync(() => VectorRuntime.Integer(owner.Status(id)["lastIndexedSeq"]) == 2);
        Append(archive, id, 3, "third");
        owner.Schedule(id, 3, 8000, 0);
        await VectorStorageTests.UntilAsync(() => VectorRuntime.Integer(owner.Status(id)["lastIndexedSeq"]) == 3);
        Assert.Null(owner.Status(id)["maxLatencyDeadline"]);
    }

    [Fact]
    public async Task English_and_Han_hybrid_recall_match_file_sources_and_remain_tenant_scoped()
    {
        await using var fixture = await VectorFixture.CreateAsync();
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        await using var tenant = new PostgresStorageContext(db, Path.Combine(fixture.Temp.Path, "hosted"));
        await using var hosted = Open(tenant, fixture);
        await using var file = new VectorService(fixture.Data, fixture.Configuration(lexical: true));
        var archive = (PgArchiveStore)tenant.Archive;
        foreach (var (id, text) in new[] { ("main/english", "violet /project/file.cs eclipse"), ("main/han", "orange 東京旅行記録"), ("main/amber", "violet third"), ("other/held", "unrelated") })
        {
            Append(archive, id, 1, text);
            fixture.Append(id, 1, text);
        }
        await hosted.StartAsync(); await hosted.WaitForStartupAsync();
        await file.StartAsync(); await file.WaitForStartupAsync();
        foreach (var (query, id) in new[] { ("violet /project/file.cs", "main/english"), ("orange 東京旅行", "main/han") })
        {
            var scope = new VectorSearchOptions(Agent: "main");
            var expected = await file.SearchAsync(query, 1, scope);
            var actual = await hosted.SearchAsync(query, 1, scope);
            Assert.Equal(id, Assert.Single(actual.Hits)["session_id"]!.GetValue<string>());
            Assert.True(actual.Lexical["used"]!.GetValue<bool>(), actual.Lexical.ToString());
            Assert.Equal(expected.Hits.Select(r => r["source_family"]!.ToString()), actual.Hits.Select(r => r["source_family"]!.ToString()));
            var filePage = await file.SearchAsync(query, 2, scope);
            var pgPage = await hosted.SearchAsync(query, 2, scope);
            Assert.Equal(filePage.Hits.Select(r => r["source_family"]!.ToString()).Order(),
                pgPage.Hits.Select(r => r["source_family"]!.ToString()).Order());
        }
        Assert.Empty((await hosted.SearchAsync("東京旅行", 5, new(StartTime: 2000))).Hits);
        await using var other = new PostgresStorageContext(new TenantDb(database.OpenApp(), db.TenantId + 1, 1), Path.Combine(fixture.Temp.Path, "other"));
        await using var isolated = Open(other, fixture);
        await isolated.StartAsync(); await isolated.WaitForStartupAsync();
        Assert.Empty((await isolated.SearchAsync("violet", 10)).Hits);
        Assert.False(Directory.Exists(Path.Combine(tenant.ScratchRoot, "state", "db")));
    }

    [Fact]
    public async Task Failed_embedding_resumes_from_committed_progress_after_rename_and_takeover()
    {
        await using var fixture = await VectorFixture.CreateAsync();
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        await using var tenant = new PostgresStorageContext(db, fixture.Temp.Path);
        var store = (PgArchiveStore)tenant.Archive;
        const string id = "main/old", moved = "other/new";
        Append(store, id, 1, "violet first");
        await using (var owner = Open(tenant, fixture))
        {
            await owner.StartAsync(); await owner.WaitForStartupAsync();
            Assert.Equal(1, VectorRuntime.Integer((await owner.StatusAsync(id))["lastIndexedSeq"]));
            Append(store, id, 2, "orange next");
            store.ForSession(id).WriteBlocks([fixture.Block(id)]);
            fixture.Peer.Fail = true;
            Assert.Equal("VECTOR_OPERATION_FAILED", (await Assert.ThrowsAsync<VectorUnavailableException>(() => owner.ForceAsync(id, 2, 1))).Code);
            Assert.Equal(1, VectorRuntime.Integer((await owner.StatusAsync(id))["lastIndexedSeq"]));
            store.RenameIdentity(id, moved);
            await owner.RenameAsync(id, moved);
            Assert.Equal(1, VectorRuntime.Integer((await owner.StatusAsync(moved))["lastIndexedSeq"]));
        }
        fixture.Peer.Fail = false;
        await using var successor = new PostgresStorageContext(new TenantDb(database.OpenApp(), db.TenantId, await database.TakeLeaseAsync(db.TenantId)), fixture.Temp.Path);
        await using var reopened = Open(successor, fixture);
        await reopened.StartAsync(); await reopened.WaitForStartupAsync();
        Assert.Equal(2, VectorRuntime.Integer((await reopened.StatusAsync(moved))["lastIndexedSeq"]));
        Assert.Empty((await reopened.SearchAsync("violet", 5, new(SessionIds: [id]))).Hits);
        var hits = (await reopened.SearchAsync("violet", 10, new(SessionIds: [moved]))).Hits;
        Assert.Empty((await reopened.SearchAsync("violet", 10, new(Agent: "main"))).Hits);
        Assert.NotEmpty((await reopened.SearchAsync("violet", 10, new(Agent: "other"))).Hits);
        Assert.Contains(hits, row => row["source_family"]!.ToString() == moved + ":block:1");
        Assert.Equal(1L, db.Read(tx => (long)tx.Scalar("SELECT count(*) FROM vector_documents WHERE lane='dense' AND memory_kind='fact' AND session_id=$1", moved)!));
    }

    [Fact]
    public async Task Disabled_unready_and_egress_denied_use_the_facade_boundaries()
    {
        await using var fixture = await VectorFixture.CreateAsync();
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        await using var tenant = new PostgresStorageContext(db, fixture.Temp.Path);
        tenant.PlatformVector = PlatformVectorSettings.Read(new JsonObject { ["baseUrl"] = fixture.Peer.BaseUrl });
        await using var disabled = new VectorService(tenant.ScratchRoot, tenant.CaptureConfiguration(new() { ["vector"] = false }), factory: tenant, egress: EgressPolicy.Hosted());
        await disabled.StartAsync();
        Assert.Equal("VECTOR_DISABLED", (await Assert.ThrowsAsync<VectorUnavailableException>(() => disabled.SearchAsync("test", 1))).Code);
        // Even the exact same endpoint in tenant YAML cannot select the deployment client.
        var own = tenant.CaptureConfiguration(new() { ["vector"] = new JsonObject { ["baseUrl"] = fixture.Peer.BaseUrl } });
        await using var enabled = new VectorService(tenant.ScratchRoot, own, factory: tenant, egress: EgressPolicy.Hosted());
        Assert.Equal("VECTOR_UNAVAILABLE", (await Assert.ThrowsAsync<VectorUnavailableException>(() => enabled.SearchAsync("test", 1))).Code);
        await enabled.StartAsync(); await enabled.WaitForStartupAsync();
        Assert.Equal("VECTOR_OPERATION_FAILED", (await Assert.ThrowsAsync<VectorUnavailableException>(() => enabled.SearchAsync("test", 1))).Code);
        Assert.Empty(fixture.Peer.Requests);
    }

    [Fact]
    public async Task Existing_database_expands_in_place_and_previous_owners_can_read_it()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync(migrated: false);
        var owner = database.OpenOwner();
        // Migration numbers are allocated per track. Pin the pre-Vector set so a later
        // Activity migration cannot enter the old schema without its underlying tables.
        int[] versions =
        [
            1, 2, 3, 4, 5, 6, 7, 100, 200, 300, 301, 302, 400, 401, 500, 501, 600, 601,
            700, 701, 1100, 1101, 1102, 1103, 1200, 1201, 1202, 1203,
        ];
        var previous = versions.Select(version => SchemaMigrator.Embedded.Single(m => m.Version == version)).ToArray();
        await database.ScalarAsync("DROP EXTENSION vector");
        await SchemaMigrator.MigrateAsync(owner, PostgresServer.AppRole, PostgresServer.OperatorRole, PostgresServer.AccountsRole, previous);
        await database.ScalarAsync("CREATE EXTENSION vector WITH SCHEMA public");
        await SchemaMigrator.MigrateAsync(owner, PostgresServer.AppRole, PostgresServer.OperatorRole, PostgresServer.AccountsRole);
        await SchemaMigrator.RequireCompatibleAsync(database.OpenApp());
        await SchemaMigrator.RequireCompatibleAsync(database.OpenApp(), previous);
        await SchemaMigrator.RequireCompatibleAsync(database.OpenApp(), previous.Where(m => m.Version <= 1202).ToArray());
    }

    [Fact]
    public async Task Missing_admin_installed_extension_names_the_prerequisite()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync(migrated: false);
        await database.ScalarAsync("DROP EXTENSION vector");
        var error = await Assert.ThrowsAsync<Npgsql.PostgresException>(() => SchemaMigrator.MigrateAsync(database.OpenOwner(), PostgresServer.AppRole, PostgresServer.OperatorRole, PostgresServer.AccountsRole));
        Assert.Contains("CREATE EXTENSION", error.MessageText);
    }
}
