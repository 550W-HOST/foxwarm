using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Sessions;

internal sealed record CatalogPage(JsonObject[] Rows, bool HasMore);

internal sealed record CatalogChildren(string Parent, JsonObject[] Rows, long Total, bool HasMore);

internal sealed partial class SessionCatalog
{
    public string[] RestartIds()
    {
        using (ReadGate())
        {
            EnsureInitialized();
            using var command = Command(
                db!,
                "SELECT session_id FROM session_catalog WHERE busy=1 UNION SELECT session_id FROM session_catalog WHERE queue_length>0 UNION SELECT session_id FROM session_catalog WHERE managed_pending_count>0"
            );
            using var reader = command.ExecuteReader();
            var ids = new List<string>();
            while (reader.Read())
                ids.Add(reader.GetString(0));
            return ids.ToArray();
        }
    }

    // Sessions whose last save announced pending tool approvals. No approval survives a restart,
    // so startup loads these owners to expire the records and settle the projection. The open
    // condition keeps the lookup on the question presence index.
    public string[] PendingApprovalIds()
    {
        using (ReadGate())
        {
            EnsureInitialized();
            using var command = Command(
                db!,
                "SELECT session_id FROM session_catalog WHERE json_extract(metadata_json,'$.meta.questions.open')>0 AND json_extract(metadata_json,'$.meta.questions.approvals')>0"
            );
            using var reader = command.ExecuteReader();
            var ids = new List<string>();
            while (reader.Read())
                ids.Add(reader.GetString(0));
            return ids.ToArray();
        }
    }

    public string[] RecentWaitIds(long activityCutoff)
    {
        using (ReadGate())
        {
            EnsureInitialized();
            const string sql =
                "SELECT session_id FROM session_catalog WHERE recent_rank<=-$p0 AND json_type(metadata_json,'$.meta.wait.id')='text'";
            using var command = Command(db!, sql, activityCutoff);
            using var reader = command.ExecuteReader();
            var ids = new List<string>();
            while (reader.Read())
                ids.Add(reader.GetString(0));
            QueryObserved?.Invoke(sql, ids.Count);
            return ids.ToArray();
        }
    }

    // Tree-mode Sidebar queries rank by subtree activity; Flat, Architecture and every other
    // reader keep ranking by the row's own last message time.
    internal static string[] OrderColumns(bool child = false, bool activity = false)
    {
        var rank = activity ? "subtree_rank" : "recent_rank";
        return child ? ["archived", rank, "session_id"] : ["pinned_rank", "archived", rank, "session_id"];
    }

    private static object?[] CursorArgs(JsonArray key) =>
        key.Select((value, index) => index == key.Count - 1 ? (object?)Text(value) : Number(value))
            .ToArray();

    public long Count(string? agent = null, string? parent = null)
    {
        using (ReadGate())
        {
            EnsureInitialized();
            return Convert.ToInt64(
                parent is not null
                    ? Scalar(
                        db!,
                        "SELECT session_count FROM catalog_parent_count WHERE parent_key=$p0",
                        parent
                    ) ?? 0
                : agent is null
                    ? Scalar(db!, "SELECT session_count FROM catalog_count WHERE singleton=1")
                : Scalar(
                    db!,
                    "SELECT session_count FROM catalog_agent_count WHERE agent=$p0",
                    agent
                ) ?? 0
            );
        }
    }

    public long ArchivedCount(string? agent = null)
    {
        lock (gate)
        {
            EnsureInitialized();
            return Convert.ToInt64(
                agent is null
                    ? Scalar(db!, "SELECT COUNT(*) FROM session_catalog WHERE archived=1")
                    : Scalar(db!, "SELECT COUNT(*) FROM session_catalog WHERE agent=$p0 AND archived=1", agent)
            );
        }
    }

