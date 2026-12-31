using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;
using SQLitePCL;

namespace Foxwarm.Tests;

public sealed class SessionCatalogActivityPlanTests
{
    // Every Session-list read with busy or waiting Sessions runs this query under the catalog
    // gate, so it finds its starting rows by ID and its persisted requests, waits and queues through
    // partial indexes, never by reading the whole catalog, whichever of the local lists are empty.
    [Theory]
    [InlineData(1, 0)]
    [InlineData(0, 1)]
    [InlineData(1, 1)]
    [InlineData(0, 0)]
    public void Descendant_activity_never_scans_the_whole_catalog(int busyCount, int waitingCount)
    {
        using var temp = new TempDirectory();
        using var catalog = new SessionCatalog(temp.Path);
        var asking = SessionCatalogTests.Row("asking", 3, "topic");
        asking["meta"]!["questions"] = new JsonObject { ["open"] = 1, ["revision"] = 1 };
        var paused = SessionCatalogTests.Row("paused", 5, "topic");
        paused["meta"]!["wait"] = new JsonObject { ["id"] = "w", ["waitForInput"] = true };
        var queued = SessionCatalogTests.Row("queued", 6, "topic");
        queued["queueLength"] = 1;
        catalog.Upsert([
            paused,
            queued,
            SessionCatalogTests.Row("topic", 1),
            SessionCatalogTests.Row("working", 2, "topic"),
            asking,
            SessionCatalogTests.Row("local", 4, "topic"),
            .. Enumerable
                .Range(0, 200)
                .Select(index => SessionCatalogTests.Row($"other{index}", 10 + index)),
        ]);
        string? sql = null;
        catalog.QueryObserved = (text, _) => sql = text;
        string[] busy = busyCount > 0 ? ["working"] : [];
        string[] waiting = waitingCount > 0 ? ["local"] : [];
        string[] local = ["working", "local"];
        string[] roots = ["topic"];

        var activity = catalog.DescendantActivity(roots, busy, waiting, busy, local, new(0, 10));
        Assert.Equal(new DescendantActivity(busyCount, 1 + waitingCount, 2 + busyCount), activity["topic"]);

        // Run the same statement and count the rows SQLite stepped through in full scans of a
        // table or index: each partial index holds one row, the catalog 206.
        Assert.NotNull(sql);
        using var db = new SqliteConnection(
            $"Data Source={Path.Combine(temp.Path, "state", "catalog.sqlite")};Mode=ReadOnly;Pooling=False"
        );
        db.Open();
        Assert.Equal(raw.SQLITE_OK, raw.sqlite3_prepare_v2(db.Handle, sql, out var statement));
        using (statement)
        {
            raw.sqlite3_bind_int64(statement, raw.sqlite3_bind_parameter_index(statement, "$p0"), 0);
            raw.sqlite3_bind_int64(statement, raw.sqlite3_bind_parameter_index(statement, "$p1"), 10);
            var index = 2;
            foreach (var value in busy.Concat(waiting).Concat(busy).Concat(local).Concat(roots))
                raw.sqlite3_bind_text(
                    statement,
                    raw.sqlite3_bind_parameter_index(statement, "$p" + index++),
                    value
                );
            while (raw.sqlite3_step(statement) == raw.SQLITE_ROW) { }
            var scanned = raw.sqlite3_stmt_status(
                statement,
                raw.SQLITE_STMTSTATUS_FULLSCAN_STEP,
                0
            );
            Assert.True(scanned < 20, $"{scanned} full-scan steps");
        }
    }
}
