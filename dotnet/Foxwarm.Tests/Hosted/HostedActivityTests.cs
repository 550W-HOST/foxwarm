using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Postgres.Archive;
using Foxwarm.Sessions;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class HostedActivityTests
{
    internal static ArchiveMessageRecord Tool(int seq, bool legacy = false, string summary = "build")
    {
        var message = Fixture.Message(seq, "", 1000);
        message["role"] = "tool";
        message["parts"] = JsonNode.Parse("""
            [{"functionResponse":{"tool_use_id":"call","name":"exec","response":{"ok":true},"__meta":{"target":{"name":"exec","node":"worker","summary":"build"},"initiator":{"kind":"user","seq":1}}}}]
            """);
        message["parts"]![0]!["functionResponse"]!["__meta"]!["target"]!["summary"] = summary;
        if (legacy) message["parts"]![0]!["functionResponse"]!.AsObject().Remove("__meta");
        return ArchiveMessageRecord.Create(Fixture.SessionId, "c1", seq, 1000, message);
    }

    [Fact]
    public async Task Projection_replaces_embedded_nuls_in_previews_only_and_recovers_after_a_bad_source()
    {
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        var archive = new PgArchiveStore(db);
        var session = archive.ForSession(Fixture.SessionId);
        session.WriteMessages([Tool(2, summary: "before\0after"), Tool(3)]);
        Assert.Equal(2, archive.ReadActivity(new(), 10).Count);
        var message = Assert.Single(session.ReadMessagesRange(2, 2));
        Assert.Equal("before\0after", message.Message["parts"]![0]!["functionResponse"]!["__meta"]!["target"]!["summary"]!.GetValue<string>());
        db.Write(tx => tx.Execute("DELETE FROM archive_effects_metadata"));
        // One failed projection leaves its source available for later repair, but the
        // valid following source commits even when selected in the same batch.
        await database.ScalarAsync("ALTER TABLE archive_tool_effects ADD CHECK (seq<>2)");
        await archive.BackfillActivityAsync(10, () => { }, default).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(3L, Assert.Single(archive.ReadActivity(new(), 10)).Row["seq"]!.GetValue<long>());
        Assert.False(archive.ActivityCoverage()["complete"]!.GetValue<bool>());
        await database.ScalarAsync("ALTER TABLE archive_tool_effects DROP CONSTRAINT archive_tool_effects_seq_check");
        await archive.BackfillActivityAsync(10, () => { }, default);
        Assert.Single(archive.ReadActivity(new(Text: "before\uFFFDafter"), 10));
        Assert.True(archive.ActivityCoverage()["complete"]!.GetValue<bool>());
    }

    [Fact]
    public async Task File_effects_read_newest_first_across_Sessions_from_the_group_index()
    {
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        var archive = new PgArchiveStore(db);
        const string other = "main/other";
        archive.ForSession(Fixture.SessionId).WriteMessages([Tool(2)]);
        archive.ForSession(other).WriteMessages([ArchiveMessageRecord.Create(other, "c1", 2, 1000, Tool(2).Message)]);
        // Two Sessions with 10,000 calls each at tied times, one in ten an edit.
        db.Write(tx => tx.Execute("""
            INSERT INTO archive_tool_effects (session_id,seq,part,sub,started_at,origin,tool,outcome,refs)
            SELECT id,2,s,n,n/3,'model',CASE WHEN n%10=0 THEN 'edit' ELSE 'exec' END,'ok','{"paths":["/f"]}'
            FROM unnest($1::text[]) id, generate_series(1,20) s, generate_series(1,500) n
            """, (object)new[] { Fixture.SessionId, other }));
        await database.ScalarAsync("ANALYZE archive_tool_effects");
        var group = ArchiveToolEffects.FileGroups[0];
        var rows = new List<(long At, string Session, int Part, int Sub)>();
        archive.ReadFileEffects([Fixture.SessionId, other, "none"], group.Tools, reader =>
        {
            rows.Add((reader.GetInt64(2), reader.GetString(0), reader.GetInt32(7), reader.GetInt32(8)));
            return true;
        });
        // Every batch continues where the last one ended: all rows once, in order.
        Assert.Equal(2000, rows.Count);
        Assert.Equal(rows.Distinct().OrderByDescending(row => row.At).ThenByDescending(row => row.Session, StringComparer.Ordinal).ThenByDescending(row => row.Part).ThenByDescending(row => row.Sub), rows);
        // A period leaves one row for all calls that name the same files, with the latest time.
        var period = new List<(long At, string Refs)>();
        archive.ReadPeriodFiles([Fixture.SessionId, other, "none"], group.Tools, 10, 100, reader => period.Add((reader.GetInt64(2), reader.GetString(5))));
        Assert.Equal([(100L, "{\"paths\":[\"/f\"]}")], period);
        archive.ReadPeriodFiles([other], group.Tools, 200, 900, _ => Assert.Fail("outside the period"));
        // One Session's rows in a sequence range, for a Conversation page.
        var turn = new List<long>();
        archive.ReadTurnEffects(Fixture.SessionId, 2, 2, ["edit"], reader => turn.Add(reader.GetInt64(1)));
        Assert.Equal(1000, turn.Count);
        archive.ReadTurnEffects(Fixture.SessionId, 3, 9, ["edit"], _ => Assert.Fail("outside the range"));
        foreach (var later in new[] { false, true })
        {
            var plan = db.Read(tx =>
            {
                object?[] values = [new[] { Fixture.SessionId, other, "none" }, 8];
                using var command = tx.Command("EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) " + PgArchiveStore.FileEffectsSql(group, later),
                    later ? [.. values, 100L, 2L, Fixture.SessionId, 5, 300] : values);
                using var reader = command.ExecuteReader();
                var lines = new List<string>();
                while (reader.Read())
                    lines.Add(reader.GetString(0));
                return string.Join('\n', lines);
            });
            Assert.Contains("archive_tool_effects_files_changed", plan);
            Assert.DoesNotContain("Seq Scan on archive_tool_effects", plan);
            Assert.DoesNotContain("archive_tool_effects_time", plan);
        }
    }

    [Fact]
    public async Task Backfill_replaces_older_projection_checkpoints_and_keeps_one_row_per_effect()
    {
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        var archive = new PgArchiveStore(db);
        archive.ForSession(Fixture.SessionId).WriteMessages([Tool(2), Tool(3)]);
        db.Write(tx =>
        {
            tx.Execute("DELETE FROM archive_effects_metadata WHERE seq=2");
            // An older owner omits the version and writes its derived row under the same key.
            tx.Execute("INSERT INTO archive_effects_metadata (session_id,seq) VALUES ($1,2)", Fixture.SessionId);
            return tx.Execute("""
                INSERT INTO archive_tool_effects (session_id,seq,part,sub,started_at,origin,tool,outcome)
                VALUES ($1,2,0,0,1000,'model','old','ok')
                """, Fixture.SessionId);
        });
        Assert.False(archive.ActivityCoverage()["complete"]!.GetValue<bool>());
        await archive.BackfillActivityAsync(1, () => { }, default);
        Assert.True(archive.ActivityCoverage()["complete"]!.GetValue<bool>());
        Assert.Equal(2, archive.ReadActivity(new(Tool: "exec"), 10).Count);
        Assert.Empty(archive.ReadActivity(new(Tool: "old"), 10));
    }

    [Fact]
    public async Task Backfill_revisits_sources_moved_behind_its_cursor()
    {
        var (database, db) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        var archive = new PgArchiveStore(db);
        archive.ForSession(Fixture.SessionId).WriteMessages([Tool(2, legacy: true), Tool(3, legacy: true)]);
        var moved = false;
        await archive.BackfillActivityAsync(1, () =>
        {
            if (moved) return;
            archive.RenameIdentity(Fixture.SessionId, "a/moved");
            moved = true;
        }, default);
        Assert.Equal(2, archive.ReadActivity(new(Sessions: ["a/moved"]), 10).Count);
        Assert.True(archive.ActivityCoverage()["complete"]!.GetValue<bool>());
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
