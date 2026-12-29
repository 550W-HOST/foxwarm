using System.Text;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed class SessionListQueryException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}

// Fixed source list queries over the Main-owned catalog and incremental local projections.
internal sealed partial class SessionListQueries
{
    private readonly SessionRuntime runtime;
    private readonly SessionListSnapshot? snapshot;
    private ISessionCatalogStore Catalog => snapshot?.Catalog ?? runtime.Catalog;
    public string Revision => snapshot?.Revision ?? runtime.PresentationRevision;

    private readonly Func<long> clock;

    /// <summary>A Sidebar child window counts children active within this many milliseconds.</summary>
    internal const long RecentChildWindowMilliseconds = 24L * 60 * 60 * 1000;

    /// <summary>The largest initial child window. It has no minimum: a branch without recent children opens empty.</summary>
    internal const int RecentChildWindowMax = 5;

    public SessionListQueries(SessionRuntime runtime, Func<long>? clock = null, SessionListSnapshot? snapshot = null)
    {
        this.snapshot = snapshot;
        this.runtime = runtime;
        this.clock = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }

    public static string Mode(string? value) =>
        value is null ? "time"
        : value is "time" or "flat-time" ? value
        : throw new SessionListQueryException(
            "SESSION_LIST_MODE_INVALID",
            "mode must be time or flat-time."
        );

    /// <summary>Whether a request asks for the recent-activity initial child window.</summary>
    public static bool ChildWindow(string? value) =>
        value is null ? false
        : value == "recent" ? true
        : throw new SessionListQueryException(
            "SESSION_LIST_CHILD_WINDOW_INVALID",
            "childWindow must be recent."
        );

    public static int Limit(string? value, int fallback, int max)
    {
        if (value is null)
            return fallback;
        if (
            !System.Text.RegularExpressions.Regex.IsMatch(value, "^[1-9][0-9]*$")
            || !int.TryParse(value, out var number)
            || number > max
        )
            throw new SessionListQueryException(
                "SESSION_LIST_LIMIT_INVALID",
                $"limit must be between 1 and {max}."
            );
        return number;
    }

    /// <summary>A page's starting row: absent is 0.</summary>
    public static int Offset(string? value)
    {
        if (value is null)
            return 0;
        if (
            !System.Text.RegularExpressions.Regex.IsMatch(value, "^(0|[1-9][0-9]*)$")
            || !int.TryParse(value, out var number)
        )
            throw new SessionListQueryException(
                "SESSION_LIST_OFFSET_INVALID",
                "offset must be a non-negative integer."
            );
        return number;
    }

    public static void Keys(IEnumerable<string> actual, params string[] allowed)
    {
        if (actual.Any(key => !allowed.Contains(key, StringComparer.Ordinal)))
            throw new SessionListQueryException(
                "SESSION_LIST_DTO_INVALID",
                "Request has an invalid shape."
            );
    }

    public static string[] Ids(JsonNode? value, int max = 100)
    {
        if (
            value is not JsonArray array
            || array.Count > max
            || array.Any(node =>
                node is not JsonValue scalar
                || !scalar.TryGetValue<string>(out var id)
                || id.Length is < 1 or > 512
            )
        )
            throw new SessionListQueryException(
                "SESSION_LIST_IDS_INVALID",
                $"ids must contain at most {max} bounded Session IDs."
            );
        return array.Select(node => node!.GetValue<string>()).ToArray();
    }

    public JsonObject? Projection(string id) => runtime.Projection(id);

    internal async Task<JsonArray> ProjectionRowsAsync(string[] ids) => Array(await PresentAsync(ids));

    /// <summary>Sessions with open questions, most recent first, for the Sidebar.</summary>
    public async Task<JsonArray> QuestionSessionsAsync(int limit) => await ProjectionRowsAsync(await QuestionIdsAsync(limit));

    internal async Task<string[]> QuestionIdsAsync(int limit) => visible is not null
        ? visible.Values.Where(row => row.Waiting).OrderByDescending(row => row.Activity).Take(limit).Select(row => row.Id).ToArray()
        : await Catalog.QueryAsync(() => Catalog.QuestionRows(limit).Select(Id).ToArray());

