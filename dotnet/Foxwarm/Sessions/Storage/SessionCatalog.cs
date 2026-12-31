using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Sessions;

internal sealed partial class SessionCatalog : ISessionCatalogStore, ICatalogRowView
{
    private readonly object gate = new();
    // A WAL reader pins the database on its first read. Serialize only that read with
    // commit + revision publication, never with the writer's preparation or the rest of
    // the list query. The reader has its own gate and reuses the catalog query methods.
    private readonly object publication = new();
    private readonly bool snapshot;

    private SessionCatalog(SessionCatalog owner, SqliteConnection reader)
    {
        root = owner.root;
        instance = owner.instance;
        snapshot = true;
        db = reader;
        Execute(reader, "BEGIN");
        try
        {
            var wait = HttpRequestTrace.Measure("catalog-wait");
            lock (owner.publication)
            {
                wait.Dispose();
                Scalar(reader, "SELECT session_count FROM catalog_count WHERE singleton=1");
                revision = owner.revision;
            }
        }
        catch
        {
            Execute(reader, "ROLLBACK");
            throw;
        }
    }

    internal SessionCatalog OpenListSnapshot()
    {
        using var wait = HttpRequestTrace.Measure("catalog-snapshot");
        var reader = OpenReader();
        try { return new SessionCatalog(this, reader); }
        catch { reader.Dispose(); throw; }
    }

    private void Commit(bool changed = true)
    {
        lock (publication)
        {
            Execute(db!, "COMMIT");
            if (changed) revision++;
        }
    }

    private long lastSlowHold;
    private long lastSlowWait;

    private CatalogWrite WriteGate([CallerMemberName] string operation = "") => new(this, operation);

    private readonly ref struct CatalogWrite
    {
        private readonly SessionCatalog owner;
        private readonly string operation;
        private readonly long started;
        private readonly long acquired;

        internal CatalogWrite(SessionCatalog owner, string operation)
        {
            this.owner = owner;
            this.operation = operation;
            started = Stopwatch.GetTimestamp();
            Monitor.Enter(owner.gate);
            acquired = Stopwatch.GetTimestamp();
        }

        public void Dispose()
        {
            var end = Stopwatch.GetTimestamp();
            Monitor.Exit(owner.gate);
            var held = Stopwatch.GetElapsedTime(acquired, end).TotalMilliseconds;
            var waited = Stopwatch.GetElapsedTime(started, acquired).TotalMilliseconds;
            if (held < 500 && waited < 500)
                return;
            // A queue of slow waiters must not suppress the next slow holder.
            ref var last = ref (held >= 500 ? ref owner.lastSlowHold : ref owner.lastSlowWait);
            var prior = Volatile.Read(ref last);
            if (prior != 0 && Stopwatch.GetElapsedTime(prior, end).TotalSeconds < 30)
                return;
            if (Interlocked.CompareExchange(ref last, end, prior) == prior)
                Console.Error.WriteLine(FormattableString.Invariant(
                    $"Slow catalog write operation={operation} waitMs={waited:F1} holdMs={held:F1}"));
        }
    }

    private CatalogRead ReadGate() => new(gate);

    private readonly ref struct CatalogRead
    {
        private readonly object gate;
        private readonly HttpRequestTrace.Measurement read;

        internal CatalogRead(object gate)
        {
            this.gate = gate;
            if (Monitor.IsEntered(gate))
            {
                Monitor.Enter(gate);
                read = default;
                return;
            }
            using (HttpRequestTrace.Measure("catalog-wait"))
                Monitor.Enter(gate);
            read = HttpRequestTrace.Measure("catalog-read");
        }

        public void Dispose()
        {
            Monitor.Exit(gate);
            read.Dispose();
        }
    }
    private readonly string root;
    private SqliteConnection? db;
    private string? readerConnectionString;
    private long revision = 1;
    private readonly string instance = Guid.NewGuid().ToString("N");
    internal string FilePath => Path.Combine(root, "state", "catalog.sqlite");

    public bool Exists => File.Exists(FilePath);
    // Invalidation only announces the latest committed counter. It needs neither a
    // database read nor the writer gate while another mutation is still preparing.
    internal string PublishedRevision
    {
        get
        {
            lock (publication)
                return instance + ":" + revision;
        }
    }