    public JsonObject[] OffsetPage(
        int limit,
        int offset,
        string? agent = null,
        string? parent = null
    )
    {
        using (ReadGate())
        {
            var terms = new List<string>();
            var args = new List<object?>();
            string Param(object? value)
            {
                args.Add(value);
                return "$p" + (args.Count - 1);
            }
            if (agent is not null)
                terms.Add("agent=" + Param(agent));
            if (parent is not null)
                terms.Add("parent_session_id=" + Param(parent));
            return Rows(
                    $"SELECT {Columns} FROM session_catalog"
                        + (terms.Count > 0 ? " WHERE " + string.Join(" AND ", terms) : "")
                        + " ORDER BY recent_rank,session_id LIMIT "
                        + Param(limit)
                        + " OFFSET "
                        + Param(offset),
                    args.ToArray()
                )
                .ToArray();
        }
    }

    internal static string EmptyFilter(bool? empty) =>
        empty switch
        {
            true => " AND message_count=0 AND busy=0 AND queue_length=0",
            false => " AND (message_count>0 OR busy=1 OR queue_length>0)",
            null => "",
        };

    /// <summary>Unarchived top-level Sessions of one Agent, most recent first.</summary>
    public JsonObject[] AgentRoots(string agent, int limit, bool? empty = null)
    {
        using (ReadGate())
            return Rows(
                    $"SELECT {Columns} FROM session_catalog WHERE agent=$p0 AND parent_session_id IS NULL AND archived=0{EmptyFilter(empty)} ORDER BY recent_rank,session_id LIMIT $p1",
                    agent,
                    limit
                )
                .ToArray();
    }