    private static JsonArray Array(IEnumerable<JsonObject> rows) =>
        new(rows.Select(row => (JsonNode?)row).ToArray());

    private static string Id(JsonObject row) => SessionCatalog.Text(row["id"])!;

    // Tree-mode Sidebar rows rank by subtree activity (own time or any descendant's, whichever
    // is newest); Flat and Architecture rank by the row's own last message time.
    private static JsonArray Key(JsonObject row, bool child, bool activity, double? catalogTime = null)
    {
        var key = new JsonArray();
        if (!child)
            key.Add((System.Text.Json.Nodes.JsonNode?)(SessionCatalog.Flag(row["pinned"]) ? 0 : 1));
        key.Add((System.Text.Json.Nodes.JsonNode?)(SessionCatalog.Flag(row["archived"]) ? 1 : 0));
        var own = SessionCatalog.Number(row["lastMessageTime"]) ?? 0;
        key.Add(
            (System.Text.Json.Nodes.JsonNode?)(
                -(
                    catalogTime ?? (activity
                        ? Math.Max(own, SessionCatalog.Number(row["subtreeActivityTime"]) ?? 0)
                        : own)
                )
            )
        );
        key.Add((System.Text.Json.Nodes.JsonNode?)(Id(row)));
        return key;
    }

    private bool InScope(JsonObject row, string mode, bool roots, string? agent, JsonObject? scope)
    {
        if (agent is not null && SessionCatalog.Text(row["agent"]) != agent)
            return false;
        if (!roots || mode == "flat-time")
            return true;
        return agent is null
            ? SessionCatalog.Flag(row["pinned"]) || row["parentSessionId"] is null
            : row["parentSessionId"] is null || SessionCatalog.Text(scope?["parentAgent"]) != agent;
    }

    internal static int CompareIds(string left, string right) =>
        Encoding.UTF8.GetBytes(left).AsSpan().SequenceCompareTo(Encoding.UTF8.GetBytes(right));

    private static int Compare(JsonArray left, JsonArray right)
    {
        for (var index = 0; index < left.Count; index++)
        {
            int result;
            if (index == left.Count - 1)
                result = Encoding
                    .UTF8.GetBytes(left[index]!.GetValue<string>())
                    .AsSpan()
                    .SequenceCompareTo(Encoding.UTF8.GetBytes(right[index]!.GetValue<string>()));
            else
                result = double.Parse(
                        left[index]!.ToJsonText(),
                        System.Globalization.CultureInfo.InvariantCulture
                    )
                    .CompareTo(
                        double.Parse(
                            right[index]!.ToJsonText(),
                            System.Globalization.CultureInfo.InvariantCulture
                        )
                    );
            if (result != 0)
                return result;
        }
        return 0;
    }

    private static string Encode(JsonObject value) =>
        Convert
            .ToBase64String(Encoding.UTF8.GetBytes(value.ToJsonText()))
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');

    private static JsonObject? Decode(string? raw, string mode, string scope, bool child)
    {
        if (string.IsNullOrEmpty(raw))
            return null;
        try
        {
            if (raw.Length > 4096)
                throw new FormatException();
            var text = raw.Replace('-', '+').Replace('_', '/');
            text = text.PadRight((text.Length + 3) / 4 * 4, '=');
            var node = JsonNode.Parse(Convert.FromBase64String(text)) as JsonObject;
            var length = child ? 3 : 4;
            if (
                node?["v"]?.GetValue<int>() != 1
                || node["kind"]?.GetValue<string>() != "page"
                || node["mode"]?.GetValue<string>() != mode
                || node["scope"]?.GetValue<string>() != scope
                || node["revision"] is not JsonValue revision
                || !revision.TryGetValue<string>(out var identity)
                || identity.Length > 200
                || node["key"] is not JsonArray key
                || key.Count != length
                || key.Take(length - 1)
                    .Any(item =>
                        item is not JsonValue part
                        || !part.TryGetValue<double>(out var number)
                        || !double.IsFinite(number)
                    )
                || key.Last() is not JsonValue id
                || !id.TryGetValue<string>(out var lastId)
                || lastId.Length > 512
            )
                throw new FormatException();
            return node;
        }
        catch (Exception error)
            when (error
                    is FormatException
                        or System.Text.Json.JsonException
                        or InvalidOperationException
            )
        {
            throw new SessionListQueryException(
                "SESSION_LIST_CURSOR_INVALID",
                "Cursor does not match this mode and scope."
            );
        }
    }