    public string Revision
    {
        get
        {
            lock (gate)
            {
                EnsureInitialized();
                return instance + ":" + revision;
            }
        }
    }
    public event Action? Changed;

    // Test observation is scoped to this real SQL owner, not a substitute implementation.
    internal Action<string, int>? QueryObserved { get; set; }
    internal Action<string>? BeforeAuthorityProjection { get; set; }

    internal SessionCatalog(string root) => this.root = Path.GetFullPath(root);

    public void Initialize()
    {
        using (WriteGate())
            EnsureInitialized();
    }

    private void Open()
    {
        if (db is not null)
            return;
        var connection = new SqliteConnection(
            new SqliteConnectionStringBuilder { DataSource = FilePath, Pooling = false }.ToString()
        );
        connection.Open();
        try
        {
            var version = Convert.ToInt32(Scalar(connection, "PRAGMA user_version"));
            if (version == 1)
            {
                Execute(connection, MigrateV1Sql);
                version = 2;
            }
            if (version == 2)
            {
                Execute(connection, MigrateV2Sql);
                version = 3;
            }
            if (version == 3)
            {
                Execute(connection, MigrateV3Sql);
                version = 4;
            }
            if (version != 4)
                throw new InvalidDataException(
                    $"Unsupported Session catalog schema version {version}."
                );
            Execute(
                connection,
                "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON"
            );
            Execute(connection, WaitPresenceIndexSql);
            Execute(connection, QuestionPresenceIndexSql);
            EnsureGroupObjects(connection);
            EnsureActivityObjects(connection);
            db = connection;
            Volatile.Write(
                ref readerConnectionString,
                new SqliteConnectionStringBuilder
                {
                    DataSource = FilePath,
                    Mode = SqliteOpenMode.ReadOnly,
                    Pooling = true,
                    DefaultTimeout = 5,
                }.ToString()
            );
        }
        catch
        {
            connection.Dispose();
            throw;
        }
    }

    private static SqliteCommand Command(
        SqliteConnection connection,
        string sql,
        params object?[] args
    )
    {
        var command = connection.CreateCommand();
        for (var index = 0; index < args.Length; index++)
            command.Parameters.AddWithValue("$p" + index, args[index] ?? DBNull.Value);
        // SQL in this owner uses numbered parameters, including bounded repeated-ID batches.
        command.CommandText = sql;
        return command;
    }

    private static void Execute(SqliteConnection connection, string sql, params object?[] args)
    {
        using var command = Command(connection, sql, args);
        command.ExecuteNonQuery();
    }

    private static object? Scalar(SqliteConnection connection, string sql, params object?[] args)
    {
        using var command = Command(connection, sql, args);
        return command.ExecuteScalar();
    }

    private static string Parameters(int count, int start = 0) =>
        string.Join(',', Enumerable.Range(start, count).Select(index => "$p" + index));

    private List<JsonObject> Rows(string sql, params object?[] args)
    {
        EnsureInitialized();
        return Rows(db!, sql, args);
    }

    private List<JsonObject> Rows(SqliteConnection connection, string sql, params object?[] args)
    {
        using var command = Command(connection, sql, args);
        using var reader = command.ExecuteReader();
        var rows = new List<JsonObject>();
        while (reader.Read())
        {
            var row = JsonNode.Parse(reader.GetString(0))!.AsObject();
            if (reader.FieldCount > 1)
            {
                row["busy"] = reader.GetInt64(1) == 1;
                row["queueLength"] = reader.GetInt64(2);
                row["managedPendingCount"] = reader.GetInt64(3);
            }
            if (reader.FieldCount > 4)
            {
                if (reader.IsDBNull(4))
                    row.Remove("lastReplyExcerpt");
                else
                    row["lastReplyExcerpt"] = reader.GetString(4);
            }
            rows.Add(row);
        }
        QueryObserved?.Invoke(sql, rows.Count);
        return rows;
    }

    private const string LegacyColumns = "metadata_json,busy,queue_length,managed_pending_count";
    private const string Columns =
        "metadata_json,busy,queue_length,managed_pending_count,last_reply_excerpt";

