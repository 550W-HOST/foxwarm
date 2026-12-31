using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Npgsql;

namespace Foxwarm.Hosted.Postgres;

// The file catalog's list, tree, count, group and activity queries. Order keys, keyset
// comparisons and batch limits are the SQLite ones; where SQLite names an index with INDEXED
// BY, the matching index exists and the catalog's EXPLAIN tests check that the plan uses it.
// Results the file catalog returns without an order (restart, approval and wait IDs, sequence
// rows) are in Session ID order here.
internal sealed partial class PgSessionCatalog
{
    // Builds positional parameters for one statement.
    private sealed class Arguments
    {
        private readonly List<object?> values = [];

        internal string Add(object? value)
        {
            values.Add(value);
            return "$" + values.Count;
        }

        internal object?[] ToArray() => values.ToArray();
    }

    private static readonly HashSet<string> IntegerOrderColumns = ["pinned_rank", "archived"];

    // Cursor key parts bound with the column's type, so the comparison stays an index
    // condition. A non-integral value for an integer column (never produced by a cursor this
    // catalog wrote) still compares numerically, as in SQLite.
    private static object?[] CursorArgs(JsonArray key, string[] columns) =>
        key.Select(
                (value, index) =>
                    index == key.Count - 1 ? (object?)Text(value)
                    : SessionCatalog.Number(value) is not { } number ? null
                    : IntegerOrderColumns.Contains(columns[index])
                    && number == Math.Floor(number)
                    && Math.Abs(number) < 9.0E18
                        ? (object)(long)number
                    : number
            )
            .ToArray();

    private static string Keyset(
        Arguments args,
        string[] columns,
        JsonArray after,
        string prefix = ""
    ) =>
        "("
        + string.Join(',', columns.Select(column => prefix + column))
        + ")>("
        + string.Join(',', CursorArgs(after, columns).Select(args.Add))
        + ")";

    public JsonObject[] AcpRows(string agent, string grant, string? cwd, string? exact, string? after)
    {
        if (!Storable(agent) || !Storable(grant) || !Storable(cwd) || !Storable(exact) || !Storable(after))
            return [];
        using (ReadGate())
        {
            const string binding = "metadata_json::json->'acpBinding'";
            const string node = binding + "->>'nodeId'";
            var args = new Arguments();
            var sql = $"SELECT {Columns} FROM session_catalog WHERE agent={args.Add(agent)}"
                + $" AND {binding}->>'grantId'={args.Add(grant)}"
                + $" AND {node}>{args.Add(AcpBinding.Prefix + after)}";
            if (cwd is not null)
                sql += $" AND {binding}->>'cwd'={args.Add(cwd)}";
            if (exact is not null)
                sql += $" AND {node}={args.Add(AcpBinding.Prefix + exact)}";
            sql += $" ORDER BY {node} LIMIT 51";
            return Read(tx => Rows(tx, sql, args.ToArray())).ToArray();
        }
    }

    public string[] RestartIds()
    {
        using (ReadGate())
            return Read(tx =>
                    Strings(
                        tx,
                        "SELECT session_id FROM session_catalog WHERE busy=1 UNION SELECT session_id FROM session_catalog WHERE queue_length>0 UNION SELECT session_id FROM session_catalog WHERE managed_pending_count>0 ORDER BY session_id"
                    )
                )
                .ToArray();
    }

    public string[] PendingApprovalIds()
    {
        using (ReadGate())
            return Read(tx =>
                    Strings(
                        tx,
                        "SELECT session_id FROM session_catalog WHERE question_open>0 AND question_approvals>0 ORDER BY session_id"
                    )
                )
                .ToArray();
    }

    public string[] RecentWaitIds(long activityCutoff)
    {
        using (ReadGate())
            return Read(tx =>
                    Strings(
                        tx,
                        "SELECT session_id FROM session_catalog WHERE recent_rank<=$1 AND wait_present ORDER BY session_id",
                        -(double)activityCutoff
                    )
                )
                .ToArray();
    }

    public long Count(string? agent = null, string? parent = null)
    {
        if (!Storable(agent) || !Storable(parent))
            return 0;
        using (ReadGate())
            return Read(tx =>
                Long(
                    parent is not null
                        ? tx.Scalar(
                            "SELECT session_count FROM catalog_parent_count WHERE parent_key=$1",
                            parent
                        ) ?? 0L
                    : agent is null
                        ? tx.Scalar("SELECT session_count FROM catalog_count") ?? 0L
                    : tx.Scalar(
                        "SELECT session_count FROM catalog_agent_count WHERE agent=$1",
                        agent
                    ) ?? 0L
                )
            );
    }