    private string Cursor(JsonArray key, string mode, string scope) =>
        Encode(
            new JsonObject
            {
                ["v"] = 1,
                ["kind"] = "page",
                ["mode"] = mode,
                ["scope"] = scope,
                ["revision"] = Revision,
                ["key"] = key,
            }
        );

    // A local projection can already have been emitted ahead of its persisted position.
    // If a seek loses rows, don't fill the gaps with locals beyond the scanned range:
    // unseen catalog rows may come first. Even an empty result can advance to its end.
    private async Task<(JsonObject[] Rows, JsonArray? Next)> SelectPageAsync(
        JsonObject[] scanned, bool hasMore, JsonObject[] ordered, int limit,
        JsonArray? after, bool child, bool activity
    )
    {
        if (limit == 0)
            return ([], null);
        if (hasMore && scanned.Length > 0)
        {
            var ids = ordered.Select(Id).ToHashSet(StringComparer.Ordinal);
            if (scanned.Any(row => !ids.Contains(Id(row))))
            {
                var last = scanned[^1];
                // Scoped seeks already use the visible forest's keys. Global seeks use
                // persisted activity, which can differ from the overlaid DTO's time.
                double? time = visible is not null ? null
                    : activity ? await Catalog.QueryAsync(() => Catalog.SubtreeTimes([Id(last)]).GetValueOrDefault(Id(last)))
                    : SessionCatalog.Number(last["meta"]?["lastMessageTime"]) ?? 0;
                var end = Key(last, child, activity, time);
                if (after is null || Compare(end, after) > 0)
                {
                    var rows = ordered.Take(limit).TakeWhile(row => Compare(Key(row, child, activity), end) <= 0).ToArray();
                    return (rows, rows.Length < limit ? end : Key(rows[^1], child, activity));
                }
            }
        }
        var selected = ordered.Take(limit).ToArray();
        return (selected, (hasMore || ordered.Length > limit) && selected.Length > 0
            ? Key(selected[^1], child, activity) : null);
    }

    public async Task<JsonObject> PageAsync(
        string mode,
        int limit,
        string? cursor = null,
        bool roots = true,
        string? agent = null,
        bool pinnedOnly = false
    )
    {
        using var timing = HttpRequestTrace.Measure("page");
        var scope =
            pinnedOnly ? "pinned"
            : agent is not null ? $"agent:{agent}:{(roots ? "roots" : "all")}"
            : roots && mode != "flat-time" ? "roots"
            : "flat";
        var decoded = Decode(cursor, mode, scope, false);
        var activity = mode != "flat-time" && agent is null;
        async Task<(CatalogPage Page, JsonObject[] Candidates)> ReadAsync(JsonArray? after)
        {
            var page = visible is null
                ? await Catalog.QueryAsync(() => Catalog.Page(mode, limit, after, roots, agent, pinnedOnly))
                : ScopedPage(scopedKeys.Values.Where(row => pinnedOnly ? SessionCatalog.Flag(row["pinned"])
                    : InScope(row, mode, roots, agent, null) && (agent is null || mode == "flat-time" || !roots
                        || visible[Id(row)].ParentSessionId is not { } parent || visible[parent].Agent != agent)),
                    limit, after, false, activity);
            var candidates = await PresentAsync(page.Rows.Select(Id).ToArray(), true);
            var scopes = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
            if (visible is null)
            foreach (var chunk in candidates.Select(Id).Chunk(200))
            foreach (var pair in await Catalog.QueryAsync(() => Catalog.Scopes(chunk)))
                scopes[pair.Key] = pair.Value;
            var ordered = candidates
                .Where(row =>
                    pinnedOnly
                        ? SessionCatalog.Flag(row["pinned"])
                        : InScope(row, mode, roots, agent, scopes.GetValueOrDefault(Id(row)))
                )
                .Where(row => after is null || Compare(Key(row, false, activity), after) > 0)
                .OrderBy(row => Key(row, false, activity), Comparer<JsonArray>.Create(Compare))
                .ToArray();
            return (page, ordered);
        }
        var result = await ReadAsync(decoded?["key"] as JsonArray);
        var reset = decoded is not null && SessionCatalog.Text(decoded["revision"]) != Revision;
        if (reset)
            result = await ReadAsync(null);
        var (selected, next) = await SelectPageAsync(
            result.Page.Rows, result.Page.HasMore, result.Candidates, limit,
            reset ? null : decoded?["key"] as JsonArray, false, activity
        );
        return new JsonObject
        {
            ["version"] = 1,
            ["revision"] = Revision,
            ["mode"] = mode,
            ["scope"] = scope,
            ["sessions"] = Array(selected),
            ["reset"] = reset,
            ["nextCursor"] = next is null ? null : Cursor(next, mode, scope),
        };
    }

