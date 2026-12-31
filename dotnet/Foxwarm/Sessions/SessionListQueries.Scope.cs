using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class SessionListQueries
{
    // A member's presentation forest has different roots, group counts and activity from the
    // global one. Build its keys from the light catalog rows; render only returned pages.
    private Dictionary<string, SessionSearchRow>? visible;
    private SessionSearchRow[]? searchable;
    private Dictionary<string, JsonObject> scopedKeys = [];
    private ILookup<string?, SessionSearchRow> children = null!;
    private Action<string>? check;

    internal async Task<SessionListQueries> RestrictAsync(
        Func<SessionSearchRow, bool> allows, Func<string, bool> workAgent, Action<string> require)
    {
        var rows = (await runtime.Manager.SearchRowsAsync(snapshot)).Where(allows).ToDictionary(row => row.Id);
        visible = rows;
        check = require;
        foreach (var row in rows.Values)
            if (row.ParentSessionId is { } parent && !rows.ContainsKey(parent))
                rows[row.Id] = row with { ParentSessionId = null };
        searchable = rows.Values.Where(row => workAgent(row.Agent)).ToArray();
        children = rows.Values.ToLookup(row => row.ParentSessionId);
        scopedKeys = rows.Values.ToDictionary(row => row.Id, row => new JsonObject
        {
            ["id"] = row.Id, ["parentSessionId"] = row.ParentSessionId, ["agent"] = row.Agent,
            ["currentNode"] = row.Node, ["pinned"] = row.Pinned, ["archived"] = row.Archived,
            ["lastMessageTime"] = row.Activity, ["subtreeActivityTime"] = row.Activity,
        });
        foreach (var row in rows.Values.OrderByDescending(row => row.Activity))
        {
            var parent = row.ParentSessionId;
            while (parent is not null && SessionCatalog.Number(scopedKeys[parent]["subtreeActivityTime"]) < row.Activity)
            {
                scopedKeys[parent]["subtreeActivityTime"] = row.Activity;
                parent = rows[parent].ParentSessionId;
            }
        }
        return this;
    }

    internal static JsonObject ListRow(JsonObject dto, string? parent, int childTotal, double activity)
    {
        dto.Remove("childPolicyChain");
        dto.Remove("runningExecs");
        dto.Remove("tokenUsage");
        dto.Remove("externalRuntime");
        dto["parentSessionId"] = parent;
        dto["childTotal"] = childTotal;
        dto["subtreeActivityTime"] = activity;
        return dto;
    }

    private async Task<JsonObject[]> PresentAsync(string[] ids, bool includeLocal = false)
    {
        if (visible is null) return await runtime.Manager.CatalogPresentationsAsync(ids, includeLocal, snapshot);
        var rows = await runtime.Manager.CatalogPresentationsAsync(ids.Where(visible.ContainsKey).ToArray(), false, snapshot);
        foreach (var dto in rows)
        {
            var id = Id(dto);
            check!(id);
            ListRow(dto, visible[id].ParentSessionId, children[id].Count(child => !child.Pinned),
                SessionCatalog.Number(scopedKeys[id]["subtreeActivityTime"]) ?? 0);
        }
        return rows;
    }

    private string[] VisiblePath(string id)
    {
        var result = new List<string>();
        var visited = new HashSet<string>();
        while (visible!.TryGetValue(id, out var row) && visited.Add(id))
        {
            result.Add(id);
            if (row.Pinned || row.ParentSessionId is null) break;
            id = row.ParentSessionId;
        }
        result.Reverse();
        return [.. result];
    }

    private IEnumerable<SessionSearchRow> Descendants(string id)
    {
        if (!visible!.ContainsKey(id)) yield break;
        var pending = new Stack<string>();
        var visited = new HashSet<string> { id };
        pending.Push(id);
        while (pending.TryPop(out var parent))
            foreach (var child in children[parent])
                if (visited.Add(child.Id))
                {
                    yield return child;
                    pending.Push(child.Id);
                }
    }

    private static JsonObject Summary(SessionSearchRow[] rows) => new()
    {
        ["total"] = rows.Length, ["busy"] = rows.Count(row => row.Busy),
        ["queued"] = rows.Count(row => row.Queued), ["managed"] = rows.Count(row => row.ParentSessionId is not null),
    };

    private static string GroupKey(SessionSearchRow row, string by) => by == "agent" ? row.Agent : row.Node ?? "master";

    private JsonArray Counts(string by) => Array(visible!.Values.GroupBy(row => GroupKey(row, by))
        .Select(group => new JsonObject { [by] = group.Key, ["count"] = group.Count() }));

    private JsonObject ScopedGroups(IEnumerable<string> ids, string by, string mode)
    {
        var result = new JsonObject();
        foreach (var id in ids.Where(visible!.ContainsKey))
            result[id] = GroupKey(visible[mode == "flat-time" ? id : VisiblePath(id)[0]], by);
        return result;
    }

    private CatalogPage ScopedPage(IEnumerable<JsonObject> rows, int limit, JsonArray? after, bool child, bool tree)
    {
        var candidates = rows.Select(row => (Row: row, Key: Key(row, child, tree)))
            .Where(item => after is null || Compare(item.Key, after) > 0)
            .OrderBy(item => item.Key, Comparer<JsonArray>.Create(Compare)).Take(limit + 1).ToArray();
        return new(candidates.Take(limit).Select(item => item.Row).ToArray(), candidates.Length > limit);
    }

    private CatalogChildren ScopedChildren(string id, JsonArray? after, bool tree, string? agent, int limit)
    {
        var candidates = children[id].Where(row => agent is null ? !row.Pinned : row.Agent == agent)
            .Select(row => scopedKeys[row.Id]).ToArray();
        var page = ScopedPage(candidates, limit, after, true, tree);
        return new(id, page.Rows, candidates.Length, page.HasMore);
    }

    private IEnumerable<SessionSearchRow> ScopedGroupRows(bool tree) =>
        visible!.Values.Where(row => !row.Pinned && (!tree || row.ParentSessionId is null));

    private double Time(SessionSearchRow row, bool tree) => tree
        ? SessionCatalog.Number(scopedKeys[row.Id]["subtreeActivityTime"]) ?? row.Activity : row.Activity;

    internal async Task<JsonObject[]> TopicsAsync(int limit, bool? empty, string? current)
    {
        var topics = visible!.Values.Where(row => row.ParentSessionId is null && !row.Archived)
            .OrderByDescending(row => row.Activity).ThenBy(row => row.Id, StringComparer.Ordinal);
        var ids = topics.Where(row => empty is null || row.Empty == empty).Take(limit).Select(row => row.Id).ToList();
        if (current is not null && !ids.Contains(current) && topics.Any(row => row.Id == current)) ids.Add(current);
        return await PresentAsync([.. ids]);
    }

    /// <summary>
    /// A member's subtree view. Every presentation is read before this returns, so the caller can
    /// close its catalog snapshot; the returned step then loads owners for their open requests.
    /// </summary>
    internal async Task<Func<Task<JsonObject>>> MemberSubtreeAsync(
        string id, int limit, int offset, CancellationToken token = default
    )
    {
        var result = await DescendantsAsync(id, limit, offset, token);
        token.ThrowIfCancellationRequested();
        var root = SessionCatalog.Text(result["sessionId"])!;
        result["root"] = (await PresentAsync([root])).FirstOrDefault();
        result["truncated"] = (SessionCatalog.Number(result["total"]) ?? 0) > offset + limit;
        if (offset == 0)
        {
            var (active, activeTotal) = await ActiveDescendantsAsync(root, (result["sessions"] as JsonArray ?? []).OfType<JsonObject>().Select(Id));
            result["active"] = Array(active);
            result["activeTotal"] = activeTotal;
        }
        var requests = offset > 0 ? [] : Descendants(root).Prepend(visible![root])
            .Where(row => row.Waiting).Take(SessionManager.SubtreeRequestLimit).Select(row => row.Id).ToArray();
        var presented = (await PresentAsync(requests)).ToDictionary(Id, StringComparer.Ordinal);
        return async () =>
        {
            result["requests"] = await runtime.Manager.SubtreeRequestsAsync(requests, candidate =>
            {
                // Access is checked again after the owner has loaded.
                check!(candidate);
                return Task.FromResult(presented.GetValueOrDefault(candidate));
            }, token);
            return result;
        };
    }
}
