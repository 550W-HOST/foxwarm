using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

/// <summary>Display name and online state of a Node shown as a Sidebar group.</summary>
internal sealed record SessionGroupNode(string Label, bool Online);

// Sidebar Agent/Node groups. A tree-mode group holds unpinned top-level Sessions, each with
// its real subtree; a Flat group holds every unpinned Session. Pinned rows keep their own
// section, and real parents stay authoritative for every action.
internal sealed partial class SessionListQueries
{
    public static string? Grouping(string? value) =>
        value is null ? null
        : value is "agent" or "node" ? value
        : throw new SessionListQueryException(
            "SESSION_LIST_GROUP_INVALID",
            "group must be agent or node."
        );

    private static bool InGroup(JsonObject row, string by, string key, string mode)
    {
        if (SessionCatalog.Flag(row["pinned"]))
            return false;
        if (mode != "flat-time" && SessionCatalog.Text(row["parentSessionId"]) is not null)
            return false;
        return (
                by == "agent"
                    ? SessionCatalog.Text(row["agent"])
                    : SessionCatalog.Text(row["currentNode"]) ?? "master"
            ) == key;
    }

    /// <summary>
    /// Non-empty groups with member counts, most recently active first: by the newest
    /// subtree activity of their top-level members in tree modes, by the newest own time of
    /// their members in Flat. Ties go by name. Nodes missing from the directory keep their ID
    /// as the name.
    /// </summary>
    public async Task<JsonArray> GroupsAsync(
        string by,
        string mode,
        IReadOnlyDictionary<string, SessionGroupNode> nodes
    )
    {
        var tree = mode != "flat-time";
        var (counts, times) = await Catalog.QueryAsync(() =>
        {
            if (visible is not null)
            {
                var grouped = ScopedGroupRows(tree).GroupBy(row => GroupKey(row, by)).ToArray();
                return (grouped.ToDictionary(group => group.Key, group => group.LongCount()),
                    grouped.ToDictionary(group => group.Key, group => group.Max(row => Time(row, tree))));
            }
            var counts = Catalog.GroupCounts(by, tree);
            var times = new Dictionary<string, double>(StringComparer.Ordinal);
            foreach (var chunk in counts.Keys.Chunk(100))
            foreach (var pair in Catalog.GroupTimes(by, tree, chunk))
                times[pair.Key] = pair.Value;
            return (counts, times);
        });
        var groups = counts
            .Select(pair =>
            {
                var node = by == "node" ? nodes.GetValueOrDefault(pair.Key) : null;
                return (
                    Key: pair.Key,
                    Label: node?.Label ?? pair.Key,
                    Count: pair.Value,
                    Online: node?.Online ?? false,
                    Time: times.GetValueOrDefault(pair.Key)
                );
            })
            .OrderByDescending(group => group.Time)
            .ThenBy(group => group.Label, StringComparer.OrdinalIgnoreCase)
            .ThenBy(group => group.Label, StringComparer.Ordinal)
            .ThenBy(group => group.Key, StringComparer.Ordinal);
        return new JsonArray(
            groups
                .Select(group =>
                {
                    var item = new JsonObject
                    {
                        ["key"] = group.Key,
                        ["label"] = group.Label,
                        ["count"] = group.Count,
                    };
                    if (by == "node")
                        item["online"] = group.Online;
                    return (JsonNode?)item;
                })
                .ToArray()
        );
    }