    public long ArchivedCount(string? agent = null)
    {
        if (!Storable(agent))
            return 0;
        using (ReadGate())
            return Read(tx =>
                Long(
                    (
                        agent is null
                            ? tx.Scalar("SELECT COUNT(*) FROM session_catalog WHERE archived=1")
                            : tx.Scalar("SELECT COUNT(*) FROM session_catalog WHERE agent=$1 AND archived=1", agent)
                    ) ?? 0L
                )
            );
    }

    public JsonObject[] OffsetPage(
        int limit,
        int offset,
        string? agent = null,
        string? parent = null
    )
    {
        if (!Storable(agent) || !Storable(parent))
            return [];
        using (ReadGate())
        {
            var terms = new List<string>();
            var args = new Arguments();
            if (agent is not null)
                terms.Add("agent=" + args.Add(agent));
            if (parent is not null)
                terms.Add("parent_session_id=" + args.Add(parent));
            var sql =
                $"SELECT {Columns} FROM session_catalog"
                + (terms.Count > 0 ? " WHERE " + string.Join(" AND ", terms) : "")
                + " ORDER BY recent_rank,session_id LIMIT "
                + args.Add((long)limit)
                + " OFFSET "
                + args.Add((long)offset);
            return Read(tx => Rows(tx, sql, args.ToArray())).ToArray();
        }
    }

    public CatalogPage Page(
        string mode,
        int limit,
        JsonArray? after,
        bool roots,
        string? agent,
        bool pinnedOnly = false
    )
    {
        if (!Storable(agent))
            return new([], false);
        using (ReadGate())
        {
            var columns = SessionCatalog.OrderColumns(false, mode != "flat-time" && agent is null);
            var terms = new List<string>();
            var args = new Arguments();
            var forest = agent is not null && roots;
            if (agent is not null)
                terms.Add("c.agent=" + args.Add(agent));
            if (pinnedOnly)
                // Grouped Sidebars list the pinned partition alone; every pinned row is a root.
                terms.Add("c.presentation_root=1 AND c.pinned_rank=0");
            else if (forest)
                terms.Add(
                    "(c.parent_session_id IS NULL OR parent.session_id IS NULL OR parent.agent<>c.agent)"
                );
            else if (roots && mode != "flat-time")
                terms.Add("c.presentation_root=1");
            if (after is not null)
                terms.Add(Keyset(args, columns, after, "c."));
            var sql =
                "SELECT c.metadata_json,c.busy,c.queue_length,c.managed_pending_count,c.last_reply_excerpt FROM session_catalog c"
                + (
                    forest
                        ? " LEFT JOIN session_catalog parent ON parent.session_id=c.parent_session_id"
                        : ""
                )
                + (terms.Count > 0 ? " WHERE " + string.Join(" AND ", terms) : "")
                + " ORDER BY "
                + string.Join(',', columns.Select(column => "c." + column))
                + " LIMIT "
                + args.Add((long)limit + 1);
            var rows = Read(tx => Rows(tx, sql, args.ToArray()));
            return new(rows.Take(limit).ToArray(), rows.Count > limit);
        }
    }

    public CatalogChildren[] Children(
        IReadOnlyList<(string Id, JsonArray? After)> requests,
        string mode,
        int limit,
        string? agent,
        IReadOnlyDictionary<string, int>? limits = null
    )
    {
        if (requests.Count == 0)
            return [];
        if (requests.Count > 100)
            throw new InvalidDataException("Catalog child batch exceeds 100 parents.");
        if (agent is not null && mode != "time")
            throw new InvalidDataException("Agent forest children require time mode.");
        int Take(string id) =>
            limits is not null && limits.TryGetValue(id, out var own) ? own : limit;
        using (ReadGate())
        {
            var activity = agent is null && mode != "flat-time";
            var columns = SessionCatalog.OrderColumns(true, activity);
            var args = new Arguments();
            var branches = new List<string>();
            var grouped = new Dictionary<string, List<JsonObject>>(StringComparer.Ordinal);
            var totals = new Dictionary<string, long>(StringComparer.Ordinal);
            if (Storable(agent))
            {
                foreach (var request in requests.Where(request => Storable(request.Id)))
                {
                    // A per-parent limit sizes that parent's window; others use the shared limit.
                    var where =
                        "parent_session_id="
                        + args.Add(request.Id)
                        + (agent is null ? " AND pinned=0" : " AND agent=" + args.Add(agent));
                    if (request.After is not null)
                        where += " AND " + Keyset(args, columns, request.After);
                    branches.Add(
                        $"(SELECT {Columns},parent_session_id FROM session_catalog WHERE {where} ORDER BY {string.Join(',', columns)} LIMIT {args.Add((long)Take(request.Id) + 1)})"
                    );
                }
                if (branches.Count > 0)
                    Read(tx =>
                    {
                        using var command = Command(tx, 
                            string.Join(" UNION ALL ", branches),
                            args.ToArray()
                        );
                        using var reader = command.ExecuteReader();
                        while (reader.Read())
                        {
                            var parent = reader.GetString(5);
                            if (!grouped.TryGetValue(parent, out var group))
                                grouped[parent] = group = [];
                            group.Add(ReadRow(reader));
                        }
                        return true;
                    });
                totals = ChildCounts(requests.Select(request => request.Id).ToArray(), agent);
            }
            return requests
                .Select(request =>
                {
                    var group = grouped.GetValueOrDefault(request.Id) ?? [];
                    var take = Take(request.Id);
                    return new CatalogChildren(
                        request.Id,
                        group.Take(take).ToArray(),
                        totals.GetValueOrDefault(request.Id),
                        group.Count > take
                    );
                })
                .ToArray();
        }
    }