    // Each ordinary exact read leases its own provider-pooled connection. The writer's
    // connection and transaction remain exclusively owned by gate, including nested reads.
    private SqliteConnection OpenReader()
    {
        var connectionString = Volatile.Read(ref readerConnectionString);
        if (connectionString is null)
        {
            using (WriteGate())
            {
                EnsureInitialized();
                connectionString = readerConnectionString!;
            }
        }
        var connection = new SqliteConnection(connectionString);
        try
        {
            connection.Open();
            return connection;
        }
        catch
        {
            connection.Dispose();
            throw;
        }
    }

    public JsonObject? Get(string id)
    {
        if (snapshot || Monitor.IsEntered(gate))
            return Rows($"SELECT {Columns} FROM session_catalog WHERE session_id=$p0", id)
                .FirstOrDefault();
        using var connection = OpenReader();
        return Rows(connection, $"SELECT {Columns} FROM session_catalog WHERE session_id=$p0", id)
            .FirstOrDefault();
    }

    public JsonObject[] GetMany(IEnumerable<string> requested)
    {
        var ids = requested.Distinct(StringComparer.Ordinal).ToArray();
        if (ids.Length > 200)
            throw new InvalidDataException("Catalog exact batch exceeds 200 IDs.");
        if (ids.Length == 0)
            return [];
        using (ReadGate())
        {
            var rows = Rows(
                $"SELECT {Columns} FROM session_catalog WHERE session_id IN ({Parameters(ids.Length)})",
                ids.Cast<object?>().ToArray()
            );
            var byId = rows.ToDictionary(row => Text(row["id"])!, StringComparer.Ordinal);
            return ids.Where(byId.ContainsKey).Select(id => byId[id]).ToArray();
        }
    }

    public JsonObject[] List(int limit = int.MaxValue, int offset = 0)
    {
        using (ReadGate())
            return Rows(
                    $"SELECT {Columns} FROM session_catalog ORDER BY recent_rank,session_id LIMIT $p0 OFFSET $p1",
                    limit,
                    offset
                )
                .ToArray();
    }

    public JsonObject[] AgentSessions(string agent)
    {
        using (ReadGate())
            return Rows($"SELECT {Columns} FROM session_catalog WHERE agent=$p0", agent).ToArray();
    }

    public JsonObject[] BriefRows()
    {
        lock (gate)
            return Rows($"SELECT {Columns} FROM session_catalog WHERE json_extract(metadata_json,'$.briefPath') IS NOT NULL").ToArray();
    }

    /// <summary>Rows with open questions, most recent first, through the partial presence index.</summary>
    public JsonObject[] QuestionRows(int limit)
    {
        using (ReadGate())
            return Rows(
                    $"SELECT {Columns} FROM session_catalog WHERE json_extract(metadata_json,'$.meta.questions.open')>0 ORDER BY recent_rank,session_id LIMIT $p0",
                    limit
                )
                .ToArray();
    }

    // AttentionWindow.ShowsWait over a row: the parameter numbered `first` is the window's start,
    // the next one is now.
    private static string ShownWait(int first) => $"""
        (json_type(metadata_json,'$.meta.wait.id')='text'
         AND (last_message_time>=$p{first}
              OR json_type(metadata_json,'$.meta.wait.waitExecIds')='array'
              OR json_extract(metadata_json,'$.meta.wait.startedAt')+json_extract(metadata_json,'$.meta.wait.timeoutSeconds')*1000>=$p{first + 1}))
        """;

    /// <summary>Sessions whose wait or failure is within the window; waits come first.</summary>
    public JsonObject[] WaitAndFailureRows(AttentionWindow window, int limit)
    {
        using (ReadGate())
            return Rows(
                    $"""
                    SELECT {Columns} FROM session_catalog
                    WHERE {ShownWait(0)}
                       OR (archived=0 AND last_message_time>=$p0 AND json_extract(metadata_json,'$.meta.llmFailed')=1)
                    ORDER BY json_type(metadata_json,'$.meta.wait.id') IS NULL, recent_rank,session_id LIMIT $p2
                    """,
                    window.Since,
                    window.Now,
                    limit
                )
                .ToArray();
    }

    public Task<PresentationChange> SetBriefAsync(string id, string path, JsonObject stamp) =>
        Task.FromResult(CommitPresentation(() => SessionCatalogRules.SetBrief(this, id, path, stamp)));

