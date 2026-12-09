using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Proposals;
using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Transfer;

internal sealed partial class AgentExport
{
    private readonly HashSet<string> sessions = new(StringComparer.Ordinal),
        identities = new(StringComparer.Ordinal);
    private const string Member = "session_id IN (SELECT id FROM members)";

    private async Task InitializeTablesAsync()
    {
        using (var catalog = new SessionCatalog(staging))
            catalog.Initialize();
        using var journalStore = new LlmRequestJournalStore(staging);
        await SqliteOnlyArchivesMigration.RunAsync(staging, journalStore);
        if (File.Exists(Source("tasks.sqlite")))
        {
            using var tasks = new TaskStore(staging, id => id, _ => []);
            tasks.ReadStoredDescription("");
        }
        if (File.Exists(Source("proposals.sqlite")))
        {
            using var proposals = new ProposalStore(staging);
            proposals.Count("pending");
        }
    }

    private SqliteConnection TableConnection(string file)
    {
        foreach (var suffix in new[] { "-wal", "-shm", "-journal" })
            _ = Source(file + suffix);
        var db = new SqliteConnection(
            new SqliteConnectionStringBuilder
            {
                DataSource = new Uri(Target(file)).AbsoluteUri,
                Mode = SqliteOpenMode.ReadWrite,
                Pooling = false,
            }.ToString()
        );
        try
        {
            db.Open();
            using var attach = db.CreateCommand();
            attach.CommandText = "ATTACH DATABASE $path AS src";
            attach.Parameters.AddWithValue("$path", new Uri(Source(file)).AbsoluteUri + "?mode=ro");
            attach.ExecuteNonQuery();
            return db;
        }
        catch
        {
            db.Dispose();
            throw;
        }
    }