    public Dictionary<string, long> ChildCounts(string[] ids, string? agent = null)
    {
        var result = new Dictionary<string, long>(StringComparer.Ordinal);
        if (ids.Length == 0)
            return result;
        if (ids.Length > 4096)
            throw new InvalidDataException("Catalog child counts exceed 4096 IDs.");
        var keys = StorableIds(ids);
        if (keys.Length == 0 || !Storable(agent))
            return result;
        using (ReadGate())
            return Read(tx =>
            {
                using var command = agent is null
                    ? Command(tx, 
                        "SELECT parent_key,unpinned_session_count FROM catalog_parent_count WHERE parent_key = ANY($1)",
                        TextArray(keys)
                    )
                    : Command(tx, 
                        "SELECT parent_key,session_count FROM catalog_parent_agent_count WHERE agent=$1 AND parent_key = ANY($2)",
                        agent,
                        TextArray(keys)
                    );
                using var reader = command.ExecuteReader();
                while (reader.Read())
                    result[reader.GetString(0)] = reader.GetInt64(1);
                return result;
            });
    }

    public Dictionary<string, JsonObject> Scopes(string[] ids)
    {
        var result = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        if (ids.Length == 0)
            return result;
        if (ids.Length > 200)
            throw new InvalidDataException("Scope batch exceeds 200 IDs.");
        var keys = StorableIds(ids);
        if (keys.Length == 0)
            return result;
        using (ReadGate())
            return Read(tx =>
            {
                using var command = Command(tx, 
                    "SELECT c.session_id,c.parent_session_id,parent.agent,c.pinned,c.agent FROM session_catalog c LEFT JOIN session_catalog parent ON parent.session_id=c.parent_session_id WHERE c.session_id = ANY($1)",
                    TextArray(keys)
                );
                using var reader = command.ExecuteReader();
                while (reader.Read())
                    result[reader.GetString(0)] = new JsonObject
                    {
                        ["parentSessionId"] = reader.IsDBNull(1) ? null : reader.GetString(1),
                        ["parentAgent"] = reader.IsDBNull(2) ? null : reader.GetString(2),
                        ["pinned"] = reader.GetInt64(3) == 1,
                        ["agent"] = reader.GetString(4),
                    };
                return result;
            });
    }

    public Dictionary<string, JsonObject> ResolveMany(string[] ids)
    {
        if (ids.Length == 0)
            return new(StringComparer.Ordinal);
        if (ids.Length > 200)
            throw new InvalidDataException("Alias batch exceeds 200 IDs.");
        // IDs and aliases are two statements; a Session moved between them must not appear in both.
        return Exact(tx =>
        {
            var exact = GetMany(ids)
                .Select(row => Text(row["id"])!)
                .ToHashSet(StringComparer.Ordinal);
            var result = ids.Distinct(StringComparer.Ordinal)
                .ToDictionary(
                    id => id,
                    id =>
                        exact.Contains(id)
                            ? new JsonObject { ["kind"] = "exact", ["sessionId"] = id }
                            : new JsonObject { ["kind"] = "missing" },
                    StringComparer.Ordinal
                );
            var keys = StorableIds(ids);
            if (keys.Length == 0)
                return result;
            using var command = Command(tx,
                "SELECT alias,session_id FROM session_alias WHERE alias = ANY($1) ORDER BY alias,session_id",
                TextArray(keys)
            );
            using var reader = command.ExecuteReader();
            var owners = new Dictionary<string, JsonArray>(StringComparer.Ordinal);
            while (reader.Read())
            {
                var alias = reader.GetString(0);
                if (!owners.TryGetValue(alias, out var owner))
                    owners[alias] = owner = new();
                if (owner.Count < 2)
                    owner.Add((JsonNode?)reader.GetString(1));
            }
            foreach (var (alias, owner) in owners)
                if (!exact.Contains(alias))
                    result[alias] =
                        owner.Count == 1
                            ? new JsonObject
                            {
                                ["kind"] = "alias",
                                ["sessionId"] = owner[0]!.DeepClone(),
                            }
                            : new JsonObject { ["kind"] = "ambiguous", ["sessionIds"] = owner };
            return result;
        }, snapshot: true);
    }

