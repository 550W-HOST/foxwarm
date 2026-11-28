using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Postgres.Archive;
using Foxwarm.Hosted.Schema;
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
        const string id = "main/old", moved = "main/new";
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
        await using var disabled = new VectorService(tenant.ScratchRoot, VectorConfiguration.Capture(null), factory: tenant, egress: EgressPolicy.Hosted());
        await disabled.StartAsync();
        Assert.Equal("VECTOR_DISABLED", (await Assert.ThrowsAsync<VectorUnavailableException>(() => disabled.SearchAsync("test", 1))).Code);
        await using var enabled = Open(tenant, fixture, EgressPolicy.Hosted());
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
        // The released pre-Vector migration set has the Archive without its derived tables.
        var previous = SchemaMigrator.Embedded.Where(m => m.Version <= 1203 && m.Version is not (303 or 900)).ToArray();
        await database.ScalarAsync("DROP EXTENSION vector");
        await SchemaMigrator.MigrateAsync(owner, PostgresServer.AppRole, PostgresServer.OperatorRole, previous);
        await database.ScalarAsync("CREATE EXTENSION vector WITH SCHEMA public");
        await SchemaMigrator.MigrateAsync(owner, PostgresServer.AppRole, PostgresServer.OperatorRole);
        await SchemaMigrator.RequireCompatibleAsync(database.OpenApp(), previous);
        await SchemaMigrator.RequireCompatibleAsync(database.OpenApp(), previous.Where(m => m.Version <= 1202).ToArray());
    }

    [Fact]
    public async Task Missing_admin_installed_extension_names_the_prerequisite()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync(migrated: false);
        await database.ScalarAsync("DROP EXTENSION vector");
        var error = await Assert.ThrowsAsync<Npgsql.PostgresException>(() => SchemaMigrator.MigrateAsync(database.OpenOwner(), PostgresServer.AppRole, PostgresServer.OperatorRole));
        Assert.Contains("CREATE EXTENSION", error.MessageText);
    }
}