    public async Task<JsonObject[]> ChildPagesAsync(
        (string Id, string? Cursor)[] requests,
        string mode,
        int limit,
        string? agent = null,
        bool previews = false,
        IReadOnlySet<string>? recentWindow = null
    )
    {
        using var timing = HttpRequestTrace.Measure("children");
        requests = requests
            .GroupBy(request => request.Id, StringComparer.Ordinal)
            .Select(group => group.Last())
            .ToArray();
        string Scope(string parent) => $"children:{parent}:agent:{agent ?? "*"}";
        var decoded = requests
            .Select(request => Decode(request.Cursor, mode, Scope(request.Id), true))
            .ToArray();
        var reset = decoded.Any(cursor =>
            cursor is not null && SessionCatalog.Text(cursor["revision"]) != Revision
        );
        var activity = agent is null && mode != "flat-time";
        var first = requests
            .Where((request, index) => reset || decoded[index] is null)
            .Select(request => request.Id)
            .ToHashSet(StringComparer.Ordinal);
        // A flagged parent's first page holds as many children as were active within the last
        // 24 hours, at most the smaller of `limit` and five and possibly none; continuations are
        // sized by `limit` as usual.
        var limits = await Catalog.QueryAsync(() => RecentWindows(
            recentWindow is null || agent is not null
                ? []
                : first.Where(recentWindow.Contains).ToArray(),
            Math.Min(limit, RecentChildWindowMax)
        ));
        var baseRows = visible is not null
            ? requests.Select((request, index) => ScopedChildren(request.Id, reset ? null : decoded[index]?["key"] as JsonArray,
                activity, agent, limits.GetValueOrDefault(request.Id, limit))).ToArray()
            : await Catalog.QueryAsync(() => Catalog.Children(
            requests
                .Select(
                    (request, index) =>
                        (request.Id, reset ? null : decoded[index]?["key"] as JsonArray)
                )
                .ToArray(),
            mode,
            limit,
            agent,
            limits
        ));
        var candidates = await PresentAsync(
            baseRows
                .SelectMany(group => group.Rows.Select(Id))
                .Distinct(StringComparer.Ordinal)
                .ToArray(),
            true
        );
        var pages = new List<JsonObject>();
        foreach (var (index, group) in baseRows.Index())
        {
            var after = reset ? null : decoded[index]?["key"] as JsonArray;
            var take = limits.GetValueOrDefault(group.Parent, limit);
            var all = candidates
                .Where(row =>
                    SessionCatalog.Text(row["parentSessionId"]) == group.Parent
                    && (agent is null
                        ? !SessionCatalog.Flag(row["pinned"])
                        : SessionCatalog.Text(row["agent"]) == agent)
                )
                .Where(row => after is null || Compare(Key(row, true, activity), after) > 0)
                .OrderBy(row => Key(row, true, activity), Comparer<JsonArray>.Create(Compare))
                .ToArray();
            var (selected, next) = await SelectPageAsync(
                group.Rows, group.HasMore, all, take, after, true, activity
            );
            var total = previews ? Math.Max(group.Total, selected.Length) : group.Total;
            pages.Add(new JsonObject
            {
                ["parentSessionId"] = group.Parent,
                ["sessions"] = Array(selected),
                ["total"] = total,
                ["reset"] = reset,
                ["nextCursor"] = next is null ? null : Cursor(next, mode, Scope(group.Parent)),
            });
        }
        return pages.ToArray();
    }