    public Dictionary<string, string[]> Paths(string[] ids)
    {
        if (ids.Length == 0)
            return new(StringComparer.Ordinal);
        if (ids.Length > 100)
            throw new InvalidDataException("Path batch exceeds 100 IDs.");
        var keys = StorableIds(ids);
        if (keys.Length == 0)
            return new(StringComparer.Ordinal);
        const string sql = """
            WITH RECURSIVE paths(focus_id,session_id,parent_session_id,depth,trail) AS (
            SELECT session_id,session_id,parent_session_id,0,ARRAY[session_id] FROM session_catalog WHERE session_id = ANY($1)
            UNION ALL SELECT paths.focus_id,parent.session_id,parent.parent_session_id,paths.depth+1,paths.trail||parent.session_id
            FROM paths JOIN session_catalog parent ON parent.session_id=paths.parent_session_id
            WHERE paths.depth<127 AND parent.session_id <> ALL(paths.trail))
            SELECT focus_id,session_id,depth FROM paths ORDER BY focus_id,depth DESC
            """;
        using (ReadGate())
            return Read(tx =>
            {
                using var command = Command(tx, sql, TextArray(keys));
                using var reader = command.ExecuteReader();
                var result = new Dictionary<string, List<string>>(StringComparer.Ordinal);
                while (reader.Read())
                {
                    var focus = reader.GetString(0);
                    if (!result.TryGetValue(focus, out var path))
                        result[focus] = path = [];
                    path.Add(reader.GetString(1));
                }
                return result.ToDictionary(
                    pair => pair.Key,
                    pair => pair.Value.ToArray(),
                    StringComparer.Ordinal
                );
            });
    }

    public JsonObject Summary() => Summary(out _);

    public JsonObject Summary(out long costCount)
    {
        var keys = new[]
        {
            "total",
            "busy",
            "queued",
            "managed",
            "cachedTokens",
            "inputTokens",
            "outputTokens",
        };
        (long[] Counts, double Cost, long CostCount) values;
        using (ReadGate())
            values = Read(tx =>
            {
                using var command = Command(tx, 
                    "SELECT session_count,busy_count,queued_count,managed_count,cached_tokens,input_tokens,output_tokens,cost,cost_count FROM catalog_count"
                );
                using var reader = command.ExecuteReader();
                // No row yet: the tenant never had a Session, like the file catalog's zero row.
                if (!reader.Read())
                    return (new long[keys.Length], 0d, 0L);
                return (
                    Enumerable.Range(0, keys.Length).Select(reader.GetInt64).ToArray(),
                    reader.GetDouble(7),
                    reader.GetInt64(8)
                );
            });
        var result = new JsonObject();
        for (var index = 0; index < keys.Length; index++)
            result[keys[index]] = values.Counts[index];
        costCount = values.CostCount;
        if (costCount > 0)
            result["cost"] = values.Cost;
        return result;
    }

    public Dictionary<string, (int Total, int Active, int Queued, int Waiting)> AgentActivityCounts(AttentionWindow window)
    {
        using (ReadGate())
            return Read(tx =>
            {
                var result = new Dictionary<string, (int Total, int Active, int Queued, int Waiting)>(
                    StringComparer.Ordinal
                );
                using (var command = Command(tx, "SELECT agent,session_count FROM catalog_agent_count"))
                using (var reader = command.ExecuteReader())
                    while (reader.Read())
                        result[reader.GetString(0)] = (checked((int)reader.GetInt64(1)), 0, 0, 0);
                using (
                    var command = Command(tx, 
                        "SELECT agent,COUNT(*) FROM session_catalog WHERE busy=1 GROUP BY agent"
                    )
                )
                using (var reader = command.ExecuteReader())
                    while (reader.Read())
                    {
                        var agent = reader.GetString(0);
                        var value = result[agent];
                        result[agent] = (value.Total, checked((int)reader.GetInt64(1)), value.Queued, 0);
                    }
                using (
                    var command = Command(tx, 
                        "SELECT agent,COUNT(*) FROM session_catalog WHERE queue_length>0 GROUP BY agent"
                    )
                )
                using (var reader = command.ExecuteReader())
                    while (reader.Read())
                    {
                        var agent = reader.GetString(0);
                        var value = result[agent];
                        result[agent] = (value.Total, value.Active, checked((int)reader.GetInt64(1)), 0);
                    }
                using (
                    var command = Command(tx,
                        $"SELECT agent,COUNT(*) FROM session_catalog WHERE (question_open>0 OR {ShownWait(1)}) AND busy=0 GROUP BY agent",
                        (double)window.Since,
                        (double)window.Now
                    )
                )
                using (var reader = command.ExecuteReader())
                    while (reader.Read())
                    {
                        var agent = reader.GetString(0);
                        var value = result[agent];
                        result[agent] = (value.Total, value.Active, value.Queued, checked((int)reader.GetInt64(1)));
                    }
                return result;
            });
    }

