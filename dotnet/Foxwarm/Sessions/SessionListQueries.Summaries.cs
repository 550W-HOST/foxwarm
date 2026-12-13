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
                (SessionCatalog.Flag(row["busy"]) ? 1 : 0)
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
        var (summary, costCount) = await Catalog.QueryAsync(() => (Catalog.Summary(out var count), count));
        var local = runtime.LocalProjections();
        var live = await runtime.ProjectionsAsync(local.Select(Id).ToArray());
        AdjustSummary(summary, live, await Catalog.QueryAsync(() => Persisted(live.Select(Id).ToArray())), costCount);
        return summary;
    }

    public Task<JsonArray> AgentCountsAsync() => Catalog.QueryAsync(Catalog.AgentCounts);

    public Task<JsonArray> NodeCountsAsync() => Catalog.QueryAsync(Catalog.NodeCounts);

    public Task<Dictionary<string, int>> DescendantActivityAsync(string[] ids)
    {
        var local = runtime.LocalProjections();
        var busy = local.Where(row => SessionCatalog.Flag(row["busy"])).Select(Id).ToArray();
        // Every busy Main-local owner is maintained in the visible overlay; no owner scan.
        return Catalog.QueryAsync(() => Catalog.BusyDescendants(ids.Distinct(StringComparer.Ordinal).ToArray(), busy));
    }

    public async Task<JsonObject> DescendantsAsync(string requested, int limit, int offset = 0)
    {
        var resolution = await Catalog.QueryAsync(() => Catalog.Resolve(requested));
        var kind = SessionCatalog.Text(resolution["kind"]);
        if (kind == "missing")
            throw new SessionListQueryException("SESSION_NOT_FOUND", "Session not found.");
        if (kind == "ambiguous")
            throw new SessionListQueryException(
                "SESSION_ALIAS_AMBIGUOUS",
                "Session alias is ambiguous."
            );
        var id = SessionCatalog.Text(resolution["sessionId"])!;
        var baseRows = await Catalog.QueryAsync(() => Catalog.Descendants(id, limit, offset));
        var projections = await runtime.ProjectionsAsync(baseRows.Rows.Select(Id).ToArray(), true);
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

    public async Task<JsonObject> SearchAsync(string query, int limit)
    {
        // Source-defined explicit search is a metadata candidate scan, not a typed root-page seek.
        var candidates = await runtime.ListSessionsAsync();
        var matches = candidates.Where(MetadataMatcher(query)).ToArray();
        return new JsonObject
        {
            ["version"] = 1,
            ["query"] = query,
            ["sessions"] = Array(matches.Take(limit)),
            ["hasMore"] = matches.Length > limit,
            ["candidateCount"] = candidates.Length,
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

    // Shared by WebUI search and the session tool: case-insensitive literal substring over
    // presentation metadata and aliases. The caller supplies an already trimmed query.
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
