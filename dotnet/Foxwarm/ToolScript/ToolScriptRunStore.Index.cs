using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;

namespace Foxwarm.ToolScript;

internal sealed partial class ToolScriptRunStore
{
    private readonly object indexGate = new();
    private readonly SemaphoreSlim reconciliation = new(1, 1);
    private volatile bool reconciled;
    private int exports;

    // An export reads the directory twice, including runs from unrelated Agents.
    internal IDisposable PauseDeletion()
    {
        lock (indexGate)
            exports++;
        return new ExportScope(this);
    }

    private sealed class ExportScope(ToolScriptRunStore store) : IDisposable
    {
        public void Dispose()
        {
            lock (store.indexGate)
                store.exports--;
        }
    }

    private bool TryDelete(string id)
    {
        lock (indexGate)
        {
            if (exports != 0)
                return false;
            File.Delete(PathFor(id));
            return true;
        }
    }
    internal string IndexPath => Path.Combine(Path.GetDirectoryName(directory)!, ".temp", "toolscript-runs.sqlite");

    // Only metadata lives here. Never hold this connection across an await or a record read.
    private T Index<T>(Func<SqliteConnection, T> action)
    {
        lock (indexGate)
        {
            var path = IndexPath;
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            using var db = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = path, Pooling = false, DefaultTimeout = 1,
            }.ToString());
            db.Open();
            // The JSON writer has already synced the authority. A second fsync here would
            // serialize every checkpoint behind background cache writes.
            db.ExecuteNonQuery("""
                PRAGMA synchronous=OFF;
                CREATE TABLE IF NOT EXISTS runs(
                    id TEXT PRIMARY KEY, owner TEXT, requester TEXT, deadline REAL,
                    status TEXT, updated REAL, finished REAL
                );
                CREATE INDEX IF NOT EXISTS run_owner ON runs(owner,updated DESC,id);
                CREATE INDEX IF NOT EXISTS run_requester ON runs(requester,updated DESC,id) WHERE requester IS NOT NULL;
                CREATE INDEX IF NOT EXISTS run_finished ON runs(finished) WHERE finished IS NOT NULL;
                """);
            return action(db);
        }
    }

    private static SqliteCommand Command(SqliteConnection db, string sql, params object?[] args)
    {
        var cmd = db.CreateCommand();
        cmd.CommandText = sql;
        for (var i = 0; i < args.Length; i++)
            cmd.Parameters.AddWithValue("$" + i, args[i] ?? DBNull.Value);
        return cmd;
    }

    private bool IndexReady(bool checkIntegrity = false)
    {
        lock (indexGate)
        {
            try
            {
                return Index(db =>
                {
                    if (checkIntegrity)
                    {
                        using var check = Command(db, "PRAGMA quick_check(1)");
                        if (check.ExecuteScalar() as string != "ok")
                            throw new InvalidDataException("Invalid ToolScript list index.");
                    }
                    using var cmd = Command(db, "PRAGMA user_version");
                    return (long)cmd.ExecuteScalar()! == 1;
                });
            }
            catch (Exception error) when (error is InvalidDataException or SqliteException { SqliteErrorCode: 11 or 26 })
            {
                File.Delete(IndexPath);
                File.Delete(IndexPath + "-journal");
                return false;
            }
        }
    }

    private static List<string> Ids(SqliteCommand command)
    {
        using var rows = command.ExecuteReader();
        var ids = new List<string>();
        while (rows.Read())
            ids.Add(rows.GetString(0));
        return ids;
    }

    private List<string> ListIds(string owner, SkillRunRequester? requester, string? status,
        long asOf, int take, int offset) => Index(db =>
    {
        using var cmd = Command(db, """
            SELECT id FROM runs WHERE (owner=$0 OR requester=$1)
              AND ($1 IS NOT NULL OR requester IS NULL)
              AND ($2 IS NULL OR CASE WHEN deadline <= $3 AND status IN ('waiting','running')
                    THEN 'cancelled' ELSE status END = $2)
            ORDER BY updated DESC,id LIMIT $4 OFFSET $5
            """, owner, requester?.ToJson().ToJsonString(), status, asOf, take, offset);
        return Ids(cmd);
    });

    internal static double? FinishedAt(JsonObject record)
    {
        var value = SessionWait.Text(record["status"]) switch
        {
            "completed" => record["completedAt"],
            // Older writers only stamped updatedAt on failure.
            "failed" => record["completedAt"] ?? record["updatedAt"],
            "cancelled" => record["cancelledAt"],
            "waiting" when record["skillRunGrant"] is JsonObject grant => grant["deadlineAt"],
            _ => null,
        };
        var time = MainToolScript.Number(value, double.NaN);
        return double.IsFinite(time) ? time : null;
    }

    private sealed record Entry(string Id, string? Owner, string? Requester, double? Deadline,
        string? Status, double Updated, double? Finished)
    {
        internal static Entry From(JsonObject record, string id)
        {
            var grant = record["skillRunGrant"] as JsonObject;
            return new(id, SessionWait.Text(record["ownerSessionId"]),
                grant is null ? null : SkillRunRequester.FromJson(grant["requester"]).ToJson().ToJsonString(),
                grant is null ? null : MainToolScript.Number(grant["deadlineAt"], 0),
                SessionWait.Text(record["status"]), MainToolScript.Number(record["updatedAt"], 0),
                FinishedAt(record));
        }

        internal void Save(SqliteConnection db, bool backfill = false)
        {
            using var cmd = Command(db, """
                INSERT INTO runs VALUES($0,$1,$2,$3,$4,$5,$6)
                ON CONFLICT(id) DO UPDATE SET owner=$1,requester=$2,deadline=$3,status=$4,updated=$5,finished=$6
                WHERE NOT $7 OR ((runs.status NOT IN ('completed','failed','cancelled')
                    OR (runs.status='failed' AND runs.finished IS NULL)) AND runs.updated <= $5)
                """, Id, Owner, Requester, Deadline, Status, Updated, Finished, backfill);
            cmd.ExecuteNonQuery();
        }
    }

    private void IndexCommitted(string id, JsonObject record)
    {
        try
        {
            Index(db =>
            {
                Entry.From(record, id).Save(db);
                return true;
            });
        }
        catch (Exception error) when (error is SqliteException or IOException or UnauthorizedAccessException)
        {
            // A derived write must never turn a committed checkpoint into a failed slice.
            reconciled = false;
            Console.Error.WriteLine("ToolScript index update failed: " + error.Message);
        }
    }

    private IEnumerable<(string Id, long Created)> UnindexedFiles(Dictionary<string, bool> known, CancellationToken token)
    {
        foreach (var folder in new[] { directory, Path.Combine(directory, "grants") })
        {
            if (!Directory.Exists(folder))
                continue;
            foreach (var path in Directory.EnumerateFiles(folder, "*.json"))
            {
                token.ThrowIfCancellationRequested();
                var id = Path.GetFileNameWithoutExtension(path);
                if (string.IsNullOrWhiteSpace(id) || id.Contains('\\') || PathFor(id) != path
                    || known.Remove(id, out var terminal) && terminal)
                    continue;
                // Normal and granted runs carry their creation time in the filename. Never
                // stat unchanged terminal records or use creation time as proof of expiry.
                var start = id.StartsWith(GrantRunPrefix, StringComparison.Ordinal) ? GrantRunPrefix.Length
                    : id.StartsWith("tsr_", StringComparison.Ordinal) ? 4 : 0;
                var end = id.IndexOf('_', start);
                yield return (id, start > 0 && end > start && long.TryParse(id.AsSpan(start, end - start), out var created)
                    ? created : long.MinValue);
            }
        }
    }

    private async Task ReconcileAsync(long cutoff, CancellationToken token, IReadOnlySet<string>? listeners)
    {
        await reconciliation.WaitAsync(token);
        try
        {
            if (IndexReady(checkIntegrity: !reconciled) && reconciled)
                return;
            // A concurrent checkpoint can invalidate this pass. Never clear that signal at the end.
            reconciled = true;
            var known = Index(db =>
            {
                using var cmd = Command(db, "SELECT id,status,finished FROM runs");
                using var rows = cmd.ExecuteReader();
                var states = new Dictionary<string, bool>(StringComparer.Ordinal);
                while (rows.Read())
                    states.Add(rows.GetString(0), rows.GetValue(1) is "completed" or "cancelled"
                        || rows.GetValue(1) is "failed" && !rows.IsDBNull(2));
                return states;
            });
            // A single reader, newest first. Each committed batch survives interruption.
            var files = UnindexedFiles(known, token).OrderByDescending(file => file.Created);
            foreach (var batch in files.Chunk(64))
            {
                var changes = new List<Entry>();
                var deleted = new List<string>();
                foreach (var (id, created) in batch)
                {
                    token.ThrowIfCancellationRequested();
                    try
                    {
                        // Old runs can be removed on the first read under their lane.
                        using var lane = created <= cutoff && listeners?.Contains(id) != true
                            ? await AcquireAsync(id, token) : null;
                        var record = await ReadAsync(id, token);
                        if (record is null || SessionWait.Text(record["runId"]) != id)
                            continue;
                        if (lane is not null && FinishedAt(record) <= cutoff && TryDelete(id))
                            deleted.Add(id);
                        else
                            changes.Add(Entry.From(record, id));
                    }
                    catch (Exception error) when (error is JsonException or InvalidDataException) { }
                    catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                    {
                        Console.Error.WriteLine("ToolScript indexing failed: " + error.Message);
                    }
                }
                if (changes.Count > 0)
                    Index(db =>
                    {
                        db.ExecuteNonQuery("BEGIN IMMEDIATE");
                        foreach (var entry in changes)
                            entry.Save(db, backfill: true);
                        db.ExecuteNonQuery("COMMIT");
                        return true;
                    });
                if (deleted.Count > 0)
                    RemoveMissing(deleted);
                await Task.Delay(15, token);
            }
            foreach (var missing in known.Keys.Chunk(128))
                RemoveMissing(missing);
            Index(db => { db.ExecuteNonQuery("PRAGMA user_version=1"); return true; });
        }
        catch
        {
            reconciled = false;
            throw;
        }
        finally { reconciliation.Release(); }
    }

    private void RemoveMissing(IEnumerable<string> ids) => Index(db =>
    {
        db.ExecuteNonQuery("BEGIN IMMEDIATE");
        foreach (var id in ids)
            if (!Exists(id))
            {
                using var cmd = Command(db, "DELETE FROM runs WHERE id=$0", id);
                cmd.ExecuteNonQuery();
            }
        db.ExecuteNonQuery("COMMIT");
        return true;
    });

    public async Task SweepAsync(long cutoff, CancellationToken token, IReadOnlySet<string>? listeners = null)
    {
        await ReconcileAsync(cutoff, token, listeners);
        string? after = null;
        while (true)
        {
            var ids = Index(db =>
            {
                using var cmd = Command(db, """
                    SELECT id FROM runs WHERE finished <= $0 AND ($1 IS NULL OR id > $1) ORDER BY id LIMIT 64
                    """, cutoff, after);
                return Ids(cmd);
            });
            if (ids.Count == 0)
                return;
            foreach (var id in ids)
            {
                if (listeners?.Contains(id) == true)
                    continue;
                using var lane = await AcquireAsync(id, token);
                try
                {
                    if (await ReadAsync(id, token) is { } record && SessionWait.Text(record["runId"]) == id
                        && FinishedAt(record) <= cutoff)
                        TryDelete(id);
                }
                catch (Exception error) when (error is JsonException or InvalidDataException or IOException or UnauthorizedAccessException)
                {
                    Console.Error.WriteLine("ToolScript record cleanup failed: " + error.Message);
                }
            }
            RemoveMissing(ids);
            after = ids[^1];
            await Task.Delay(25, token);
        }
    }
}