    public Dictionary<string, double> AgentLastActivity()
    {
        using (ReadGate())
            return Read(tx =>
            {
                using var command = Command(tx, "SELECT agent,MIN(recent_rank) FROM session_catalog GROUP BY agent");
                using var reader = command.ExecuteReader();
                var result = new Dictionary<string, double>(StringComparer.Ordinal);
                while (reader.Read()) result[reader.GetString(0)] = -reader.GetDouble(1);
                return result;
            });
    }

    public JsonArray NodeCounts() => CountsBy("node", "SELECT current_node,session_count FROM catalog_node_count ORDER BY current_node");
    public JsonArray AgentCounts() => CountsBy("agent", "SELECT agent,session_count FROM catalog_agent_count ORDER BY agent");

    public IReadOnlyList<(string? Model, long Count)> ModelSelectionCounts()
    {
        using (ReadGate())
            return Read(tx =>
            {
                using var command = Command(
                    tx,
                    "SELECT metadata_json::json->>'model',COUNT(*) FROM session_catalog WHERE metadata_json::json->>'runtime' IS NULL GROUP BY 1"
                );
                using var reader = command.ExecuteReader();
                var result = new List<(string?, long)>();
                while (reader.Read())
                    result.Add((reader.IsDBNull(0) ? null : reader.GetString(0), reader.GetInt64(1)));
                return result;
            });
    }

    private JsonArray CountsBy(string key, string sql)
    {
        using (ReadGate())
            return Read(tx =>
            {
                using var command = Command(tx, sql);
                using var reader = command.ExecuteReader();
                var result = new JsonArray();
                while (reader.Read())
                    result.Add(
                        new JsonObject
                        {
                            [key] = reader.GetString(0),
                            ["count"] = reader.GetInt64(1),
                        }
                    );
                return result;
            });
    }

    // UNION discards rows already produced, so a legacy cycle ends the recursion.
    private const string DescendantCte =
        "WITH RECURSIVE subtree(session_id) AS (SELECT $1::text COLLATE \"C\" UNION SELECT child.session_id FROM session_catalog child JOIN subtree ON child.parent_session_id=subtree.session_id) ";

    public (JsonObject Summary, JsonObject[] Rows, long CostCount) Descendants(
        string id,
        int limit,
        int offset = 0
    )
    {
        var summary = new JsonObject
        {
            ["total"] = 0,
            ["busy"] = 0,
            ["queued"] = 0,
            ["cachedTokens"] = 0,
            ["inputTokens"] = 0,
            ["outputTokens"] = 0,
        };
        if (!Storable(id))
            return (summary, [], 0);
        var sql =
            DescendantCte
            + $"""
                , descendants AS (SELECT c.*,count(*) OVER() total,(sum(c.busy) OVER())::bigint busyTotal,
                (sum(CASE WHEN c.queue_length>0 THEN 1 ELSE 0 END) OVER())::bigint queuedTotal,
                (sum(c.cached_tokens) OVER())::bigint cachedTokens,(sum(c.input_tokens) OVER())::bigint inputTokens,(sum(c.output_tokens) OVER())::bigint outputTokens,
                sum(c.cost) OVER() costTotal,count(c.cost) OVER() costCount
                FROM session_catalog c JOIN subtree s ON s.session_id=c.session_id WHERE c.session_id<>$1)
                SELECT {Columns},total,busyTotal,queuedTotal,cachedTokens,inputTokens,outputTokens,costTotal,costCount FROM descendants ORDER BY recent_rank,session_id LIMIT $2 OFFSET $3
                """;
        var keys = summary.Select(pair => pair.Key).ToArray();
        using (ReadGate())
            return Read(tx =>
            {
                var rows = new List<JsonObject>();
                long costCount = 0;
                void ReadPage(int take, int skip, bool summaryOnly = false)
                {
                    using var command = Command(tx, sql, id, (long)take, (long)skip);
                    using var reader = command.ExecuteReader();
                    if (!reader.Read())
                        return;
                    for (var index = 0; index < keys.Length; index++)
                        summary[keys[index]] = reader.GetInt64(index + 5);
                    costCount = reader.GetInt64(12);
                    if (costCount > 0)
                        summary["cost"] = reader.GetDouble(11);
                    if (!summaryOnly)
                        do { rows.Add(ReadRow(reader)); } while (reader.Read());
                }
                ReadPage(limit, offset);
                // The aggregate travels on every result row, even for a one-row lookup.
                if (rows.Count == 0 && offset > 0)
                    ReadPage(1, 0, summaryOnly: true);
                return (summary, rows.ToArray(), costCount);
            });
    }

