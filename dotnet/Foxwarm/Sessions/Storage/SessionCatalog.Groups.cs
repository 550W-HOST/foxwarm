using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Sessions;

// Sidebar Agent/Node grouping. Groups are presentation only: membership comes from a row's
// own Agent or current Node, and real parent relations stay authoritative everywhere.
internal sealed partial class SessionCatalog
{
    // Objects of an earlier Sidebar design that grouped rows under their Agent's main
    // Session. They are retired: dropped on open, while their unused `sidebar_parent`
    // column stays so the schema version is unchanged. The recency-ordered tree-mode group
    // indexes are retired with them; tree-mode group pages use the subtree activity indexes.
    // The saved manual order's indexes are retired too: the Sidebar no longer has a manual
    // order, and its `sidebar_order` column stays, neither read nor written.
    private const string RetiredSidebarSql = """
    DROP TRIGGER IF EXISTS session_catalog_sidebar_insert;
    DROP TRIGGER IF EXISTS session_catalog_sidebar_delete;
    DROP TRIGGER IF EXISTS session_catalog_sidebar_topology;
    DROP TRIGGER IF EXISTS session_catalog_sidebar_count_update;
    DROP INDEX IF EXISTS idx_session_catalog_sidebar_default;
    DROP INDEX IF EXISTS idx_session_catalog_sidebar_time;
    DROP TABLE IF EXISTS catalog_sidebar_count;
    DROP TABLE IF EXISTS catalog_sidebar_agent;
    DROP TABLE IF EXISTS catalog_sidebar_host;
    DROP TABLE IF EXISTS catalog_sidebar_dirty;
    DROP INDEX IF EXISTS idx_session_catalog_agent_root_default;
    DROP INDEX IF EXISTS idx_session_catalog_node_root_default;
    DROP INDEX IF EXISTS idx_session_catalog_node_root_time;
    DROP INDEX IF EXISTS idx_session_catalog_root_default;
    DROP INDEX IF EXISTS idx_session_catalog_parent_default;
    DROP INDEX IF EXISTS idx_session_catalog_parent_agent_default;
    DROP INDEX IF EXISTS idx_session_catalog_root_activity_default;
    DROP INDEX IF EXISTS idx_session_catalog_parent_activity_default;
    DROP INDEX IF EXISTS idx_session_catalog_agent_root_activity_default;
    DROP INDEX IF EXISTS idx_session_catalog_node_root_activity_default;
""";

    // Additive objects on the version-3 catalog. Older Mains ignore them, and their row
    // writes still fire the count triggers, so the maintained Node counts stay exact.
    // Flat group pages use the node recency index; tree-mode group pages use the activity indexes.
    private const string GroupObjectsSql = """
    CREATE INDEX IF NOT EXISTS idx_session_catalog_node_time ON session_catalog(current_node,archived,recent_rank,session_id) WHERE pinned=0;
    CREATE TABLE IF NOT EXISTS catalog_node_count (current_node TEXT PRIMARY KEY, session_count INTEGER NOT NULL, root_count INTEGER NOT NULL) STRICT;
    CREATE TRIGGER IF NOT EXISTS session_catalog_node_count_insert AFTER INSERT ON session_catalog BEGIN
      INSERT INTO catalog_node_count(current_node,session_count,root_count)
        VALUES(new.current_node,1,CASE WHEN new.parent_session_id IS NULL THEN 1 ELSE 0 END)
        ON CONFLICT(current_node) DO UPDATE SET session_count=session_count+1,
          root_count=root_count+CASE WHEN new.parent_session_id IS NULL THEN 1 ELSE 0 END;
    END;
    CREATE TRIGGER IF NOT EXISTS session_catalog_node_count_delete AFTER DELETE ON session_catalog BEGIN
      UPDATE catalog_node_count SET session_count=session_count-1,
        root_count=root_count-CASE WHEN old.parent_session_id IS NULL THEN 1 ELSE 0 END
        WHERE current_node=old.current_node;
      DELETE FROM catalog_node_count WHERE current_node=old.current_node AND session_count=0;
    END;
    CREATE TRIGGER IF NOT EXISTS session_catalog_node_count_update AFTER UPDATE OF current_node,parent_session_id ON session_catalog
    WHEN old.current_node<>new.current_node OR (old.parent_session_id IS NULL)<>(new.parent_session_id IS NULL) BEGIN
      UPDATE catalog_node_count SET session_count=session_count-1,
        root_count=root_count-CASE WHEN old.parent_session_id IS NULL THEN 1 ELSE 0 END
        WHERE current_node=old.current_node;
      DELETE FROM catalog_node_count WHERE current_node=old.current_node AND session_count=0;
      INSERT INTO catalog_node_count(current_node,session_count,root_count)
        VALUES(new.current_node,1,CASE WHEN new.parent_session_id IS NULL THEN 1 ELSE 0 END)
        ON CONFLICT(current_node) DO UPDATE SET session_count=session_count+1,
          root_count=root_count+CASE WHEN new.parent_session_id IS NULL THEN 1 ELSE 0 END;
    END;
""";