    private void TransferTables(bool verify)
    {
        foreach (
            var file in new[]
            {
                "catalog.sqlite",
                "archive-store.sqlite",
                "tasks.sqlite",
                "llm-request-journal.sqlite",
                "proposals.sqlite",
            }
        )
        {
            if (!File.Exists(Source(file)))
            {
                if (file == "catalog.sqlite")
                    throw new FileNotFoundException("Missing source catalog.");
                continue;
            }
            token.ThrowIfCancellationRequested();
            using var db = TableConnection(file);
            using var tx = db.BeginTransaction(deferred: true);
            using var cmd = db.CreateCommand();
            cmd.Transaction = tx;
            cmd.Parameters.AddWithValue("$agent", agent);
            var classified = new HashSet<string>();
            void Execute(string sql)
            {
                cmd.CommandText = sql;
                cmd.ExecuteNonQuery();
            }
            long Number(string sql)
            {
                cmd.CommandText = sql;
                return Convert.ToInt64(cmd.ExecuteScalar());
            }
            string[] Strings(string sql)
            {
                cmd.CommandText = sql;
                using var reader = cmd.ExecuteReader();
                var list = new List<string>();
                while (reader.Read())
                    list.Add(reader.GetString(0));
                return list.ToArray();
            }
            Execute("CREATE TEMP TABLE members(id TEXT PRIMARY KEY)");
            if (file == "catalog.sqlite")
            {
                Execute(
                    "INSERT INTO members SELECT session_id FROM src.session_catalog WHERE agent=$agent"
                );
                var selected = Strings("SELECT id FROM members");
                if (verify && !sessions.SetEquals(selected))
                    throw new IOException("Session selection changed during export.");
                foreach (var id in selected)
                {
                    if (
                        !SessionIdentity.IsValid(id)
                        || id.Contains('\\')
                        || Path.IsPathRooted(id)
                        || id.Split('/')
                            .Any(part =>
                                part is "." or ".."
                                || part.Contains(':') && OperatingSystem.IsWindows()
                            )
                    )
                        throw new InvalidDataException("Invalid catalog Session path.");
                    sessions.Add(id);
                    identities.Add(id);
                }
                foreach (var id in Strings($"SELECT alias FROM src.session_alias WHERE {Member}"))
                    identities.Add(id);
            }
            else
            {
                cmd.Parameters.AddWithValue(
                    "$ids",
                    new JsonArray(
                        identities.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
                    ).ToJsonString()
                );
                Execute("INSERT INTO members SELECT value FROM json_each($ids)");
            }
            void Rows(
                string table,
                string where,
                bool withRowId = false,
                string? parentSelection = null
            )
            {
                token.ThrowIfCancellationRequested();
                classified.Add(table);
                if (
                    Number(
                        $"SELECT COUNT(*) FROM src.sqlite_schema WHERE type='table' AND name='{table}'"
                    ) == 0
                )
                    return;
                var names = Strings($"SELECT name FROM pragma_table_info('{table}') ORDER BY cid");
                if (names.Length == 0)
                    throw new InvalidDataException("Missing target table: " + table);
                static string Quote(string name) => "\"" + name.Replace("\"", "\"\"") + "\"";
                var columns = (withRowId ? "rowid," : "") + string.Join(',', names.Select(Quote));
                var fields =
                    (withRowId ? "rowid," : "")
                    + string.Join(
                        ',',
                        names.Select(name =>
                            parentSelection != null && name == "parentTaskId"
                                ? $"CASE WHEN parentTaskId IN ({parentSelection}) THEN parentTaskId END AS parentTaskId"
                                : Quote(name)
                        )
                    );
                var source = $"SELECT {fields} FROM src.{table} WHERE {where}";
                var target = $"SELECT {columns} FROM main.{table}";
                if (verify)
                {
                    var order = withRowId
                        ? "rowid"
                        : string.Join(
                            ',',
                            Strings(
                                    $"SELECT name FROM pragma_table_info('{table}') WHERE pk>0 ORDER BY pk"
                                )
                                .Select(Quote)
                        );
                    if (order.Length == 0)
                        throw new InvalidDataException("No row identity for " + table);
                    if (
                        Digest(source + " ORDER BY " + order)
                        != Digest(target + " ORDER BY " + order)
                    )
                        throw new IOException("Export verification failed for " + table + ".");
                }
                else
                {
                    Execute($"INSERT INTO main.{table} ({columns}) {source}");
                    var copied = Number("SELECT changes()");
                    counts[table] = copied;
                    var excluded = Number($"SELECT COUNT(*) FROM src.{table}") - copied;
                    if (excluded > 0)
                        Omit(
                            file + "/" + table,
                            "Rows outside the selected Agent or journal scope.",
                            excluded
                        );
                }
            }
            (long Count, string Hash) Digest(string sql)
            {
                cmd.CommandText = sql;
                using var reader = cmd.ExecuteReader();
                using var hash = SHA256.Create();
                using var stream = new CryptoStream(Stream.Null, hash, CryptoStreamMode.Write);
                using var writer = new BinaryWriter(stream);
                long count = 0;
                while (reader.Read())
                {
                    token.ThrowIfCancellationRequested();
                    count++;
                    for (var i = 0; i < reader.FieldCount; i++)
                        switch (reader.GetValue(i))
                        {
                            case DBNull:
                                writer.Write((byte)0);
                                break;
                            case long n:
                                writer.Write((byte)1);
                                writer.Write(n);
                                break;
                            case double d:
                                writer.Write((byte)2);
                                writer.Write(d);
                                break;
                            case string s:
                                writer.Write((byte)3);
                                writer.Write(s);
                                break;
                            case byte[] b:
                                writer.Write((byte)4);
                                writer.Write(b.Length);
                                writer.Write(b);
                                break;
                            default:
                                throw new InvalidDataException(
                                    "Unsupported SQLite value during verification."
                                );
                        }
                }
                writer.Flush();
                stream.FlushFinalBlock();
                return (count, Convert.ToHexStringLower(hash.Hash!));
            }
            switch (file)
            {
                case "catalog.sqlite":
                    Rows("session_catalog", "agent=$agent");
                    Rows("session_alias", Member);
                    foreach (
                        var node in Strings(
                            "SELECT DISTINCT current_node FROM main.session_catalog"
                        )
                    )
                        nodes.Add(node);
                    break;
                case "archive-store.sqlite":
                    foreach (
                        var table in new[]
                        {
                            "archive_messages",
                            "archive_blocks",
                            "archive_branches",
                            "archive_direct_effects",
                        }
                    )
                        Rows(table, Member);
                    Rows(
                        "archive_session_id_reservations",
                        "canonical_session_id IN (SELECT id FROM members)"
                    );
                    if (!verify)
                    {
                        cmd.CommandText = "SELECT message_json FROM main.archive_messages";
                        using var reader = cmd.ExecuteReader();
                        while (reader.Read())
                            CollectReferences(JsonNode.Parse(reader.GetString(0)));
                    }
                    break;
                case "tasks.sqlite":
                    const string owned =
                        "createdBySessionId IN (SELECT id FROM members) OR ownerSessionId IN (SELECT id FROM members)";
                    const string selectedTasks = "SELECT id FROM src.tasks WHERE " + owned;
                    if (!verify)
                    {
                        foreach (
                            var id in Strings(
                                $"SELECT DISTINCT parentTaskId FROM src.tasks WHERE ({owned}) AND parentTaskId NOT IN ({selectedTasks})"
                            )
                        )
                            Dangling(
                                "parentTaskId",
                                id,
                                "Parent Task not selected; reference cleared."
                            );
                        foreach (
                            var key in new[]
                            {
                                "createdBySessionId",
                                "ownerSessionId",
                                "previousOwnerSessionId",
                                "attachedSessionId",
                                "legacyGoalSessionId",
                            }
                        )
                        foreach (
                            var id in Strings(
                                $"SELECT DISTINCT {key} FROM src.tasks WHERE ({owned}) AND {key} NOT IN (SELECT id FROM members)"
                            )
                        )
                            Dangling(key, id, "Session not selected; reference retained.");
                        foreach (
                            var id in Strings(
                                $"SELECT DISTINCT sessionId FROM src.task_notes WHERE taskId IN ({selectedTasks}) AND sessionId NOT IN (SELECT id FROM members)"
                            )
                        )
                            Dangling(
                                "noteSessionId",
                                id,
                                "Session not selected; reference retained."
                            );
                    }
                    Rows("tasks", owned, parentSelection: selectedTasks);
                    Rows("task_notes", $"taskId IN ({selectedTasks})");
                    break;
                case "llm-request-journal.sqlite":
                    Rows("llm_usage", Member);
                    Rows("llm_redaction", Member);
                    if (journal)
                    {
                        const string requests =
                            "request_id IN (SELECT request_id FROM main.llm_journal_requests)";
                        Rows("llm_journal_requests", Member, true);
                        Rows("llm_journal_attempt_starts", requests, true);
                        Rows("llm_journal_attempt_results", requests, true);
                        Rows(
                            "llm_journal_objects",
                            "object_id IN (SELECT prompt_object_id FROM main.llm_journal_requests UNION SELECT tool_schema_object_id FROM main.llm_journal_requests UNION SELECT prompt_object_id FROM main.llm_journal_attempt_starts UNION SELECT j.value FROM main.llm_journal_requests r,json_each(r.checkpoint_message_ids_json) j UNION SELECT j.value FROM main.llm_journal_requests r,json_each(r.appended_message_ids_json) j)"
                        );
                    }
                    break;
                case "proposals.sqlite":
                    Rows("proposals", "target_agent=$agent");
                    Rows("review_runs", "agent=$agent");
                    Rows("review_watermarks", Member);
                    Rows("fact_ledger", "agent=$agent AND " + Member);
                    break;
            }
            if (!verify)
                foreach (
                    var other in Strings("SELECT name FROM src.sqlite_schema WHERE type='table'")
                        .Except(classified)
                )
                    Omit(
                        file + "/" + other,
                        other.StartsWith("llm_journal_", StringComparison.Ordinal) && !journal
                            ? "Journal content not requested, or source-local bookkeeping."
                            : "Derived index, schema bookkeeping, or unselected installation data."
                    );
            tx.Commit();
        }
    }
}