    // Window sizes for parents showing their initial child page: the number of unpinned,
    // unarchived children whose subtree activity is within the last 24 hours, at most max.
    // The count stops at max, so it stays one bounded index seek per parent.
    private Dictionary<string, int> RecentWindows(string[] parents, int max)
    {
        var result = new Dictionary<string, int>(StringComparer.Ordinal);
        var since = clock() - RecentChildWindowMilliseconds;
        if (visible is not null)
            return parents.ToDictionary(id => id, id => children[id].Where(row => !row.Pinned && !row.Archived && Time(row, true) >= since).Take(max).Count());
        foreach (var chunk in parents.Chunk(100))
        foreach (var pair in Catalog.RecentChildCounts(chunk, since, max))
            result[pair.Key] = Math.Min(pair.Value, max);
        foreach (var parent in parents)
            result.TryAdd(parent, 0);
        return result;
    }

    public JsonArray Path(string id) =>
        new(
            Catalog
                .Paths([id])
                .GetValueOrDefault(id, [])
                .Select(value => (JsonNode?)JsonValue.Create(value))
                .ToArray()
        );

    public async Task<JsonObject> ExactAsync(string[] ids, bool includePaths)
    {
        using var timing = HttpRequestTrace.Measure("exact");
        var resolved = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        foreach (var chunk in ids.Distinct(StringComparer.Ordinal).Chunk(200))
        foreach (var pair in await Catalog.QueryAsync(() => Catalog.ResolveMany(chunk)))
            resolved[pair.Key] = visible is null || SessionCatalog.Text(pair.Value["sessionId"]) is { } id && visible.ContainsKey(id)
                ? pair.Value : new JsonObject { ["kind"] = "missing" };
        var canonical = resolved
            .Values.Select(row => SessionCatalog.Text(row["sessionId"]))
            .OfType<string>()
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        var projected = (await PresentAsync(canonical)).ToDictionary(Id, StringComparer.Ordinal);
        var paths = new Dictionary<string, string[]>(StringComparer.Ordinal);
        if (includePaths && visible is not null)
            paths = canonical.ToDictionary(id => id, VisiblePath);
        else if (includePaths)
            foreach (var chunk in canonical.Chunk(100))
            foreach (var pair in await Catalog.QueryAsync(() => Catalog.Paths(chunk)))
                paths[pair.Key] = pair.Value;
        var results = new JsonArray();
        var pathJson = new JsonObject();
        foreach (var requested in ids)
        {
            var resolution = resolved[requested];
            var id = SessionCatalog.Text(resolution["sessionId"]);
            results.Add(
                new JsonObject
                {
                    ["requestedId"] = requested,
                    ["resolution"] = resolution.DeepClone(),
                    ["session"] = id is not null
                        ? projected.GetValueOrDefault(id)?.DeepClone()
                        : null,
                }
            );
            if (includePaths && id is not null)
                pathJson[requested] = new JsonArray(
                    paths
                        .GetValueOrDefault(id, [])
                        .Select(value => (JsonNode?)JsonValue.Create(value))
                        .ToArray()
                );
        }
        var result = new JsonObject
        {
            ["version"] = 1,
            ["revision"] = Revision,
            ["results"] = results,
        };
        if (includePaths)
            result["paths"] = pathJson;
        return result;
    }
}