    /// <summary>
    /// Retires the earlier Sidebar objects and adds the grouping objects when missing,
    /// filling the Node counts once when their table is created. Idempotent; the schema
    /// version is unchanged.
    /// </summary>
    private static void EnsureGroupObjects(SqliteConnection connection)
    {
        Execute(connection, "BEGIN IMMEDIATE");
        try
        {
            Execute(connection, RetiredSidebarSql);
            var counted =
                Scalar(
                    connection,
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_node_count'"
                )
                is not null;
            Execute(connection, GroupObjectsSql);
            if (!counted)
                Execute(
                    connection,
                    "INSERT INTO catalog_node_count(current_node,session_count,root_count) "
                        + "SELECT current_node,count(*),sum(CASE WHEN parent_session_id IS NULL THEN 1 ELSE 0 END) "
                        + "FROM session_catalog GROUP BY current_node"
                );
            Execute(connection, "COMMIT");
        }
        catch
        {
            Execute(connection, "ROLLBACK");
            throw;
        }
    }

    private static string GroupColumn(string by) =>
        by switch
        {
            "agent" => "agent",
            "node" => "current_node",
            _ => throw new InvalidDataException("Unknown Session group."),
        };

    /// <summary>
    /// Member counts of every non-empty group. Tree modes count unpinned top-level rows,
    /// Flat counts every unpinned row. Maintained counts minus the pinned rows, which
    /// form their own Sidebar section.
    /// </summary>
    public Dictionary<string, long> GroupCounts(string by, bool tree)
    {
        var column = GroupColumn(by);
        using (ReadGate())
        {
            EnsureInitialized();
            var counts = new Dictionary<string, long>(StringComparer.Ordinal);
            var sql =
                by == "agent"
                    ? tree
                        ? "SELECT agent,session_count FROM catalog_parent_agent_count WHERE parent_key=''"
                        : "SELECT agent,session_count FROM catalog_agent_count"
                    : tree
                        ? "SELECT current_node,root_count FROM catalog_node_count"
                        : "SELECT current_node,session_count FROM catalog_node_count";
            using (var command = Command(db!, sql))
            using (var reader = command.ExecuteReader())
                while (reader.Read())
                    counts[reader.GetString(0)] = reader.GetInt64(1);
            QueryObserved?.Invoke(sql, counts.Count);
            // Every pinned row is a presentation root; the pinned range of this index is small.
            var pinned =
                $"SELECT {column},count(*) FROM session_catalog INDEXED BY idx_session_catalog_root_time "
                + "WHERE presentation_root=1 AND pinned_rank=0"
                + (tree ? " AND parent_session_id IS NULL" : "")
                + $" GROUP BY {column}";
            using (var command = Command(db!, pinned))
            using (var reader = command.ExecuteReader())
                while (reader.Read())
                    if (counts.TryGetValue(reader.GetString(0), out var total))
                        counts[reader.GetString(0)] = total - reader.GetInt64(1);
            QueryObserved?.Invoke(pinned, counts.Count);
            return counts.Where(pair => pair.Value > 0).ToDictionary(StringComparer.Ordinal);
        }
    }

    /// <summary>
    /// One keyset page of a group's members in Sidebar order: unpinned top-level rows in
    /// tree modes, every unpinned row in Flat.
    /// </summary>
    public CatalogPage GroupPage(string by, string key, string mode, int limit, JsonArray? after)
    {
        var column = GroupColumn(by);
        var tree = mode != "flat-time";
        using (ReadGate())
        {
            // Tree modes order members by subtree activity, Flat by each Session's own time.
            var columns = OrderColumns(true, tree);
            var args = new List<object?>();
            string Param(object? value)
            {
                args.Add(value);
                return "$p" + (args.Count - 1);
            }
            var index = (by, tree) switch
            {
                ("agent", true) => "idx_session_catalog_agent_root_activity",
                ("agent", false) => "idx_session_catalog_agent_time",
                (_, true) => "idx_session_catalog_node_root_activity",
                _ => "idx_session_catalog_node_time",
            };
            // Both term forms are stated so either the partial or the generated-column index applies.
            var terms = new List<string> { $"{column}={Param(key)}", "pinned=0", "pinned_rank=1" };
            if (tree)
                terms.Add("parent_session_id IS NULL AND presentation_root=1");
            if (after is not null)
                terms.Add(
                    "("
                        + string.Join(',', columns)
                        + ")>("
                        + string.Join(',', CursorArgs(after).Select(Param))
                        + ")"
                );
            var sql =
                $"SELECT {Columns} FROM session_catalog INDEXED BY {index} WHERE "
                + string.Join(" AND ", terms)
                + " ORDER BY "
                + string.Join(',', columns)
                + " LIMIT "
                + Param(limit + 1);
            var rows = Rows(sql, args.ToArray());
            return new(rows.Take(limit).ToArray(), rows.Count > limit);
        }
    }