    public (string[] Ids, int Total) ActiveDescendants(string id, string[] active, string[] local, AttentionWindow window, int limit)
    {
        if (!Storable(id))
            return ([], 0);
        const string failed = "COALESCE(NOT wait_present AND metadata_json::json->'meta'->>'llmFailed'='true',false)";
        var sql =
            DescendantCte
            + $"""
                SELECT c.session_id,count(*) OVER() FROM session_catalog c JOIN subtree s ON s.session_id=c.session_id
                WHERE c.session_id<>$1 AND (c.session_id = ANY($5) OR NOT (c.session_id = ANY($6)) AND (question_open>0 OR queue_length>0 OR {ShownWait(2)} OR {failed}))
                ORDER BY {failed},recent_rank,c.session_id LIMIT $4
                """;
        using (ReadGate())
            return Read(tx =>
            {
                using var command = Command(
                    tx,
                    sql,
                    id,
                    (double)window.Since,
                    (double)window.Now,
                    (long)limit,
                    TextArray(StorableIds(active)),
                    TextArray(StorableIds(local))
                );
                using var reader = command.ExecuteReader();
                var ids = new List<string>();
                var total = 0;
                while (reader.Read())
                {
                    ids.Add(reader.GetString(0));
                    total = checked((int)reader.GetInt64(1));
                }
                return (ids.ToArray(), total);
            });
    }

    public HashSet<string> FilterDescendants(string id, string[] candidates)
    {
        var result = new HashSet<string>(StringComparer.Ordinal);
        var keys = StorableIds(candidates);
        if (keys.Length == 0 || !Storable(id))
            return result;
        using (ReadGate())
            return Read(tx =>
            {
                result.UnionWith(
                    Strings(
                        tx,
                        DescendantCte
                            + "SELECT session_id FROM subtree WHERE session_id<>$1 AND session_id = ANY($2)",
                        id,
                        TextArray(keys)
                    )
                );
                return result;
            });
    }

    public Dictionary<string, DescendantActivity> DescendantActivity(
        string[] roots,
        string[] busy,
        string[] waiting,
        string[] running,
        string[] local,
        AttentionWindow window
    )
    {
        var result = roots.ToDictionary(id => id, _ => default(DescendantActivity), StringComparer.Ordinal);
        var rootKeys = StorableIds(roots);
        if (rootKeys.Length == 0)
            return result;
        // Local owners report their own state; persisted open requests, waits and queues count for
        // the others.
        var sql = $$"""
            WITH RECURSIVE start(id,parent,is_busy,is_waiting,is_running) AS (
            SELECT session_id,parent_session_id,session_id = ANY($3),session_id = ANY($4),session_id = ANY($5) FROM session_catalog WHERE session_id = ANY($3) OR session_id = ANY($4) OR session_id = ANY($5)
            UNION ALL SELECT session_id,parent_session_id,false,true,false FROM session_catalog WHERE question_open>0 AND NOT (session_id = ANY($6))
            UNION ALL SELECT session_id,parent_session_id,false,false,true FROM session_catalog WHERE {{ShownWait(1)}} AND metadata_json::json#>'{meta,wait,waitQuestionIds}' IS NULL AND COALESCE(question_open,0)<=0 AND NOT (session_id = ANY($6))
            UNION ALL SELECT session_id,parent_session_id,false,false,true FROM session_catalog WHERE queue_length>0 AND {{ShownWait(1)}} IS NOT TRUE AND (wait_present OR metadata_json::json->'meta'->>'llmFailed' IS DISTINCT FROM 'true') AND COALESCE(question_open,0)<=0 AND NOT (session_id = ANY($6))),
            ancestors(start_id,is_busy,is_waiting,is_running,session_id,parent_session_id,trail) AS (
            SELECT id,is_busy,is_waiting,is_running,id,parent,ARRAY[id] FROM start
            UNION ALL SELECT a.start_id,a.is_busy,a.is_waiting,a.is_running,p.session_id,p.parent_session_id,a.trail||p.session_id FROM ancestors a JOIN session_catalog p ON p.session_id=a.parent_session_id
            WHERE p.session_id <> ALL(a.trail))
            SELECT session_id,count(DISTINCT start_id) FILTER (WHERE is_busy),count(DISTINCT start_id) FILTER (WHERE is_waiting),count(DISTINCT start_id) FILTER (WHERE is_running) FROM ancestors
            WHERE session_id<>start_id AND session_id = ANY($7) GROUP BY session_id
            """;
        using (ReadGate())
            return Read(tx =>
            {
                using var command = Command(
                    tx,
                    sql,
                    (double)window.Since,
                    (double)window.Now,
                    TextArray(StorableIds(busy)),
                    TextArray(StorableIds(waiting)),
                    TextArray(StorableIds(running)),
                    TextArray(StorableIds(local)),
                    TextArray(rootKeys)
                );
                using var reader = command.ExecuteReader();
                while (reader.Read())
                    result[reader.GetString(0)] = new DescendantActivity(
                        checked((int)reader.GetInt64(1)),
                        checked((int)reader.GetInt64(2)),
                        checked((int)reader.GetInt64(3))
                    );
                return result;
            });
    }

