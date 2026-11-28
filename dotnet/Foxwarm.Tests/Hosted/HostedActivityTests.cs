using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Postgres.Archive;
using Foxwarm.Sessions;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class HostedActivityTests
{
    internal static ArchiveMessageRecord Tool(int seq, bool legacy = false)
    {
        var message = Fixture.Message(seq, "", 1000);
        message["role"] = "tool";
        message["parts"] = JsonNode.Parse("""
            [{"functionResponse":{"tool_use_id":"call","name":"exec","response":{"ok":true},"__meta":{"target":{"name":"exec","node":"worker","summary":"build"},"initiator":{"kind":"user","seq":1}}}}]
            """);
        if (legacy) message["parts"]![0]!["functionResponse"]!.AsObject().Remove("__meta");
        return ArchiveMessageRecord.Create(Fixture.SessionId, "c1", seq, 1000, message);
    }

    [Fact]
    public async Task Live_page_survives_rename_and_tracks_exact_compensation()
    {
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        var archive = new PgArchiveStore(db);
        var session = archive.ForSession(Fixture.SessionId);
        var notices = new List<bool>();
        archive.ActivityCommitted += notices.Add;
        session.WriteMessages([Tool(2), Tool(3)]);
        Assert.Equal([false], notices);
        var query = new ActivityQuery(Node: "worker", Kind: "exec", Text: "BUILD");
        var first = Assert.Single(archive.ReadActivity(query, 1));
        Assert.Equal(3L, first.Row["seq"]!.GetValue<long>());
        var second = Assert.Single(archive.ReadActivity(query with { BeforeKey = first.Key, BeforeTime = first.Time }, 1));
        Assert.Equal(2L, second.Row["seq"]!.GetValue<long>());
        session.RollbackInsertedMessages([Tool(2)]);
        archive.RenameIdentity(Fixture.SessionId, "other/moved");
        var moved = Assert.Single(archive.ReadActivity(new(Sessions: ["other/moved"]), 10));
        Assert.Equal("c1", moved.Row["agent"]!.GetValue<string>());
        await archive.RecordDirectEffectAsync(new ToolEffectRow("other/moved", 0, 0, 0, "other", first.Time, 1.5,
            "timer-script", "write", "node", null, "worker", null, "ok", null, null, null, null, "write note",
            null, "timer", "tick", null, "run", null));
        var direct = Assert.Single(archive.ReadActivity(new(Origin: "timer-script", BeforeTime: moved.Time, BeforeKey: moved.Key), 1));
        Assert.StartsWith("d:", direct.Key);
        Assert.Equal("tick", direct.Row["initiator"]!["id"]!.GetValue<string>());
        Assert.True(archive.ActivityCoverage()["complete"]!.GetValue<bool>());
        Assert.Empty(new PgArchiveStore(new TenantDb(database.OpenApp(), db.TenantId + 1, 1)).ReadActivity(new(), 100));
    }

    [Fact]
    public async Task Failed_live_projection_commits_archive_and_resumes_after_owner_change()
    {
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        var archive = new PgArchiveStore(db);
        await database.ScalarAsync("ALTER TABLE archive_tool_effects ADD CHECK (tool <> 'exec')");
        archive.ForSession(Fixture.SessionId).WriteMessages([Fixture.Record(1, "input", 1000), Tool(2), Tool(3, legacy: true)]);
        Assert.False(archive.ActivityCoverage()["complete"]!.GetValue<bool>());
        Assert.Equal(3, archive.ForSession(Fixture.SessionId).ReadMessages().Count);
        await database.ScalarAsync("ALTER TABLE archive_tool_effects DROP CONSTRAINT archive_tool_effects_tool_check");
        using var stop = new CancellationTokenSource();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => archive.BackfillActivityAsync(1, stop.Cancel, stop.Token));
        Assert.Single(archive.ReadActivity(new(), 10));
        var epoch = await database.TakeLeaseAsync(db.TenantId);
        await Assert.ThrowsAsync<TenantFencedException>(() => archive.BackfillActivityAsync(1, () => { }, default));
        var reopened = new PgArchiveStore(new TenantDb(database.OpenApp(), db.TenantId, epoch));
        await reopened.BackfillActivityAsync(1, () => { }, default);
        var rows = reopened.ReadActivity(new(), 10);
        Assert.Equal(2, rows.Count);
        Assert.All(rows, row => Assert.Equal("user", row.Row["initiator"]!["kind"]!.GetValue<string>()));
        Assert.True(reopened.ActivityCoverage()["complete"]!.GetValue<bool>());
    }
}