    /// <summary>
    /// Keyset pages of group members in the mode's order. A first page of a group in
    /// <paramref name="recentWindow"/> is its initial window, like a branch's: the members
    /// active within the last 24 hours, at most the smaller of <paramref name="limit"/> and
    /// five and possibly none. An empty window reports the total and has no cursor;
    /// continuations are sized by the limit.
    /// </summary>
    public async Task<JsonObject> GroupPagesAsync(
        (string Key, string? Cursor)[] requests,
        string by,
        string mode,
        int limit,
        IReadOnlySet<string>? recentWindow = null
    )
    {
        using var timing = HttpRequestTrace.Measure("groups");
        requests = requests
            .GroupBy(request => request.Key, StringComparer.Ordinal)
            .Select(group => group.Last())
            .ToArray();
        string Scope(string key) => $"group:{by}:{key}";
        var decoded = requests
            .Select(request => Decode(request.Cursor, mode, Scope(request.Key), true))
            .ToArray();
        var reset = decoded.Any(cursor =>
            cursor is not null && SessionCatalog.Text(cursor["revision"]) != Revision
        );
        var tree = mode != "flat-time";
        var counts = visible is null ? await Catalog.QueryAsync(() => Catalog.GroupCounts(by, tree))
            : ScopedGroupRows(tree).GroupBy(row => GroupKey(row, by)).ToDictionary(group => group.Key, group => group.LongCount());
        var windowed = recentWindow is null
            ? []
            : requests
                .Where((request, index) => (reset || decoded[index] is null) && recentWindow.Contains(request.Key))
                .Select(request => request.Key)
                .ToArray();
        var limits = await Catalog.QueryAsync(() => RecentGroupWindows(by, tree, windowed, Math.Min(limit, RecentChildWindowMax)));
        var reads = await Catalog.QueryAsync(() => requests
            .Select(
                (request, index) =>
                {
                    var after = reset ? null : decoded[index]?["key"] as JsonArray;
                    var take = limits.GetValueOrDefault(request.Key, limit);
                    var page = take > 0
                        ? visible is null ? Catalog.GroupPage(by, request.Key, mode, take, after)
                            : ScopedPage(scopedKeys.Values.Where(row => InGroup(row, by, request.Key, mode)), take, after, true, tree)
                        : new CatalogPage([], false);
                    return (request.Key, After: after, Take: take, Page: page);
                }
            )
            .ToArray());
        var candidates = await PresentAsync(
            reads
                .SelectMany(read => read.Page.Rows.Select(Id))
                .Distinct(StringComparer.Ordinal)
                .ToArray(),
            true
        );
        var groups = new JsonArray();
        foreach (var read in reads)
        {
            var members = candidates
                .Where(row => InGroup(row, by, read.Key, mode))
                .Where(row =>
                    read.After is null || Compare(Key(row, true, tree), read.After) > 0
                )
                .OrderBy(row => Key(row, true, tree), Comparer<JsonArray>.Create(Compare))
                .ToArray();
            var selected = members.Take(read.Take).ToArray();
            var more = read.Page.HasMore || members.Length > read.Take;
            groups.Add(
                new JsonObject
                {
                    ["key"] = read.Key,
                    ["sessions"] = Array(selected),
                    ["total"] = counts.GetValueOrDefault(read.Key),
                    ["nextCursor"] =
                        more && selected.Length > 0
                            ? Cursor(selected[^1], mode, Scope(read.Key), true, tree)
                            : null,
                }
            );
        }
        return new JsonObject
        {
            ["version"] = 1,
            ["revision"] = Revision,
            ["reset"] = reset,
            ["groups"] = groups,
        };
    }

    // Initial window sizes of groups showing their first page: the number of unarchived
    // members active within the last 24 hours, at most max, one bounded seek per group.
    private Dictionary<string, int> RecentGroupWindows(string by, bool tree, string[] keys, int max)
    {
        var result = new Dictionary<string, int>(StringComparer.Ordinal);
        var since = clock() - RecentChildWindowMilliseconds;
        if (visible is not null)
            return keys.ToDictionary(key => key, key => ScopedGroupRows(tree)
                .Where(row => GroupKey(row, by) == key && !row.Archived && Time(row, tree) >= since).Take(max).Count());
        foreach (var chunk in keys.Chunk(100))
        foreach (var pair in Catalog.RecentGroupCounts(by, tree, chunk, since, max))
            result[pair.Key] = Math.Min(pair.Value, max);
        foreach (var key in keys)
            result.TryAdd(key, 0);
        return result;
    }

    /// <summary>
    /// The group of each Session the Sidebar may show outside a loaded group page: in tree
    /// modes the group of its top-level ancestor, in Flat its own.
    /// </summary>
    public Task<JsonObject> PresentationGroupsAsync(IEnumerable<string> ids, string by, string mode) =>
        visible is null ? Catalog.QueryAsync(() => PresentationGroups(ids, by, mode)) : Task.FromResult(ScopedGroups(ids, by, mode));

    private JsonObject PresentationGroups(IEnumerable<string> ids, string by, string mode)
    {
        var requested = ids.Distinct(StringComparer.Ordinal).ToArray();
        var owners = requested.ToDictionary(id => id, id => id, StringComparer.Ordinal);
        if (mode != "flat-time")
            foreach (var chunk in requested.Chunk(100))
            foreach (var pair in Catalog.Paths(chunk))
                if (pair.Value.Length > 0)
                    owners[pair.Key] = pair.Value[0];
        var keys = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var chunk in owners.Values.Distinct(StringComparer.Ordinal).Chunk(200))
        foreach (var pair in Catalog.GroupKeys(chunk, by))
            keys[pair.Key] = pair.Value;
        var result = new JsonObject();
        foreach (var id in requested)
            if (keys.TryGetValue(owners[id], out var key))
                result[id] = key;
        return result;
    }
}