    /// <summary>
    /// The Sessions of a subtree, its root included, whose persisted projection holds open
    /// questions or pending approvals; most recent first.
    /// </summary>
    public string[] SubtreeQuestionSessions(string root, int limit)
    {
        using (ReadGate())
        {
            EnsureInitialized();
            var sql =
                DescendantCte
                + "SELECT c.session_id FROM session_catalog c JOIN subtree s ON s.session_id=c.session_id WHERE json_extract(c.metadata_json,'$.meta.questions.open')>0 ORDER BY c.recent_rank,c.session_id LIMIT $p1";
            using var command = Command(db!, sql, root, limit);
            using var reader = command.ExecuteReader();
            var result = new List<string>();
            while (reader.Read())
                result.Add(reader.GetString(0));
            QueryObserved?.Invoke(sql, result.Count);
            return result.ToArray();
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
        using (ReadGate())
        {
            var columns = OrderColumns(false, mode != "flat-time" && agent is null);
            var terms = new List<string>();
            var args = new List<object?>();
            string Param(object? value)
            {
                args.Add(value);
                return "$p" + (args.Count - 1);
            }
            var forest = agent is not null && roots;
            if (agent is not null)
                terms.Add("c.agent=" + Param(agent));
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
                terms.Add(
                    "("
                        + string.Join(',', columns.Select(column => "c." + column))
                        + ")>("
                        + string.Join(',', CursorArgs(after).Select(Param))
                        + ")"
                );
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
                + Param(limit + 1);
            var rows = Rows(sql, args.ToArray());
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
        using (ReadGate())
        {
            EnsureInitialized();
            var activity = agent is null && mode != "flat-time";
            var columns = OrderColumns(true, activity);
            var args = new List<object?>();
            var branches = new List<string>();
            string Param(object? value)
            {
                args.Add(value);
                return "$p" + (args.Count - 1);
            }
            var index =
                agent is not null ? "idx_session_catalog_parent_agent_architecture"
                : !activity ? "idx_session_catalog_parent_time"
                : "idx_session_catalog_parent_activity";
            foreach (var request in requests)
            {
                // A per-parent limit sizes that parent's window; others use the shared limit.
                var take = limits is not null && limits.TryGetValue(request.Id, out var own)
                    ? own
                    : limit;
                var where =
                    "parent_session_id="
                    + Param(request.Id)
                    + (agent is null ? " AND pinned=0" : " AND agent=" + Param(agent));
                if (request.After is not null)
                    where +=
                        " AND ("
                        + string.Join(',', columns)
                        + ")>("
                        + string.Join(',', CursorArgs(request.After).Select(Param))
                        + ")";
                branches.Add(
                    $"SELECT * FROM (SELECT {Columns},parent_session_id FROM session_catalog INDEXED BY {index} WHERE {where} ORDER BY {string.Join(',', columns)} LIMIT {Param(take + 1)})"
                );
            }
            var sql = string.Join(" UNION ALL ", branches);
            var grouped = new Dictionary<string, List<JsonObject>>(StringComparer.Ordinal);
            var count = 0;
            using (var command = Command(db!, sql, args.ToArray()))
            using (var reader = command.ExecuteReader())
                while (reader.Read())
                {
                    var parent = reader.GetString(5);
                    if (!grouped.TryGetValue(parent, out var group))
                        grouped[parent] = group = [];
                    var row = JsonNode.Parse(reader.GetString(0))!.AsObject();
                    row["busy"] = reader.GetInt64(1) == 1;
                    row["queueLength"] = reader.GetInt64(2);
                    row["managedPendingCount"] = reader.GetInt64(3);
                    if (reader.IsDBNull(4))
                        row.Remove("lastReplyExcerpt");
                    else
                        row["lastReplyExcerpt"] = reader.GetString(4);
                    group.Add(row);
                    count++;
                }
            QueryObserved?.Invoke(sql, count);
            var totals = ChildCounts(requests.Select(request => request.Id).ToArray(), agent);
            return requests
                .Select(request =>
                {
                    var group = grouped.GetValueOrDefault(request.Id) ?? [];
                    var take = limits is not null && limits.TryGetValue(request.Id, out var own)
                        ? own
                        : limit;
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
        if (ids.Length == 0)
            return new(StringComparer.Ordinal);
        if (ids.Length > 4096)
            throw new InvalidDataException("Catalog child counts exceed 4096 IDs.");
        using (ReadGate())
        {
            EnsureInitialized();
            var args = (
                agent is null ? ids.Cast<object?>() : new object?[] { agent }.Concat(ids)
            ).ToArray();
            var sql = agent is null
                ? $"SELECT parent_key,unpinned_session_count FROM catalog_parent_count WHERE parent_key IN ({Parameters(ids.Length)})"
                : $"SELECT parent_key,session_count FROM catalog_parent_agent_count WHERE agent=$p0 AND parent_key IN ({Parameters(ids.Length, 1)})";
            using var command = Command(db!, sql, args);
            using var reader = command.ExecuteReader();
            var result = new Dictionary<string, long>(StringComparer.Ordinal);
            while (reader.Read())
                result[reader.GetString(0)] = reader.GetInt64(1);
            QueryObserved?.Invoke(sql, result.Count);
            return result;
        }
    }

    public Dictionary<string, JsonObject> Scopes(string[] ids)
    {
        if (ids.Length == 0)
            return new(StringComparer.Ordinal);
        if (ids.Length > 200)
            throw new InvalidDataException("Scope batch exceeds 200 IDs.");
        using (ReadGate())
        {
            EnsureInitialized();
            var sql =
                $"SELECT c.session_id,c.parent_session_id,parent.agent,c.pinned,c.agent FROM session_catalog c LEFT JOIN session_catalog parent ON parent.session_id=c.parent_session_id WHERE c.session_id IN ({Parameters(ids.Length)})";
            using var command = Command(db!, sql, ids.Cast<object?>().ToArray());
            using var reader = command.ExecuteReader();
            var result = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
            while (reader.Read())
                result[reader.GetString(0)] = new JsonObject
                {
                    ["parentSessionId"] = reader.IsDBNull(1) ? null : reader.GetString(1),
                    ["parentAgent"] = reader.IsDBNull(2) ? null : reader.GetString(2),
                    ["pinned"] = reader.GetInt64(3) == 1,
                    ["agent"] = reader.GetString(4),
                };
            QueryObserved?.Invoke(sql, result.Count);
            return result;
        }
    }

    public Dictionary<string, JsonObject> ResolveMany(string[] ids)
    {
        if (ids.Length == 0)
            return new(StringComparer.Ordinal);
        if (ids.Length > 200)
            throw new InvalidDataException("Alias batch exceeds 200 IDs.");
        using (ReadGate())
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
            var sql =
                $"SELECT alias,session_id FROM session_alias WHERE alias IN ({Parameters(ids.Length)}) ORDER BY alias,session_id";
            using var command = Command(db!, sql, ids.Cast<object?>().ToArray());
            using var reader = command.ExecuteReader();
            var owners = new Dictionary<string, JsonArray>(StringComparer.Ordinal);
            var count = 0;
            while (reader.Read())
            {
                var alias = reader.GetString(0);
                if (!owners.TryGetValue(alias, out var owner))
                    owners[alias] = owner = new();
                if (owner.Count < 2)
                    owner.Add((System.Text.Json.Nodes.JsonNode?)(reader.GetString(1)));
                count++;
            }
            QueryObserved?.Invoke(sql, count);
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
        }
    }

    public Dictionary<string, string[]> Paths(string[] ids)
    {
        if (ids.Length == 0)
            return new(StringComparer.Ordinal);
        if (ids.Length > 100)
            throw new InvalidDataException("Path batch exceeds 100 IDs.");
        using (ReadGate())
        {
            EnsureInitialized();
            var sql = $"""
WITH RECURSIVE paths(focus_id,session_id,parent_session_id,depth,trail) AS (
SELECT session_id,session_id,parent_session_id,0,'|'||hex(session_id)||'|' FROM session_catalog WHERE session_id IN ({Parameters(
                    ids.Length
                )})
UNION ALL SELECT paths.focus_id,parent.session_id,parent.parent_session_id,paths.depth+1,paths.trail||hex(parent.session_id)||'|'
FROM paths JOIN session_catalog parent ON parent.session_id=paths.parent_session_id
WHERE paths.depth<127 AND instr(paths.trail,'|'||hex(parent.session_id)||'|')=0)
SELECT focus_id,session_id,depth FROM paths ORDER BY focus_id,depth DESC
""";
            using var command = Command(db!, sql, ids.Cast<object?>().ToArray());
            using var reader = command.ExecuteReader();
            var result = new Dictionary<string, List<string>>(StringComparer.Ordinal);
            var count = 0;
            while (reader.Read())
            {
                var focus = reader.GetString(0);
                if (!result.TryGetValue(focus, out var path))
                    result[focus] = path = [];
                path.Add(reader.GetString(1));
                count++;
            }
            QueryObserved?.Invoke(sql, count);
            return result.ToDictionary(
                pair => pair.Key,
                pair => pair.Value.ToArray(),
                StringComparer.Ordinal
            );
        }
    }

    public JsonObject Summary() => Summary(out _);

    public JsonObject Summary(out long costCount)
    {
        using (ReadGate())
        {
            EnsureInitialized();
            var sql =
                "SELECT session_count,busy_count,queued_count,managed_count,cached_tokens,input_tokens,output_tokens,cost,cost_count FROM catalog_count WHERE singleton=1";
            using var command = Command(db!, sql);
            using var reader = command.ExecuteReader();
            reader.Read();
            var result = new JsonObject();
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
            for (var index = 0; index < keys.Length; index++)
                result[keys[index]] = reader.GetInt64(index);
            costCount = reader.GetInt64(8);
            if (costCount > 0)
                result["cost"] = reader.GetDouble(7);
            QueryObserved?.Invoke(sql, 1);
            return result;
        }
    }

    public Dictionary<string, (int Total, int Active, int Queued, int Waiting)> AgentActivityCounts(AttentionWindow window)
    {
        using (ReadGate())
        {
            EnsureInitialized();
            var result = new Dictionary<string, (int Total, int Active, int Queued, int Waiting)>(
                StringComparer.Ordinal
            );
            using (
                var command = Command(db!, "SELECT agent,session_count FROM catalog_agent_count")
            )
            using (var reader = command.ExecuteReader())
                while (reader.Read())
                    result[reader.GetString(0)] = (reader.GetInt32(1), 0, 0, 0);
            using (
                var command = Command(
                    db!,
                    "SELECT agent,COUNT(*) FROM session_catalog WHERE busy=1 GROUP BY agent"
                )
            )
            using (var reader = command.ExecuteReader())
                while (reader.Read())
                {
                    var agent = reader.GetString(0);
                    var value = result[agent];
                    result[agent] = (value.Total, reader.GetInt32(1), value.Queued, 0);
                }
            using (
                var command = Command(
                    db!,
                    "SELECT agent,COUNT(*) FROM session_catalog WHERE queue_length>0 GROUP BY agent"
                )
            )
            using (var reader = command.ExecuteReader())
                while (reader.Read())
                {
                    var agent = reader.GetString(0);
                    var value = result[agent];
                    result[agent] = (value.Total, value.Active, reader.GetInt32(1), 0);
                }
            using (
                var command = Command(
                    db!,
                    $"SELECT agent,COUNT(*) FROM session_catalog WHERE (json_extract(metadata_json,'$.meta.questions.open')>0 OR {ShownWait(0)}) AND busy=0 GROUP BY agent",
                    window.Since,
                    window.Now
                )
            )
            using (var reader = command.ExecuteReader())
                while (reader.Read())
                {
                    var agent = reader.GetString(0);
                    var value = result[agent];
                    result[agent] = (value.Total, value.Active, value.Queued, reader.GetInt32(1));
                }
            return result;
        }
    }

    /// <summary>Latest message time of each Agent's Sessions (milliseconds), from the agent/recency index.</summary>
    public Dictionary<string, double> AgentLastActivity()
    {
        using (ReadGate())
        {
            EnsureInitialized();
            var result = new Dictionary<string, double>(StringComparer.Ordinal);
            using var command = Command(
                db!,
                "SELECT agent,MIN(recent_rank) FROM session_catalog GROUP BY agent"
            );
            using var reader = command.ExecuteReader();
            while (reader.Read())
                if (!reader.IsDBNull(1))
                    result[reader.GetString(0)] = -reader.GetDouble(1);
            return result;
        }
    }

    /// <summary>Sessions per current Node, from the maintained node count table.</summary>
    public JsonArray NodeCounts()
    {
        using (ReadGate())
        {
            EnsureInitialized();
            const string sql =
                "SELECT current_node,session_count FROM catalog_node_count ORDER BY current_node";
            using var command = Command(db!, sql);
            using var reader = command.ExecuteReader();
            var result = new JsonArray();
            while (reader.Read())
                result.Add(
                    new JsonObject
                    {
                        ["node"] = reader.GetString(0),
                        ["count"] = reader.GetInt64(1),
                    }
                );
            QueryObserved?.Invoke(sql, result.Count);
            return result;
        }
    }

    public IReadOnlyList<(string? Model, long Count)> ModelSelectionCounts()
    {
        lock (gate)
        {
            EnsureInitialized();
            // Only external Sessions project a runtime.
            const string sql =
                "SELECT json_extract(metadata_json,'$.model') model,COUNT(*) FROM session_catalog WHERE json_extract(metadata_json,'$.runtime') IS NULL GROUP BY model";
            using var command = Command(db!, sql);
            using var reader = command.ExecuteReader();
            var result = new List<(string?, long)>();
            while (reader.Read())
                result.Add((reader.IsDBNull(0) ? null : reader.GetString(0), reader.GetInt64(1)));
            QueryObserved?.Invoke(sql, result.Count);
            return result;
        }
    }

    public JsonArray AgentCounts()
    {
        using (ReadGate())
        {
            EnsureInitialized();
            const string sql = "SELECT agent,session_count FROM catalog_agent_count ORDER BY agent";
            using var command = Command(db!, sql);
            using var reader = command.ExecuteReader();
            var result = new JsonArray();
            while (reader.Read())
                result.Add(
                    new JsonObject
                    {
                        ["agent"] = reader.GetString(0),
                        ["count"] = reader.GetInt64(1),
                    }
                );
            QueryObserved?.Invoke(sql, result.Count);
            return result;
        }
    }

    private const string DescendantCte =
        "WITH RECURSIVE subtree(session_id) AS (VALUES($p0) UNION SELECT child.session_id FROM session_catalog child JOIN subtree ON child.parent_session_id=subtree.session_id) ";

    public (JsonObject Summary, JsonObject[] Rows, long CostCount) Descendants(
        string id,
        int limit,
        int offset = 0
    )
    {
        using (ReadGate())
        {
            EnsureInitialized();
            var sql =
                DescendantCte
                + $"""
, descendants AS (SELECT c.*,count(*) OVER() total,sum(c.busy) OVER() busyTotal,
sum(CASE WHEN c.queue_length>0 THEN 1 ELSE 0 END) OVER() queuedTotal,
sum(c.cached_tokens) OVER() cachedTokens,sum(c.input_tokens) OVER() inputTokens,sum(c.output_tokens) OVER() outputTokens,
sum(c.cost) OVER() costTotal,count(c.cost) OVER() costCount
FROM session_catalog c JOIN subtree s ON s.session_id=c.session_id WHERE c.session_id<>$p0)
SELECT {Columns},total,busyTotal,queuedTotal,cachedTokens,inputTokens,outputTokens,costTotal,costCount FROM descendants ORDER BY recent_rank,session_id LIMIT $p1 OFFSET $p2
""";
            using var command = Command(db!, sql, id, limit, offset);
            using var reader = command.ExecuteReader();
            var rows = new List<JsonObject>();
            var summary = new JsonObject
            {
                ["total"] = 0,
                ["busy"] = 0,
                ["queued"] = 0,
                ["cachedTokens"] = 0,
                ["inputTokens"] = 0,
                ["outputTokens"] = 0,
            };
            var keys = summary.Select(pair => pair.Key).ToArray();
            long costCount = 0;
            while (reader.Read())
            {
                var row = JsonNode.Parse(reader.GetString(0))!.AsObject();
                row["busy"] = reader.GetInt64(1) == 1;
                row["queueLength"] = reader.GetInt64(2);
                row["managedPendingCount"] = reader.GetInt64(3);
                if (reader.IsDBNull(4))
                    row.Remove("lastReplyExcerpt");
                else
                    row["lastReplyExcerpt"] = reader.GetString(4);
                rows.Add(row);
                for (var index = 0; index < keys.Length; index++)
                    summary[keys[index]] = reader.GetInt64(index + 5);
                costCount = reader.GetInt64(12);
                if (costCount > 0)
                    summary["cost"] = reader.GetDouble(11);
            }
            QueryObserved?.Invoke(sql, rows.Count);
            // The summary rides on the rows; a page past the last row reads it from the first.
            if (rows.Count == 0 && offset > 0)
            {
                var first = Descendants(id, 1);
                return (first.Summary, [], first.CostCount);
            }
            return (summary, rows.ToArray(), costCount);
        }
    }

    public (string[] Ids, int Total) ActiveDescendants(string id, string[] active, string[] local, AttentionWindow window, int limit)
    {
        using (ReadGate())
        {
            EnsureInitialized();
            const string failed = "(json_type(metadata_json,'$.meta.wait.id') IS NOT 'text' AND json_extract(metadata_json,'$.meta.llmFailed') IS 1)";
            var sql =
                DescendantCte
                + $"""
SELECT c.session_id,count(*) OVER() FROM session_catalog c JOIN subtree s ON s.session_id=c.session_id
WHERE c.session_id<>$p0 AND (c.session_id IN ({Parameters(active.Length, 4)}) OR c.session_id NOT IN ({Parameters(local.Length, 4 + active.Length)})
AND (json_extract(metadata_json,'$.meta.questions.open')>0 OR queue_length>0 OR {ShownWait(1)} OR {failed}))
ORDER BY {failed},recent_rank,c.session_id LIMIT $p3
""";
            using var command = Command(db!, sql, [id, window.Since, window.Now, limit, .. active, .. local]);
            using var reader = command.ExecuteReader();
            var ids = new List<string>();
            var total = 0;
            while (reader.Read())
            {
                ids.Add(reader.GetString(0));
                total = reader.GetInt32(1);
            }
            QueryObserved?.Invoke(sql, ids.Count);
            return (ids.ToArray(), total);
        }
    }

    public HashSet<string> FilterDescendants(string id, string[] candidates)
    {
        if (candidates.Length == 0)
            return new(StringComparer.Ordinal);
        using (ReadGate())
        {
            EnsureInitialized();
            var sql =
                DescendantCte
                + $"SELECT session_id FROM subtree WHERE session_id<>$p0 AND session_id IN ({Parameters(candidates.Length, 1)})";
            using var command = Command(
                db!,
                sql,
                new object?[] { id }
                    .Concat(candidates)
                    .ToArray()
            );
            using var reader = command.ExecuteReader();
            var result = new HashSet<string>(StringComparer.Ordinal);
            while (reader.Read())
                result.Add(reader.GetString(0));
            QueryObserved?.Invoke(sql, result.Count);
            return result;
        }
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
        if (roots.Length == 0)
            return result;
        using (ReadGate())
        {
            EnsureInitialized();
            // $p0 and $p1 are the window of ShownWait.
            var busyList = Parameters(busy.Length, 2);
            var waitingList = Parameters(waiting.Length, 2 + busy.Length);
            var runningList = Parameters(running.Length, 2 + busy.Length + waiting.Length);
            var active = busy.Length + waiting.Length + running.Length;
            var localList = Parameters(local.Length, 2 + active);
            var rootList = Parameters(roots.Length, 2 + active + local.Length);
            // Local owners report their own state; persisted open requests, waits and queues count
            // for the others, each found through its partial index. The local rows are found by ID
            // through one list of all groups: an OR of lists, one of them empty, makes SQLite read
            // the whole catalog.
            var localStart =
                active == 0
                    ? ""
                    : $"SELECT session_id,parent_session_id,session_id IN ({busyList}),session_id IN ({waitingList}),session_id IN ({runningList}) FROM session_catalog WHERE session_id IN ({Parameters(active, 2)})\nUNION ALL ";
            const string noRequest = "COALESCE(json_extract(metadata_json,'$.meta.questions.open'),0)<=0";
            var sql = $"""
WITH RECURSIVE start(id,parent,is_busy,is_waiting,is_running) AS (
{localStart}SELECT session_id,parent_session_id,0,1,0 FROM session_catalog WHERE json_extract(metadata_json,'$.meta.questions.open')>0 AND session_id NOT IN ({localList})
UNION ALL SELECT session_id,parent_session_id,0,0,1 FROM session_catalog WHERE {ShownWait(0)} AND json_type(metadata_json,'$.meta.wait.waitQuestionIds') IS NULL AND {noRequest} AND session_id NOT IN ({localList})
UNION ALL SELECT session_id,parent_session_id,0,0,1 FROM session_catalog WHERE queue_length>0 AND {ShownWait(0)} IS NOT TRUE AND (json_type(metadata_json,'$.meta.wait.id')='text' OR COALESCE(json_extract(metadata_json,'$.meta.llmFailed'),0)=0) AND {noRequest} AND session_id NOT IN ({localList})),
ancestors(start_id,is_busy,is_waiting,is_running,session_id,parent_session_id,trail) AS (
SELECT id,is_busy,is_waiting,is_running,id,parent,'|'||hex(id)||'|' FROM start
UNION ALL SELECT a.start_id,a.is_busy,a.is_waiting,a.is_running,p.session_id,p.parent_session_id,a.trail||hex(p.session_id)||'|' FROM ancestors a JOIN session_catalog p ON p.session_id=a.parent_session_id
WHERE instr(a.trail,'|'||hex(p.session_id)||'|')=0)
SELECT session_id,count(DISTINCT CASE WHEN is_busy THEN start_id END),count(DISTINCT CASE WHEN is_waiting THEN start_id END),count(DISTINCT CASE WHEN is_running THEN start_id END) FROM ancestors
WHERE session_id<>start_id AND session_id IN ({rootList}) GROUP BY session_id
""";
            using var command = Command(
                db!,
                sql,
                [window.Since, window.Now, .. busy, .. waiting, .. running, .. local, .. roots]
            );
            using var reader = command.ExecuteReader();
            while (reader.Read())
                result[reader.GetString(0)] = new DescendantActivity(reader.GetInt32(1), reader.GetInt32(2), reader.GetInt32(3));
            QueryObserved?.Invoke(sql, result.Count);
            return result;
        }
    }
}