    // ---- Groups -------------------------------------------------------------------------

    private static string GroupColumn(string by) =>
        by switch
        {
            "agent" => "agent",
            "node" => "current_node",
            _ => throw new InvalidDataException("Unknown Session group."),
        };

    public Dictionary<string, long> GroupCounts(string by, bool tree)
    {
        var column = GroupColumn(by);
        var sql =
            by == "agent"
                ? tree
                    ? "SELECT agent,session_count FROM catalog_parent_agent_count WHERE parent_key=''"
                    : "SELECT agent,session_count FROM catalog_agent_count"
                : tree
                    ? "SELECT current_node,root_count FROM catalog_node_count"
                    : "SELECT current_node,session_count FROM catalog_node_count";
        // Every pinned row is a presentation root; the pinned range of the root index is small.
        var pinned =
            $"SELECT {column},count(*) FROM session_catalog WHERE presentation_root=1 AND pinned_rank=0"
            + (tree ? " AND parent_session_id IS NULL" : "")
            + $" GROUP BY {column}";
        using (ReadGate())
            return Read(tx =>
            {
                var counts = new Dictionary<string, long>(StringComparer.Ordinal);
                using (var command = Command(tx, sql))
                using (var reader = command.ExecuteReader())
                    while (reader.Read())
                        counts[reader.GetString(0)] = reader.GetInt64(1);
                using (var command = Command(tx, pinned))
                using (var reader = command.ExecuteReader())
                    while (reader.Read())
                        if (counts.TryGetValue(reader.GetString(0), out var total))
                            counts[reader.GetString(0)] = total - reader.GetInt64(1);
                return counts.Where(pair => pair.Value > 0).ToDictionary(StringComparer.Ordinal);
            });
    }

    public CatalogPage GroupPage(
        string by,
        string key,
        string mode,
        int limit,
        JsonArray? after
    )
    {
        var column = GroupColumn(by);
        var tree = mode != "flat-time";
        if (!Storable(key))
            return new([], false);
        using (ReadGate())
        {
            // Tree modes order members by subtree activity, Flat by each Session's own time.
            var columns = SessionCatalog.OrderColumns(true, tree);
            var args = new Arguments();
            // Both term forms are stated so either the partial or the generated-column index applies.
            var terms = new List<string> { $"{column}={args.Add(key)}", "pinned=0", "pinned_rank=1" };
            if (tree)
                terms.Add("parent_session_id IS NULL AND presentation_root=1");
            if (after is not null)
                terms.Add(Keyset(args, columns, after));
            var sql =
                $"SELECT {Columns} FROM session_catalog WHERE "
                + string.Join(" AND ", terms)
                + " ORDER BY "
                + string.Join(',', columns)
                + " LIMIT "
                + args.Add((long)limit + 1);
            var rows = Read(tx => Rows(tx, sql, args.ToArray()));
            return new(rows.Take(limit).ToArray(), rows.Count > limit);
        }
    }