    public JsonObject Resolve(string requested)
    {
        if (snapshot || Monitor.IsEntered(gate))
        {
            EnsureInitialized();
            return Resolve(db!, requested);
        }
        using var connection = OpenReader();
        return Resolve(connection, requested);
    }

    private static JsonObject Resolve(SqliteConnection connection, string requested)
    {
        // One statement gives exact precedence and alias ambiguity one SQLite snapshot.
        using var command = Command(
            connection,
            "SELECT session_id,1 AS exact FROM session_catalog WHERE session_id=$p0 "
                + "UNION ALL SELECT session_id,0 FROM session_alias WHERE alias=$p0 "
                + "AND NOT EXISTS(SELECT 1 FROM session_catalog WHERE session_id=$p0) "
                + "ORDER BY exact DESC,session_id LIMIT 2",
            requested
        );
        using var reader = command.ExecuteReader();
        if (!reader.Read())
            return new JsonObject { ["kind"] = "missing" };
        var first = reader.GetString(0);
        if (reader.GetInt64(1) == 1)
            return new JsonObject { ["kind"] = "exact", ["sessionId"] = first };
        return reader.Read()
            ? new JsonObject
            {
                ["kind"] = "ambiguous",
                ["sessionIds"] = new JsonArray(first, reader.GetString(0)),
            }
            : new JsonObject { ["kind"] = "alias", ["sessionId"] = first };
    }

    public JsonObject? Presentation(string id)
    {
        lock (gate)
        {
            var row = Get(id);
            if (row is null)
                return null;
            row["parentSessionId"] = Scalar(
                db!,
                "SELECT parent_session_id FROM session_catalog WHERE session_id=$p0",
                id
            )
                is string parent
                ? parent
                : null;
            return row;
        }
    }

    public string[] PathIds(string id)
    {
        lock (gate)
        {
            EnsureInitialized();
            var result = new List<string>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            while (seen.Add(id) && Get(id) is not null)
            {
                result.Add(id);
                if (
                    Scalar(
                        db!,
                        "SELECT parent_session_id FROM session_catalog WHERE session_id=$p0",
                        id
                    )
                    is not string parent
                )
                    break;
                id = parent;
            }
            result.Reverse();
            return result.ToArray();
        }
    }

    internal void Upsert(IEnumerable<JsonObject> input)
    {
        var records = input.Select(Project).ToArray();
        using (WriteGate())
            UpsertLocked(records);
        Changed?.Invoke();
    }

    private void UpsertLocked(JsonObject[] records) => WriteTransactionLocked(() => WriteRowsLocked(records));

    private void WriteTransactionLocked(Action write)
    {
        EnsureInitialized();
        Execute(db!, "BEGIN IMMEDIATE");
        try
        {
            write();
            Commit();
        }
        catch
        {
            Execute(db!, "ROLLBACK");
            throw;
        }
    }

    private void WriteRowsLocked(JsonObject[] records)
    {
        var references = new HashSet<string>(StringComparer.Ordinal);
        foreach (var row in records)
        {
            var id = Text(row["id"])!;
            using var command = Command(db!, SessionCatalogRules.TopologySql("$p0"), id);
            Insert(db!, row, preserveTopology: SessionCatalogRules.PreserveTopology(command, row, references));
        }
        NormalizeParents(db!, references);
    }

    public void PublishAuthority(JsonObject authority, bool allowInsert = false)
    {
        var id = Text(authority["id"])!;
        BeforeAuthorityProjection?.Invoke(id);
        using (WriteGate())
            WriteTransactionLocked(() => WriteAuthorityLocked(authority, allowInsert));
        Changed?.Invoke();
    }

    private void WriteAuthorityLocked(JsonObject authority, bool allowInsert)
    {
        if (Get(Text(authority["id"])!) is { } main)
        {
            // OverlayMain restores the stored aliases and raw parent. Keep the resolved
            // parent as well: publishing state cannot change any reference's target.
            OverlayMain(authority, main);
            Insert(db!, Project(authority), preserveTopology: true);
            return;
        }
        if (!allowInsert)
            throw new InvalidOperationException("Session catalog membership is no longer current.");
        WriteRowsLocked([Project(authority)]);
    }

