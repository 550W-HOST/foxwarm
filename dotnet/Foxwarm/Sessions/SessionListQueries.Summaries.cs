using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class SessionListQueries
{
    private static void AdjustSummary(
        JsonObject summary,
        JsonObject[] live,
        JsonObject[] persisted,
        long costCount
    )
    {
        var byId = persisted.ToDictionary(Id, StringComparer.Ordinal);
        foreach (var row in live)
        {
            if (!byId.TryGetValue(Id(row), out var old))
                continue;
            var cost = SessionCatalog.Number(row["tokenUsage"]?["cost"]);
            var oldCost = SessionCatalog.Number(old["stats"]?["totalCost"]);
            costCount += (cost.HasValue ? 1 : 0) - (oldCost.HasValue ? 1 : 0);
            summary["cost"] =
                (SessionCatalog.Number(summary["cost"]) ?? 0) + ((cost ?? 0) - (oldCost ?? 0));
            void Add(string key, double difference) =>
                summary[key] = (SessionCatalog.Number(summary[key]) ?? 0) + difference;
            Add(
                "busy",
                (SessionRuntimeState.Running(row) ? 1 : 0)
                    - (SessionCatalog.Flag(old["busy"]) ? 1 : 0)
            );
            Add(
                "queued",
                (SessionCatalog.Number(row["queueLength"]) > 0 ? 1 : 0)
                    - (SessionCatalog.Number(old["queueLength"]) > 0 ? 1 : 0)
            );
            foreach (
                var (key, oldKey) in new[]
                {
                    ("cachedTokens", "totalCachedTokens"),
                    ("inputTokens", "totalInputTokens"),
                    ("outputTokens", "totalOutputTokens"),
                }
            )
                Add(
                    key,
                    (SessionCatalog.Number(row["tokenUsage"]?[key]) ?? 0)
                        - (SessionCatalog.Number(old["stats"]?[oldKey]) ?? 0)
                );
        }
        if (costCount == 0)
            summary.Remove("cost");
    }

    private JsonObject[] Persisted(string[] ids) =>
        ids.Chunk(200).SelectMany(chunk => Catalog.GetMany(chunk)).ToArray();

    public async Task<JsonObject> GlobalSummaryAsync()
    {
        if (visible is not null) return Summary([.. visible.Values]);
        var (summary, costCount) = await Catalog.QueryAsync(() => (Catalog.Summary(out var count), count));
        var local = snapshot?.Local ?? runtime.LocalProjections();
        var live = await PresentAsync(local.Select(Id).ToArray());
        AdjustSummary(summary, live, await Catalog.QueryAsync(() => Persisted(live.Select(Id).ToArray())), costCount);
        return summary;
    }

    public Task<JsonArray> AgentCountsAsync() => visible is null ? Catalog.QueryAsync(Catalog.AgentCounts) : Task.FromResult(Counts("agent"));

    public Task<JsonArray> NodeCountsAsync() => visible is null ? Catalog.QueryAsync(Catalog.NodeCounts) : Task.FromResult(Counts("node"));

    public Task<Dictionary<string, DescendantActivity>> DescendantActivityAsync(string[] ids)
    {
        var local = snapshot?.Local ?? runtime.LocalProjections();
        if (visible is not null)
            return Task.FromResult(ids.Distinct().ToDictionary(id => id, id => new DescendantActivity(
                Descendants(id).Count(row => row.Busy), Descendants(id).Count(row => row.Waiting),
                Descendants(id).Count(row => row.Progress == SessionProgress.Running))));
        var busy = local.Where(SessionRuntimeState.Running).Select(Id).ToArray();
        // An open question or pending approval: the Session waits for the user.
        var waiting = local
            .Where(row => (SessionCatalog.Number(row["meta"]?["questions"]?["open"]) ?? 0) > 0)
            .Select(Id)
            .ToArray();
        var window = AttentionWindow.Current;
        var running = local.Where(row => SessionRuntimeState.InProgress(row, window)).Select(Id).ToArray();
        // Every busy Main-local owner is maintained in the visible overlay; no owner scan.
        return Catalog.QueryAsync(() =>
            Catalog.DescendantActivity(
                ids.Distinct(StringComparer.Ordinal).ToArray(),
                busy,
                waiting,
                running,
                local.Select(Id).ToArray(),
                window
            )
        );
    }

    /// <summary>
    /// The descendants still at work, waiting for the user or failed, wherever they are in the
    /// newest-first pages, less the <paramref name="listed"/> ones, and how many there are in all.
    /// </summary>
    internal async Task<(JsonObject[] Rows, int Total)> ActiveDescendantsAsync(string id, IEnumerable<string> listed)
    {
        const int limit = 200;
        (string[] Ids, int Total) active;
        if (visible is not null)
        {
            var rows = Descendants(id).Where(row => row.Progress != SessionProgress.Finished)
                .OrderBy(row => row.Progress == SessionProgress.Failed).ThenByDescending(row => row.Activity).ThenBy(row => row.Id, StringComparer.Ordinal)
                .Select(row => row.Id).ToArray();
            active = (rows.Take(limit).ToArray(), rows.Length);
        }
        else
        {
            var local = snapshot?.Local ?? runtime.LocalProjections();
            var window = AttentionWindow.Current;
            var working = local.Where(row => SessionRuntimeState.Progress(row, window) != SessionProgress.Finished).Select(Id).ToArray();
            active = await Catalog.QueryAsync(() => Catalog.ActiveDescendants(id, working, local.Select(Id).ToArray(), window, limit));
        }
        return (await PresentAsync(active.Ids.Except(listed, StringComparer.Ordinal).ToArray()), active.Total);
    }

    public async Task<JsonObject> DescendantsAsync(
        string requested, int limit, int offset = 0, CancellationToken token = default
    )
    {
        token.ThrowIfCancellationRequested();
        var resolution = await Catalog.QueryAsync(() => Catalog.Resolve(requested));
        var kind = SessionCatalog.Text(resolution["kind"]);
        if (kind == "missing" || visible is not null && !visible.ContainsKey(SessionCatalog.Text(resolution["sessionId"]) ?? ""))
            throw new SessionListQueryException("SESSION_NOT_FOUND", "Session not found.");
        if (kind == "ambiguous")
            throw new SessionListQueryException(
                "SESSION_ALIAS_AMBIGUOUS",
                "Session alias is ambiguous."
            );
        var id = SessionCatalog.Text(resolution["sessionId"])!;
        if (visible is not null)
        {
            var rows = Descendants(id).OrderByDescending(row => row.Activity).ThenBy(row => row.Id).ToArray();
            var summary = Summary(rows);
            summary["version"] = 1;
            summary["sessionId"] = id;
            summary["previewOnly"] = true;
            summary["sessions"] = Array(await PresentAsync(rows.Skip(offset).Take(limit).Select(row => row.Id).ToArray()));
            return summary;
        }
        var baseRows = await Catalog.QueryAsync(() => Catalog.Descendants(id, limit, offset));
        token.ThrowIfCancellationRequested();
        var projections = await PresentAsync(baseRows.Rows.Select(Id).ToArray(), true);
        token.ThrowIfCancellationRequested();
        var descendants = await Catalog.QueryAsync(() => Catalog.FilterDescendants(id, projections.Select(Id).ToArray()));
        AdjustSummary(
            baseRows.Summary,
            projections.Where(row => descendants.Contains(Id(row))).ToArray(),
            await Catalog.QueryAsync(() => Persisted(descendants.ToArray())),
            baseRows.CostCount
        );
        var previewIds = baseRows.Rows.Select(Id).ToHashSet(StringComparer.Ordinal);
        var result = baseRows.Summary;
        result["version"] = 1;
        result["sessionId"] = id;
        result["previewOnly"] = true;
        result["sessions"] = Array(projections.Where(row => previewIds.Contains(Id(row))));
        return result;
    }

    /// <summary>
    /// Ranked metadata search (<see cref="SessionSearch"/>): every catalog row is matched on its
    /// search fields, and only the requested page is projected. `matches` names, per returned
    /// Session, the field that explains its match and that field's text; `parentNames` holds the
    /// display names of the returned Sessions' parents. `agent` keeps one Agent's Sessions;
    /// `topics` keeps Simple mode's topics (the default Agent's top-level, unarchived Sessions)
    /// and matches their display names only.
    /// </summary>
    /// <summary>
    /// Archived Sessions wherever they sit in the tree, most recent activity first, or best match
    /// first with a query. <c>total</c> counts every match.
    /// </summary>
    public async Task<JsonObject> ArchivedAsync(string? query, string? agent, int limit, int offset)
    {
        var rows = (searchable ?? await runtime.Manager.SearchRowsAsync(snapshot))
            .Where(row => row.Archived && (agent is null || row.Agent == agent));
        var ids = query is null
            ? rows.OrderByDescending(row => row.Activity).ThenBy(row => row.Id, StringComparer.Ordinal).Select(row => row.Id).ToArray()
            : SessionSearch.Rank(rows, query).Select(match => match.Row.Id).ToArray();
        var page = ids.Skip(offset).Take(limit).ToArray();
        var projected = (await PresentAsync(page)).ToDictionary(Id, StringComparer.Ordinal);
        return new JsonObject
        {
            ["version"] = 1,
            ["sessions"] = Array(page.Select(projected.GetValueOrDefault).OfType<JsonObject>()),
            ["total"] = ids.Length,
        };
    }

    /// <summary>How many Sessions the status filter's All and Archived cover, for every Agent or one.</summary>
    public async Task<JsonObject> StatusCountsAsync(string? agent)
    {
        var (all, archived) = searchable is null
            ? await Catalog.QueryAsync(() => (Catalog.Count(agent), Catalog.ArchivedCount(agent)))
            : (searchable.LongCount(row => agent is null || row.Agent == agent),
                searchable.LongCount(row => row.Archived && (agent is null || row.Agent == agent)));
        return new JsonObject { ["all"] = all, ["archived"] = archived };
    }

    public async Task<JsonObject> SearchAsync(
        string query,
        int limit,
        int offset = 0,
        string? agent = null,
        bool topics = false
    )
    {
        using var timing = HttpRequestTrace.Measure("search");
        var rows = searchable ?? await runtime.Manager.SearchRowsAsync(snapshot);
        IEnumerable<SessionSearchRow> candidates = rows;
        if (agent is not null)
            candidates = candidates.Where(row => row.Agent == agent);
        if (topics)
            candidates = candidates.Where(row =>
                (visible is not null || row.Agent == WebUiMode.DefaultAgent) && row.ParentSessionId is null && !row.Archived
            );
        var ranked = SessionSearch.Rank(candidates, query, nameOnly: topics);
        var page = ranked.Skip(offset).Take(limit).ToArray();
        var projected = (await PresentAsync(page.Select(match => match.Row.Id).ToArray()))
            .ToDictionary(Id, StringComparer.Ordinal);
        var byId = rows.ToDictionary(row => row.Id, StringComparer.Ordinal);
        var matches = new JsonObject();
        var parentNames = new JsonObject();
        foreach (var match in page)
        {
            matches[match.Row.Id] = new JsonObject
            {
                ["field"] = match.Field,
                ["value"] = match.Value,
            };
            if (
                match.Row.ParentSessionId is { } parent
                && byId.TryGetValue(parent, out var parentRow)
            )
                parentNames[parent] = parentRow.DisplayName;
        }
        return new JsonObject
        {
            ["version"] = 1,
            ["query"] = query,
            ["sessions"] = Array(
                page.Select(match => projected.GetValueOrDefault(match.Row.Id)).OfType<JsonObject>()
            ),
            ["total"] = ranked.Count,
            ["hasMore"] = offset + page.Length < ranked.Count,
            ["candidateCount"] = rows.Length,
            ["matches"] = matches,
            ["parentNames"] = parentNames,
        };
    }

    private static readonly string[] SearchKeys =
    [
        "displayName",
        "id",
        "agent",
        "currentNode",
        "cwd",
        "model",
        "modelKey",
        "defaultModelKey",
        "childModelDefault",
        "effectiveChildModelKey",
    ];

    // The session tool's list query: one case-insensitive literal substring over presentation
    // metadata and aliases, unranked. The caller supplies an already trimmed query. WebUI search
    // ranks with SessionSearch instead.
    internal static Func<JsonObject, bool> MetadataMatcher(string query)
    {
        var term = SourceStringLower.Lower(query);
        return row =>
            SearchKeys
                .Select(key => SessionCatalog.Text(row[key]))
                .Concat((row["aliases"] as JsonArray ?? []).Select(SessionCatalog.Text))
                .OfType<string>()
                .Any(text =>
                    SessionCatalog.Trim(text).Length > 0
                    && SourceStringLower.Lower(text).Contains(term, StringComparison.Ordinal)
                );
    }
}
