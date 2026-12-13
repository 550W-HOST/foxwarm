using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    /// <summary>The most Sessions with open requests one subtree view reads.</summary>
    internal const int SubtreeRequestLimit = 32;

    /// <summary>
    /// Rebuilds, once after a WebUI mode change, the snapshots of the default Agent's top-level
    /// Sessions that were active in the last hour, so they gain or lose the simple-mode section.
    /// Others adopt it at their next turn through the inactivity refresh. Returns the rebuilt IDs.
    /// </summary>
    internal async Task<string[]> RefreshSimpleModeSnapshotsAsync()
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var refreshed = new List<string>();
        foreach (var row in Catalog.AgentRoots(WebUiMode.DefaultAgent, 200))
        {
            var last = SessionCatalog.Number(row["meta"]?["lastMessageTime"]) ?? 0;
            // Rows are newest first: the rest were idle for longer.
            if (Math.Max(0, now - last) > 60 * 60 * 1000)
                break;
            if (SessionCatalog.Text(row["id"]) is not { } id)
                continue;
            try
            {
                var owner = await RequiredAsync(id);
                if (Stale(owner, now))
                    continue;
                await RefreshSnapshotAsync(owner);
                refreshed.Add(owner.Id);
            }
            catch (Exception error) when (error is not HostShuttingDownException)
            {
                MainLog.Diagnostic(
                    $"Simple-mode snapshot refresh skipped Session '{id}': "
                        + MainLog.SafeFailure(error),
                    failure: true
                );
            }
        }
        return refreshed.ToArray();
    }

    /// <summary>
    /// The subtree of one Session for the simple-mode page and its dock: the root's presentation,
    /// up to <paramref name="limit"/> descendants, most recent first, each with the Task it works
    /// on, and the open questions and pending approvals of the root and its descendants, each
    /// group labelled with its Session. Answers still go to each owning Session's own routes.
    /// A later page (<paramref name="offset"/> above 0) lists the descendants after that many in
    /// the same order and leaves the requests to the first page.
    /// </summary>
    internal async Task<JsonObject> SubtreeViewAsync(string requested, int limit, int offset = 0)
    {
        var runtime = new SessionRuntime(this);
        var result = new SessionListQueries(runtime).Descendants(requested, limit, offset);
        var root = SessionCatalog.Text(result["sessionId"])!;
        var rows = (result["sessions"] as JsonArray ?? []).OfType<JsonObject>().ToArray();
        var tasks = Tasks.SessionTasks(
            rows.Select(row => SessionCatalog.Text(row["id"])!).ToArray()
        );
        foreach (var row in rows)
            if (tasks.TryGetValue(SessionCatalog.Text(row["id"])!, out var task))
                row["task"] = task;
        var rootRow = runtime.Projection(root);
        // Persisted projections find requests beyond the listed descendants; live ones are newer.
        var candidates =
            offset > 0
                ? []
                : Catalog
                    .SubtreeQuestionSessions(root, SubtreeRequestLimit)
                    .Concat(
                        (rootRow is null ? rows : rows.Prepend(rootRow))
                            .Where(row =>
                                (SessionCatalog.Number(row["questions"]?["open"]) ?? 0) > 0
                            )
                            .Select(row => SessionCatalog.Text(row["id"])!)
                    )
                    .Distinct(StringComparer.Ordinal)
                    .Take(SubtreeRequestLimit)
                    .ToArray();
        var requests = new JsonArray();
        foreach (var id in candidates)
        {
            var owner = await GetExistingAsync(id);
            if (owner is null)
                continue;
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
            var presentation = owner.Id == root ? rootRow : runtime.Projection(owner.Id);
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
        return new JsonObject
        {
            ["version"] = 1,
            ["sessionId"] = root,
            ["root"] = rootRow,
            ["total"] = result["total"]?.DeepClone(),
            ["truncated"] = (SessionCatalog.Number(result["total"]) ?? 0) > offset + rows.Length,
            ["sessions"] = new JsonArray(rows.Select(row => (JsonNode?)row.DeepClone()).ToArray()),
            ["requests"] = requests,
        };
    }

    /// <summary>The default Agent's unarchived top-level Sessions, most recent first.</summary>
    internal JsonObject[] TopicRows(int limit)
    {
        var rows = Catalog.AgentRoots(WebUiMode.DefaultAgent, limit);
        return new SessionRuntime(this)
            .Projections(rows.Select(row => SessionCatalog.Text(row["id"])!).ToArray())
            .OrderByDescending(row => SessionCatalog.Number(row["lastMessageTime"]) ?? 0)
            .ThenBy(row => SessionCatalog.Text(row["id"]), StringComparer.Ordinal)
            .ToArray();
    }
}