    internal void PublishFinalAuthorities(JsonObject[] authorities)
    {
        if (authorities.Length == 0)
            return;
        try
        {
            foreach (var row in authorities)
                BeforeAuthorityProjection?.Invoke(Text(row["id"])!);
            using (WriteGate())
                WriteTransactionLocked(() =>
                {
                    foreach (var row in authorities)
                        WriteAuthorityLocked(row, false);
                });
        }
        catch (Exception batchError)
        {
            // JSON is already committed. A bad projection must not strand the healthy
            // peers that shared its rolled-back transaction, including restart candidates.
            var errors = new List<Exception> { batchError };
            foreach (var row in authorities)
                try
                {
                    PublishAuthority(row);
                }
                catch (Exception rowError)
                {
                    errors.Add(rowError);
                }
            throw new AggregateException("Final Session catalog transaction failed.", errors);
        }

        // Each ordinary publication invalidates observers once, after the transaction.
        List<Exception>? notificationErrors = null;
        foreach (var row in authorities)
            try
            {
                Changed?.Invoke();
            }
            catch (Exception error)
            {
                (notificationErrors ??= []).Add(error);
            }
        if (notificationErrors is not null)
            throw new AggregateException(notificationErrors);
    }

    public Task PublishFinalAuthoritiesAsync(JsonObject[] authorities)
    {
        PublishFinalAuthorities(authorities);
        return Task.CompletedTask;
    }

    public void Rename(string id, string? name)
    {
        using (WriteGate())
        {
            var row = Get(id) ?? throw new InvalidDataException("Session not found.");
            if (name is null)
                row.Remove("displayName");
            else
                row["displayName"] = name;
            UpsertLocked([row]);
        }
        Changed?.Invoke();
    }

    // Sets a label only while none is present; the check and write share the catalog gate.
    public bool RenameIfUnnamed(string id, string name, string? provisional = null)
    {
        using (WriteGate())
        {
            var row = Get(id);
            if (row is null || Text(row["displayName"]) is { Length: > 0 } current && current != provisional)
                return false;
            row["displayName"] = name;
            UpsertLocked([row]);
        }
        Changed?.Invoke();
        return true;
    }

    // Fills the nullable excerpt column once on owner load without touching Session authority.
    public Task<bool> SetLastReplyExcerptIfNullAsync(string id, string excerpt) =>
        Task.FromResult(SetLastReplyExcerptIfNull(id, excerpt));

    private bool SetLastReplyExcerptIfNull(string id, string excerpt)
    {
        if (string.IsNullOrEmpty(excerpt))
            return false;
        var updated = false;
        using (WriteGate())
        {
            EnsureInitialized();
            using var command = Command(
                db!,
                "UPDATE session_catalog SET last_reply_excerpt=$p0 WHERE session_id=$p1 AND last_reply_excerpt IS NULL",
                excerpt,
                id
            );
            lock (publication)
            {
                if (command.ExecuteNonQuery() > 0)
                {
                    revision++;
                    updated = true;
                }
            }
        }
        if (updated)
            Changed?.Invoke();
        return updated;
    }