    private Dictionary<string, T> GroupActivity<T>(string by, bool tree, string[] keys,
        Func<string, string, string> query, Func<NpgsqlDataReader, T> read, params object?[] values)
    {
        PgTx.ValidateParameterList(values);
        if (keys.Length > 100) throw new InvalidDataException("Group batch exceeds 100 keys.");
        var column = GroupColumn(by);
        if (keys.Length == 0) return new(StringComparer.Ordinal);
        var terms = $"{column}=g.key AND pinned=0 AND pinned_rank=1" + (tree ? " AND parent_session_id IS NULL" : "");
        var rank = tree ? "subtree_rank" : "recent_rank";
        using (ReadGate())
            return Read(tx =>
            {
                var result = new Dictionary<string, T>(StringComparer.Ordinal);
                using var command = Command(tx, "SELECT g.key, a.value FROM unnest($1::text[]) g(key) CROSS JOIN LATERAL ("
                    + query(terms, rank) + ") a WHERE a.value IS NOT NULL", [TextArray(StorableIds(keys)), .. values]);
                using var reader = command.ExecuteReader();
                while (reader.Read()) result[reader.GetString(0)] = read(reader);
                return result;
            });
    }

    public Dictionary<string, double> GroupTimes(string by, bool tree, string[] keys) =>
        GroupActivity(by, tree, keys, (terms, rank) =>
            $"SELECT -LEAST((SELECT {rank} FROM session_catalog WHERE {terms} AND archived=0 ORDER BY {rank} LIMIT 1),"
            + $"(SELECT {rank} FROM session_catalog WHERE {terms} AND archived=1 ORDER BY {rank} LIMIT 1)) AS value",
            reader => reader.GetDouble(1));

    public Dictionary<string, int> RecentGroupCounts(string by, bool tree, string[] keys, double since, int cap)
    {
        var counts = GroupActivity(by, tree, keys, (terms, rank) =>
            $"SELECT count(*)::integer AS value FROM (SELECT 1 FROM session_catalog WHERE {terms} AND archived=0 AND {rank}<=$2 LIMIT $3) recent",
            reader => reader.GetInt32(1), -since, cap);
        // A key PostgreSQL cannot store has no members, just like an absent group.
        foreach (var key in keys) counts.TryAdd(key, 0);
        return counts;
    }

    public Dictionary<string, string> GroupKeys(string[] ids, string by)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        if (ids.Length == 0)
            return result;
        if (ids.Length > 200)
            throw new InvalidDataException("Group key batch exceeds 200 IDs.");
        var column = GroupColumn(by);
        var keys = StorableIds(ids);
        if (keys.Length == 0)
            return result;
        using (ReadGate())
            return Read(tx =>
            {
                using var command = Command(tx, 
                    $"SELECT session_id,{column} FROM session_catalog WHERE session_id = ANY($1)",
                    TextArray(keys)
                );
                using var reader = command.ExecuteReader();
                while (reader.Read())
                    result[reader.GetString(0)] = reader.GetString(1);
                return result;
            });
    }

    // ---- Activity -----------------------------------------------------------------------

    public Dictionary<string, double> SubtreeTimes(string[] ids)
    {
        var result = new Dictionary<string, double>(StringComparer.Ordinal);
        if (ids.Length == 0)
            return result;
        if (ids.Length > 200)
            throw new InvalidDataException("Subtree activity batch exceeds 200 IDs.");
        var keys = StorableIds(ids);
        if (keys.Length == 0)
            return result;
        using (ReadGate())
            return Read(tx =>
            {
                using var command = Command(tx, 
                    "SELECT session_id,subtree_time FROM session_catalog WHERE session_id = ANY($1)",
                    TextArray(keys)
                );
                using var reader = command.ExecuteReader();
                while (reader.Read())
                    result[reader.GetString(0)] = reader.GetDouble(1);
                return result;
            });
    }

    public Dictionary<string, int> RecentChildCounts(string[] parents, double since, int cap)
    {
        var result = new Dictionary<string, int>(StringComparer.Ordinal);
        if (parents.Length == 0)
            return result;
        if (parents.Length > 100)
            throw new InvalidDataException("Recent child count batch exceeds 100 parents.");
        var keys = StorableIds(parents);
        if (keys.Length == 0)
            return result;
        using (ReadGate())
        {
            var args = new Arguments();
            var rank = args.Add(-since);
            var take = args.Add((long)cap);
            var branches = keys.Select(parent =>
            {
                var name = args.Add(parent);
                return $"SELECT {name}::text AS parent,(SELECT count(*) FROM (SELECT 1 FROM session_catalog WHERE parent_session_id={name} AND pinned=0 AND archived=0 AND subtree_rank<={rank} LIMIT {take}) recent) AS recent";
            });
            var sql = string.Join(" UNION ALL ", branches);
            return Read(tx =>
            {
                using var command = Command(tx, sql, args.ToArray());
                using var reader = command.ExecuteReader();
                while (reader.Read())
                    result[reader.GetString(0)] = checked((int)reader.GetInt64(1));
                return result;
            });
        }
    }
}
