using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal async Task<JsonArray> SubtreeRequestsAsync(
        IEnumerable<string> candidates, Func<string, Task<JsonObject?>> present, CancellationToken token = default
    )
    {
        var requests = new JsonArray();
        foreach (var id in candidates)
        {
            token.ThrowIfCancellationRequested();
            using var use = await UseExistingAsync(id, token);
            if (use is null)
                continue;
            var owner = use.Owner;
            var view = QuestionsView(owner);
            var open = (view["questions"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Where(record => SessionWait.Text(record["status"]) == "open")
                .Select(record => (JsonNode?)record.DeepClone())
                .ToArray();
            var pending = (view["approvals"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Where(record => SessionApprovals.Status(record) == "pending")
                .Select(record => (JsonNode?)record.DeepClone())
                .ToArray();
            if (open.Length + pending.Length == 0)
                continue;
            var presentation = await present(owner.Id);
            if (presentation is null) continue;
            requests.Add(
                new JsonObject
                {
                    ["sessionId"] = owner.Id,
                    ["displayName"] = presentation?["displayName"]?.DeepClone(),
                    ["parentSessionId"] = presentation?["parentSessionId"]?.DeepClone(),
                    ["revision"] = view["revision"]?.DeepClone(),
                    ["waitingQuestionIds"] = view["waitingQuestionIds"]?.DeepClone(),
                    ["questions"] = new JsonArray(open),
                    ["approvals"] = new JsonArray(pending),
                }
            );
        }
        return requests;
    }

    /// <summary>The most Sessions with open requests one subtree view reads.</summary>
    internal const int SubtreeRequestLimit = 32;

    /// <summary>
    /// The subtree of one Session for the simple-mode page and its dock: the root's presentation,
    /// up to <paramref name="limit"/> descendants, most recent first, each with the Task it works
    /// on, and the open questions and pending approvals of the root and its descendants, each
    /// group labelled with its Session. Answers still go to each owning Session's own routes.
    /// The first page also has the descendants beyond it that are at work, wait for the user or
    /// failed (`active`), and the number of all such (`activeTotal`).
    /// A later page (<paramref name="offset"/> above 0) lists the descendants after that many in
    /// the same order and leaves these and the requests to the first page.
    /// Every catalog read comes from one WAL snapshot (file backend), so it never waits for a
    /// catalog writer. A cancelled <paramref name="token"/> stops the work not yet started.
    /// </summary>
    internal async Task<JsonObject> SubtreeViewAsync(
        string requested, int limit, int offset = 0, CancellationToken token = default
    )
    {
        token.ThrowIfCancellationRequested();
        var runtime = new SessionRuntime(this);
        JsonObject result;
        JsonObject[] rows;
        JsonObject[] active = [];
        var activeTotal = 0;
        JsonObject? rootRow;
        string root;
        string[] candidates = [];
        var presented = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        // The snapshot closes before owners load for their requests.
        using (var snapshot = await OpenListSnapshotAsync())
        {
            var catalog = snapshot?.Catalog ?? Catalog;
            var list = new SessionListQueries(runtime, snapshot: snapshot);
            result = await list.DescendantsAsync(requested, limit, offset, token);
            root = SessionCatalog.Text(result["sessionId"])!;
            rows = (result["sessions"] as JsonArray ?? []).OfType<JsonObject>().ToArray();
            token.ThrowIfCancellationRequested();
            rootRow = (await CatalogPresentationsAsync([root], false, snapshot)).FirstOrDefault();
            // Persisted projections find requests beyond the listed descendants; live ones are newer.
            if (offset == 0)
            {
                token.ThrowIfCancellationRequested();
                (active, activeTotal) = await list.ActiveDescendantsAsync(root, rows.Select(row => SessionCatalog.Text(row["id"])!));
                token.ThrowIfCancellationRequested();
                candidates = (await catalog.QueryAsync(() => catalog.SubtreeQuestionSessions(root, SubtreeRequestLimit)))
                    .Concat(
                        (rootRow is null ? rows : rows.Prepend(rootRow)).Concat(active)
                            .Where(row =>
                                (SessionCatalog.Number(row["questions"]?["open"]) ?? 0) > 0
                            )
                            .Select(row => SessionCatalog.Text(row["id"])!)
                    )
                    .Distinct(StringComparer.Ordinal)
                    .Take(SubtreeRequestLimit)
                    .ToArray();
                token.ThrowIfCancellationRequested();
                foreach (var row in await CatalogPresentationsAsync(candidates.Where(id => id != root).ToArray(), false, snapshot))
                    presented[SessionCatalog.Text(row["id"])!] = row;
                if (rootRow is not null)
                    presented[root] = rootRow;
            }
        }
        token.ThrowIfCancellationRequested();
        var tasks = await Tasks.SessionTasksAsync(
            rows.Concat(active).Select(row => SessionCatalog.Text(row["id"])!).ToArray()
        );
        foreach (var row in rows.Concat(active))
            if (tasks.TryGetValue(SessionCatalog.Text(row["id"])!, out var task))
                row["task"] = task;
        var requests = await SubtreeRequestsAsync(
            candidates, id => Task.FromResult(presented.GetValueOrDefault(id)), token
        );
        var view = new JsonObject
        {
            ["version"] = 1,
            ["sessionId"] = root,
            ["root"] = rootRow,
            ["total"] = result["total"]?.DeepClone(),
            ["truncated"] = (SessionCatalog.Number(result["total"]) ?? 0) > offset + rows.Length,
            ["sessions"] = new JsonArray(rows.Select(row => (JsonNode?)row.DeepClone()).ToArray()),
            ["requests"] = requests,
        };
        if (offset == 0)
        {
            view["active"] = new JsonArray(active.Select(row => (JsonNode?)row).ToArray());
            view["activeTotal"] = activeTotal;
        }
        return view;
    }

    /// <summary>
    /// The default Agent's unarchived top-level Sessions, most recent first. `empty` filters
    /// before the limit applies (see ISessionCatalogStore.AgentRoots); `current` is added when
    /// the filter or the limit left it out and it is still such a topic.
    /// </summary>
    internal async Task<JsonObject[]> TopicRowsAsync(int limit, bool? empty = null, string? current = null)
    {
        using var snapshot = await OpenListSnapshotAsync();
        var catalog = snapshot?.Catalog ?? Catalog;
        var rows = await catalog.QueryAsync(() => catalog.AgentRoots(WebUiMode.DefaultAgent, limit, empty));
        var ids = rows.Select(row => SessionCatalog.Text(row["id"])!).ToList();
        if (
            current is not null
            && !ids.Contains(current)
            && catalog.Get(current) is { } row
            && SessionCatalog.Text(row["agent"]) == WebUiMode.DefaultAgent
            && SessionCatalog.Text(row["parentSessionId"]) is null
            && !SessionCatalog.Flag(row["archived"])
        )
            ids.Add(current);
        return (await CatalogPresentationsAsync(ids.ToArray(), false, snapshot))
            .OrderByDescending(row => SessionCatalog.Number(row["lastMessageTime"]) ?? 0)
            .ThenBy(row => SessionCatalog.Text(row["id"]), StringComparer.Ordinal)
            .ToArray();
    }
}