    private static void Insert(SqliteConnection connection, JsonObject row, bool preserveTopology = false)
    {
        var fields = new[]
        {
            "session_id",
            "agent",
            "parent_reference",
            "parent_session_id",
            "display_name",
            "archived",
            "pinned",
            "sidebar_order",
            "last_message_time",
            "message_count",
            "busy",
            "queue_length",
            "managed_pending_count",
            "current_node",
            "cwd",
            "vector_index_position",
            "cached_tokens",
            "input_tokens",
            "output_tokens",
            "cost",
            "last_reply_excerpt",
            "metadata_json",
        };
        var id = Text(row["id"])!;
        var excerpt = Text(row["lastReplyExcerpt"]);
        JsonObject metadata;
        if (row.ContainsKey("lastReplyExcerpt"))
        {
            metadata = (JsonObject)row.DeepClone();
            metadata.Remove("lastReplyExcerpt");
        }
        else
            metadata = row;
        var values = new object?[]
        {
            id,
            Text(row["agent"]),
            Text(row["parentSessionId"]),
            Text(row["parentSessionId"]),
            Text(row["displayName"]),
            Flag(row["archived"]) ? 1 : 0,
            Flag(row["pinned"]) ? 1 : 0,
            // The retired manual order is never read. The column still mirrors the row's JSON,
            // so an older Main, which sorts by the column and builds cursors from the JSON,
            // keeps both in step: a rewritten row has neither.
            Number(row["sidebarOrder"]),
            Number(row["meta"]?["lastMessageTime"]) ?? 0,
            Number(row["meta"]?["messageCount"]) ?? 0,
            Flag(row["busy"]) ? 1 : 0,
            Number(row["queueLength"]) ?? 0,
            Number(row["managedPendingCount"]) ?? 0,
            Text(row["currentNode"]),
            Text(row["cwd"]),
            Number(row["vectorIndexPosition"]),
            Number(row["stats"]?["totalCachedTokens"]) ?? 0,
            Number(row["stats"]?["totalInputTokens"]) ?? 0,
            Number(row["stats"]?["totalOutputTokens"]) ?? 0,
            Number(row["stats"]?["totalCost"]),
            string.IsNullOrEmpty(excerpt) ? null : excerpt,
            metadata.ToJsonText(),
        };
        Execute(
            connection,
            $"INSERT INTO session_catalog({string.Join(',', fields)}) VALUES({Parameters(fields.Length)}) ON CONFLICT(session_id) DO UPDATE SET "
                + string.Join(',', fields.Skip(1)
                    .Where(field => !preserveTopology || field != "parent_session_id")
                    .Select(field => field + "=excluded." + field)),
            values
        );
        if (preserveTopology)
            return;
        Execute(connection, "DELETE FROM session_alias WHERE session_id=$p0", id);
        var ordinal = 0;
        foreach (var alias in row["aliases"]!.AsArray())
            Execute(
                connection,
                "INSERT INTO session_alias(alias,session_id,ordinal) VALUES($p0,$p1,$p2)",
                Text(alias),
                id,
                ordinal++
            );
    }

    private static void NormalizeParents(
        SqliteConnection connection,
        HashSet<string>? references = null
    )
    {
        if (references?.Count == 0)
            return;
        // Resolve each written row and any rows naming a changed ID or alias. A
        // written row's own parent reference does not invalidate its siblings.
        var args = references?.Cast<object?>().ToArray() ?? [];
        using var command = Command(
            connection,
            "SELECT session_id,parent_reference,parent_session_id FROM session_catalog"
                + (
                    references is null
                        ? ""
                        : $" WHERE session_id IN ({Parameters(args.Length)}) OR parent_reference IN ({Parameters(args.Length)})"
                ),
            args
        );
        var rows = new List<(string Id, string? Reference, string? Parent)>();
        using (var reader = command.ExecuteReader())
            while (reader.Read())
                rows.Add((
                    reader.GetString(0),
                    reader.IsDBNull(1) ? null : reader.GetString(1),
                    reader.IsDBNull(2) ? null : reader.GetString(2)
                ));
        foreach (var (id, reference, parent) in rows)
        {
            string? canonical = null;
            if (!string.IsNullOrEmpty(reference))
            {
                if (
                    Scalar(
                        connection,
                        "SELECT session_id FROM session_catalog WHERE session_id=$p0",
                        reference
                    )
                    is string exact
                )
                    canonical = exact;
                else
                {
                    using var aliasCommand = Command(
                        connection,
                        "SELECT session_id FROM session_alias WHERE alias=$p0 ORDER BY session_id LIMIT 2",
                        reference
                    );
                    using var reader = aliasCommand.ExecuteReader();
                    if (reader.Read())
                    {
                        var first = reader.GetString(0);
                        if (!reader.Read())
                            canonical = first;
                    }
                }
            }
            if (canonical == id)
                canonical = null;
            if (canonical == parent)
                continue;
            Execute(
                connection,
                "UPDATE session_catalog SET parent_session_id=$p0 WHERE session_id=$p1",
                canonical,
                id
            );
        }
    }

    public void Dispose()
    {
        lock (gate)
        {
            var connectionString = readerConnectionString;
            Volatile.Write(ref readerConnectionString, null);
            try
            {
                if (snapshot && db is not null)
                    Execute(db, "ROLLBACK");
            }
            finally
            {
                db?.Dispose();
                db = null;
            }
            if (connectionString is not null)
            {
                using var reader = new SqliteConnection(connectionString);
                SqliteConnection.ClearPool(reader);
            }
        }
    }
}