    // The time-ordered index over a group's members and its rank column: the subtree activity
    // of unpinned top-level rows in tree modes, each unpinned row's own time in Flat. The
    // terms state the partial-index conditions and the generated-column form together.
    private static (string Index, string Rank, string Terms) GroupTimeIndex(string by, bool tree) =>
        (by, tree) switch
        {
            ("agent", true) => (
                "idx_session_catalog_agent_root_activity",
                "subtree_rank",
                "parent_session_id IS NULL AND pinned=0"
            ),
            ("node", true) => (
                "idx_session_catalog_node_root_activity",
                "subtree_rank",
                "parent_session_id IS NULL AND pinned=0"
            ),
            ("agent", false) => ("idx_session_catalog_agent_time", "recent_rank", "pinned_rank=1"),
            _ => ("idx_session_catalog_node_time", "recent_rank", "pinned=0"),
        };

    // One statement of per-key branches, at most 100 keys, each a bounded indexed seek.
    private Dictionary<string, T> PerGroup<T>(
        string[] keys,
        List<object?> args,
        Func<string, string> branch,
        Func<SqliteDataReader, T> value
    )
    {
        var result = new Dictionary<string, T>(StringComparer.Ordinal);
        if (keys.Length == 0)
            return result;
        if (keys.Length > 100)
            throw new InvalidDataException("Group batch exceeds 100 keys.");
        lock (gate)
        {
            EnsureInitialized();
            var branches = new List<string>();
            foreach (var key in keys)
            {
                args.Add(key);
                branches.Add(branch("$p" + (args.Count - 1)));
            }
            var sql = string.Join(" UNION ALL ", branches);
            using var command = Command(db!, sql, args.ToArray());
            using var reader = command.ExecuteReader();
            while (reader.Read())
                result[reader.GetString(0)] = value(reader);
            QueryObserved?.Invoke(sql, result.Count);
            return result;
        }
    }

    /// <summary>
    /// The latest activity of each group's members: the newest subtree activity of its
    /// top-level rows in tree modes, the newest own time of its rows in Flat. Archived members
    /// count; groups without members are absent.
    /// </summary>
    public Dictionary<string, double> GroupTimes(string by, bool tree, string[] keys)
    {
        var column = GroupColumn(by);
        var (index, rank, terms) = GroupTimeIndex(by, tree);
        string Newest(string key, int archived) =>
            $"(SELECT {rank} FROM session_catalog INDEXED BY {index} WHERE {column}={key} AND archived={archived} AND {terms} ORDER BY {rank} LIMIT 1)";
        return PerGroup(
            keys,
            [],
            key =>
                $"SELECT * FROM (SELECT {key} AS group_key,min(coalesce({Newest(key, 0)},{Newest(key, 1)}),coalesce({Newest(key, 1)},{Newest(key, 0)})) AS group_rank) WHERE group_rank IS NOT NULL",
            reader => -reader.GetDouble(1)
        );
    }

    /// <summary>
    /// For each group, how many unarchived members have activity at or after
    /// <paramref name="since"/> (subtree activity in tree modes, own time in Flat), counting at
    /// most <paramref name="cap"/> through one bounded indexed seek per group.
    /// </summary>
    public Dictionary<string, int> RecentGroupCounts(
        string by,
        bool tree,
        string[] keys,
        double since,
        int cap
    )
    {
        var column = GroupColumn(by);
        var (index, rank, terms) = GroupTimeIndex(by, tree);
        return PerGroup(
            keys,
            [-since, cap],
            key =>
                $"SELECT {key} AS group_key,count(*) FROM (SELECT 1 FROM session_catalog INDEXED BY {index} WHERE {column}={key} AND archived=0 AND {terms} AND {rank}<=$p0 LIMIT $p1)",
            reader => reader.GetInt32(1)
        );
    }

    /// <summary>The group key (Agent or current Node) of each existing row.</summary>
    public Dictionary<string, string> GroupKeys(string[] ids, string by)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        if (ids.Length == 0)
            return result;
        if (ids.Length > 200)
            throw new InvalidDataException("Group key batch exceeds 200 IDs.");
        var column = GroupColumn(by);
        using (ReadGate())
        {
            EnsureInitialized();
            var sql =
                $"SELECT session_id,{column} FROM session_catalog WHERE session_id IN ({Parameters(ids.Length)})";
            using var command = Command(db!, sql, ids.Cast<object?>().ToArray());
            using var reader = command.ExecuteReader();
            while (reader.Read())
                result[reader.GetString(0)] = reader.GetString(1);
            QueryObserved?.Invoke(sql, result.Count);
            return result;
        }
    }
}
