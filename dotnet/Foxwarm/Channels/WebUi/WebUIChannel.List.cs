using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    private async Task<SessionListQueries> ListViewAsync(HttpRequest request, SessionListSnapshot? snapshot = null)
    {
        var view = new SessionListQueries(runtime, snapshot: snapshot);
        if (WebUiAccess.Request(request) is not { } member) return view;
        var chat = await runtime.Catalog.QueryAsync(() => member.Principal.Sessions
            .Where(binding => AccessConfiguration.ScopeAgent(binding) is null)
            .Select(binding => SessionCatalog.Text(runtime.Catalog.Resolve(binding)["sessionId"])).ToHashSet());
        var groups = member.Principal.Sessions.Select(AccessConfiguration.ScopeAgent).OfType<string>().ToHashSet();
        return await view.RestrictAsync(row => member.Principal.CanWorkIn(row.Agent) || groups.Contains(row.Agent) || chat.Contains(row.Id),
            member.Principal.CanWorkIn, id => member.Require(id));
    }

    private void RegisterListRoutes(WebApplication app)
    {
        app.MapGet(
            "/api/session-list/sidebar",
            (HttpRequest request) =>
                ListResult(async () =>
                {
                    var query = request.Query;
                    SessionListQueries.Keys(
                        query.Keys,
                        "mode",
                        "limit",
                        "childLimit",
                        "cursor",
                        "focusSessionId",
                        "group",
                        "childWindow"
                    );
                    var mode = SessionListQueries.Mode(Query(query, "mode"));
                    var recent = SessionListQueries.ChildWindow(Query(query, "childWindow"));
                    var grouping = SessionListQueries.Grouping(Query(query, "group"));
                    var limit = SessionListQueries.Limit(Query(query, "limit"), 50, 100);
                    var childLimit = SessionListQueries.Limit(Query(query, "childLimit"), 5, 20);
                    var focusIds = query["focusSessionId"].ToArray();
                    if (
                        focusIds.Length > 8
                        || focusIds.Any(id => id is null || id.Length is < 1 or > 512)
                    )
                        throw new SessionListQueryException(
                            "SESSION_LIST_FOCUS_INVALID",
                            "focusSessionId accepts at most 8 bounded values."
                        );
                    using var snapshot = await sessions.OpenListSnapshotAsync();
                    var view = await ListViewAsync(request, snapshot);
                    // A grouped Sidebar pages the pinned section here and each group separately.
                    var result = await view.PageAsync(
                        mode,
                        limit,
                        Query(query, "cursor"),
                        pinnedOnly: grouping is not null
                    );
                    var rootIds = (result["sessions"] as JsonArray)!
                        .OfType<JsonObject>()
                        .Select(row => row["id"]!.GetValue<string>())
                        .ToArray();
                    var groups =
                        mode == "flat-time"
                            ? []
                            : await view.ChildPagesAsync(
                                rootIds.Select(id => (id, (string?)null)).ToArray(),
                                mode,
                                childLimit,
                                previews: true,
                                recentWindow: recent
                                    ? rootIds.ToHashSet(StringComparer.Ordinal)
                                    : null
                            );
                    foreach (var group in groups)
                    {
                        group.Remove("nextCursor");
                        group.Remove("reset");
                    }
                    var children = new JsonArray(
                        groups.Select(group => (JsonNode?)group).ToArray()
                    );
                    var focus = await view.ExactAsync(
                        focusIds.Cast<string>().Distinct(StringComparer.Ordinal).ToArray(),
                        true
                    );
                    var forced = new JsonObject();
                    var context = new HashSet<string>(StringComparer.Ordinal);
                    foreach (
                        var path in (focus["paths"] as JsonObject)!.Select(pair =>
                            (JsonArray)pair.Value!
                        )
                    )
                        for (var index = 0; index < path.Count; index++)
                        {
                            var id = path[index]!.GetValue<string>();
                            context.Add(id);
                            if (index + 1 >= path.Count)
                                continue;
                            if (forced[id] is not JsonArray links)
                                forced[id] = links = new JsonArray();
                            var next = path[index + 1]!.GetValue<string>();
                            if (!links.Any(item => item!.GetValue<string>() == next))
                                links.Add((System.Text.Json.Nodes.JsonNode?)(next));
                        }
                    result["children"] = children;
                    result["focus"] = focus["results"]!.DeepClone();
                    result["presentationPaths"] = focus["paths"]!.DeepClone();
                    result["pathContext"] = (await view.ExactAsync(context.ToArray(), false))[
                        "results"
                    ]!.DeepClone();
                    result["forcedChildren"] = forced;
                    // The first page also carries Sessions with open questions, wherever they sit.
                    if (Query(query, "cursor") is null)
                        result["questionSessions"] = await view.QuestionSessionsAsync(50);
                    if (grouping is not null)
                    {
                        var nodes = WebUiAccess.Request(request) is null ? GroupNodes() : [];
                        result["groups"] = await view.GroupsAsync(grouping, mode, nodes);
                        // Tree paths are shown under their first row; Flat shows the focus row by itself.
                        result["presentationGroups"] = await view.PresentationGroupsAsync(
                            (focus["paths"] as JsonObject)!
                                .Select(pair =>
                                    mode == "flat-time"
                                        ? (pair.Value as JsonArray)?.LastOrDefault()
                                        : (pair.Value as JsonArray)?.FirstOrDefault()
                                )
                                .Select(row => row?.GetValue<string>())
                                .OfType<string>(),
                            grouping,
                            mode
                        );
                    }
                    return result;
                })
        );
        // Which results this viewer has seen, and seeing one.
        app.MapGet(
            "/api/session-list/seen",
            (HttpRequest request) =>
                request.HttpContext.Features.Get<BrowserPrincipal>()?.Viewer is { } viewer
                    ? Results.Ok(sessions.Seen.Read(viewer, id => WebUiAccess.Request(request)?.Allows(id) != false))
                    : Results.StatusCode(403)
        );
        app.MapPost(
            "/api/session-list/seen",
            async (HttpRequest request) =>
                await ListBody(
                    request,
                    async body =>
                    {
                        SessionListQueries.Keys(body.Select(pair => pair.Key), "sessionId", "resultAt");
                        var id = SessionCatalog.Text(sessions.Catalog.Resolve(BodyText(body, "sessionId") ?? "")["sessionId"]);
                        // Only a result the Session has can be seen, so a wrong clock never hides a later one.
                        if (
                            request.HttpContext.Features.Get<BrowserPrincipal>()?.Viewer is { } viewer
                            && id is not null
                            && WebUiAccess.Request(request)?.Allows(id) != false
                            && SessionCatalog.Number(body["resultAt"]) is { } result
                        )
                        {
                            JsonObject[] rows;
                            using (var snapshot = await sessions.OpenListSnapshotAsync())
                                rows = await sessions.CatalogPresentationsAsync([id], false, snapshot);
                            if (
                                rows.FirstOrDefault()?[SessionTurnResult.Field] is { } latest
                                && result <= SessionCatalog.Number(latest)
                            )
                                sessions.Seen.Mark(viewer, id, (long)result);
                        }
                        return new JsonObject { ["ok"] = true };
                    }
                )
        );
        app.MapPost(
            "/api/session-list/by-id",
            async (HttpRequest request) =>
                await ListBody(
                    request,
                    async body =>
                    {
                        SessionListQueries.Keys(
                            body.Select(pair => pair.Key),
                            "ids",
                            "includePaths",
                            "group",
                            "mode"
                        );
                        if (
                            body.ContainsKey("includePaths")
                            && (
                                body["includePaths"] is not JsonValue flag
                                || !flag.TryGetValue<bool>(out _)
                            )
                        )
                            throw new SessionListQueryException(
                                "SESSION_LIST_DTO_INVALID",
                                "includePaths must be boolean."
                            );
                        var grouping = SessionListQueries.Grouping(BodyText(body, "group"));
                        var mode = SessionListQueries.Mode(BodyText(body, "mode"));
                        using var snapshot = await sessions.OpenListSnapshotAsync();
                        var view = await ListViewAsync(request, snapshot);
                        var result = await view.ExactAsync(
                            SessionListQueries.Ids(body["ids"]),
                            body["includePaths"]?.GetValue<bool>() == true
                        );
                        // Grouped Sidebars place exact rows outside a loaded page by these keys.
                        if (grouping is not null)
                            result["presentationGroups"] = await view.PresentationGroupsAsync(
                                (result["results"] as JsonArray)!
                                    .Select(item =>
                                        SessionCatalog.Text(item?["resolution"]?["sessionId"])
                                    )
                                    .OfType<string>(),
                                grouping,
                                mode
                            );
                        return result;
                    }
                )
        );
        app.MapPost(
            "/api/session-list/children",
            async (HttpRequest request) =>
                await ListBody(
                    request,
                    async body =>
                    {
                        SessionListQueries.Keys(
                            body.Select(pair => pair.Key),
                            "mode",
                            "limit",
                            "parents",
                            "agent"
                        );
                        var mode =
                            !body.ContainsKey("mode") ? "time"
                            : body["mode"] is JsonValue modeValue
                            && modeValue.TryGetValue<string>(out var modeText)
                                ? SessionListQueries.Mode(modeText)
                            : throw new SessionListQueryException(
                                "SESSION_LIST_MODE_INVALID",
                                "mode must be time or flat-time."
                            );
                        // A single Sidebar branch can spend the existing 20 x 20 row budget
                        // on one consistent prefix, without walking revision-bound cursors.
                        var single = body["parents"] is JsonArray { Count: 1 } && !body.ContainsKey("agent");
                        var limit = BodyLimit(body, "limit", 10, single ? 400 : 20);
                        var agent =
                            !body.ContainsKey("agent") ? null
                            : body["agent"] is JsonValue agentValue
                            && agentValue.TryGetValue<string>(out var agentText)
                            && agentText.Length is > 0 and <= 128
                                ? agentText
                            : throw new SessionListQueryException(
                                "SESSION_LIST_AGENT_INVALID",
                                "agent is invalid."
                            );
                        if (agent is not null && mode != "time")
                            throw new SessionListQueryException(
                                "SESSION_LIST_MODE_INVALID",
                                "Agent-scoped children require time mode."
                            );
                        if (body["parents"] is not JsonArray parents || parents.Count > 20)
                            throw new SessionListQueryException(
                                "SESSION_LIST_CHILDREN_INVALID",
                                "parents accepts at most 20 requests."
                            );
                        var seen = new HashSet<string>(StringComparer.Ordinal);
                        var recent = new HashSet<string>(StringComparer.Ordinal);
                        var requests = new List<(string Id, string? Cursor)>();
                        foreach (var node in parents)
                        {
                            if (node is not JsonObject parent)
                                throw new SessionListQueryException(
                                    "SESSION_LIST_CHILDREN_INVALID",
                                    "Invalid child request."
                                );
                            SessionListQueries.Keys(
                                parent.Select(pair => pair.Key),
                                "parentSessionId",
                                "cursor",
                                "window"
                            );
                            var id = SessionCatalog.Text(parent["parentSessionId"]);
                            if (id is null || id.Length is < 1 or > 512 || !seen.Add(id))
                                throw new SessionListQueryException(
                                    "SESSION_LIST_CHILDREN_INVALID",
                                    "Child parent IDs must be unique bounded strings."
                                );
                            if (
                                parent.ContainsKey("cursor")
                                && SessionCatalog.Text(parent["cursor"]) is null
                            )
                                throw new SessionListQueryException(
                                    "SESSION_LIST_CHILDREN_INVALID",
                                    "Child cursor must be a string."
                                );
                            requests.Add((id, SessionCatalog.Text(parent["cursor"])));
                            if (
                                parent.ContainsKey("window")
                                && SessionListQueries.ChildWindow(
                                    SessionCatalog.Text(parent["window"])
                                )
                            )
                                recent.Add(id);
                        }
                        using var snapshot = await sessions.OpenListSnapshotAsync();
                        var view = await ListViewAsync(request, snapshot);
                        var pages = await view.ChildPagesAsync(
                            requests.ToArray(),
                            mode,
                            limit,
                            agent,
                            recentWindow: recent
                        );
                        var reset = pages.Any(page => page["reset"]!.GetValue<bool>());
                        foreach (var page in pages)
                            page.Remove("reset");
                        return new JsonObject
                        {
                            ["version"] = 1,
                            ["revision"] = view.Revision,
                            ["reset"] = reset,
                            ["children"] = new JsonArray(
                                pages.Select(page => (JsonNode?)page).ToArray()
                            ),
                        };
                    }
                )
        );
        app.MapPost(
            "/api/session-list/group-pages",
            async (HttpRequest request) =>
                await ListBody(
                    request,
                    async body =>
                    {
                        SessionListQueries.Keys(
                            body.Select(pair => pair.Key),
                            "group",
                            "mode",
                            "limit",
                            "childLimit",
                            "childWindow",
                            "groups"
                        );
                        var grouping =
                            SessionListQueries.Grouping(BodyText(body, "group"))
                            ?? throw new SessionListQueryException(
                                "SESSION_LIST_GROUP_INVALID",
                                "group must be agent or node."
                            );
                        var mode = SessionListQueries.Mode(BodyText(body, "mode"));
                        var limit = BodyLimit(body, "limit", 10, 100);
                        var childLimit = BodyLimit(body, "childLimit", 5, 20);
                        var recent = SessionListQueries.ChildWindow(BodyText(body, "childWindow"));
                        if (body["groups"] is not JsonArray groups || groups.Count > 20)
                            throw new SessionListQueryException(
                                "SESSION_LIST_GROUPS_INVALID",
                                "groups accepts at most 20 requests."
                            );
                        var seen = new HashSet<string>(StringComparer.Ordinal);
                        var windowed = new HashSet<string>(StringComparer.Ordinal);
                        var requests = new List<(string Key, string? Cursor)>();
                        foreach (var node in groups)
                        {
                            if (node is not JsonObject group)
                                throw new SessionListQueryException(
                                    "SESSION_LIST_GROUPS_INVALID",
                                    "Invalid group request."
                                );
                            SessionListQueries.Keys(
                                group.Select(pair => pair.Key),
                                "key",
                                "cursor",
                                "window"
                            );
                            var key = SessionCatalog.Text(group["key"]);
                            if (key is null || key.Length is < 1 or > 512 || !seen.Add(key))
                                throw new SessionListQueryException(
                                    "SESSION_LIST_GROUPS_INVALID",
                                    "Group keys must be unique bounded strings."
                                );
                            if (
                                group.ContainsKey("cursor")
                                && SessionCatalog.Text(group["cursor"]) is null
                            )
                                throw new SessionListQueryException(
                                    "SESSION_LIST_GROUPS_INVALID",
                                    "Group cursor must be a string."
                                );
                            requests.Add((key, SessionCatalog.Text(group["cursor"])));
                            // A first page flagged `recent` is the group's initial window.
                            if (
                                group.ContainsKey("window")
                                && SessionListQueries.ChildWindow(
                                    SessionCatalog.Text(group["window"])
                                )
                            )
                                windowed.Add(key);
                        }
                        using var snapshot = await sessions.OpenListSnapshotAsync();
                        var view = await ListViewAsync(request, snapshot);
                        var result = await view.GroupPagesAsync(
                            requests.ToArray(),
                            grouping,
                            mode,
                            limit,
                            windowed
                        );
                        // Tree-mode members carry the same child previews as Sidebar roots.
                        var previews =
                            mode == "flat-time"
                                ? []
                                : await view.ChildPagesAsync(
                                    result["groups"]!
                                        .AsArray()
                                        .SelectMany(group => group!["sessions"]!.AsArray())
                                        .Select(row =>
                                            (row!["id"]!.GetValue<string>(), (string?)null)
                                        )
                                        .ToArray(),
                                    mode,
                                    childLimit,
                                    previews: true,
                                    recentWindow: recent
                                        ? result["groups"]!
                                            .AsArray()
                                            .SelectMany(group => group!["sessions"]!.AsArray())
                                            .Select(row => row!["id"]!.GetValue<string>())
                                            .ToHashSet(StringComparer.Ordinal)
                                        : null
                                );
                        foreach (var preview in previews)
                        {
                            preview.Remove("nextCursor");
                            preview.Remove("reset");
                        }
                        result["children"] = new JsonArray(
                            previews.Select(preview => (JsonNode?)preview).ToArray()
                        );
                        return result;
                    }
                )
        );
        app.MapPost(
            "/api/session-list/descendant-activity",
            async (HttpRequest request) =>
                await ListBody(
                    request,
                    async body =>
                    {
                        SessionListQueries.Keys(body.Select(pair => pair.Key), "ids");
                        var ids = SessionListQueries.Ids(body["ids"]);
                        using var snapshot = await sessions.OpenListSnapshotAsync();
                        var view = await ListViewAsync(request, snapshot);
                        var activity = await view.DescendantActivityAsync(ids);
                        return new JsonObject
                        {
                            ["version"] = 1,
                            ["revision"] = view.Revision,
                            ["results"] = new JsonArray(
                                ids.Select(id =>
                                        (JsonNode?)
                                            new JsonObject
                                            {
                                                ["sessionId"] = id,
                                                ["busy"] = activity.GetValueOrDefault(id).Busy,
                                                ["waiting"] = activity.GetValueOrDefault(id).Waiting,
                                                ["running"] = activity.GetValueOrDefault(id).Running,
                                            }
                                    )
                                    .ToArray()
                            ),
                        };
                    }
                )
        );
        app.MapGet(
            "/api/session-list/search",
            (HttpRequest request) =>
                ListResult(async () =>
                {
                    SessionListQueries.Keys(
                        request.Query.Keys,
                        "q",
                        "limit",
                        "offset",
                        "agent",
                        "scope"
                    );
                    var query = SessionCatalog.Trim(Query(request.Query, "q") ?? "");
                    if (query.Length is < 1 or > 256)
                        throw new SessionListQueryException(
                            "SESSION_LIST_SEARCH_INVALID",
                            "q must contain 1 to 256 characters."
                        );
                    var agent = Query(request.Query, "agent");
                    if (agent is not null && agent.Length is < 1 or > 200)
                        throw new SessionListQueryException(
                            "SESSION_LIST_SEARCH_INVALID",
                            "agent must contain 1 to 200 characters."
                        );
                    var scope = Query(request.Query, "scope");
                    if (scope is not null and not "topics")
                        throw new SessionListQueryException(
                            "SESSION_LIST_SEARCH_INVALID",
                            "scope must be topics."
                        );
                    using var snapshot = await sessions.OpenListSnapshotAsync();
                    return await (await ListViewAsync(request, snapshot)).SearchAsync(
                        query,
                        SessionListQueries.Limit(Query(request.Query, "limit"), 50, 100),
                        SessionListQueries.Offset(Query(request.Query, "offset")),
                        agent,
                        scope == "topics"
                    );
                })
        );
        app.MapGet(
            "/api/session-list/archived",
            (HttpRequest request) =>
                ListResult(async () =>
                {
                    SessionListQueries.Keys(request.Query.Keys, "q", "agent", "limit", "offset");
                    var query = SessionCatalog.Trim(Query(request.Query, "q") ?? "");
                    if (query.Length > 256)
                        throw new SessionListQueryException(
                            "SESSION_LIST_SEARCH_INVALID",
                            "q must contain at most 256 characters."
                        );
                    using var snapshot = await sessions.OpenListSnapshotAsync();
                    return await (await ListViewAsync(request, snapshot)).ArchivedAsync(
                        query.Length == 0 ? null : query,
                        Query(request.Query, "agent"),
                        SessionListQueries.Limit(Query(request.Query, "limit"), 50, 100),
                        SessionListQueries.Offset(Query(request.Query, "offset"))
                    );
                })
        );
        app.MapGet(
            "/api/session-list/architecture",
            (HttpRequest request) =>
                ListResult(async () =>
                {
                    SessionListQueries.Keys(
                        request.Query.Keys,
                        "agent",
                        "limit",
                        "childLimit",
                        "cursor"
                    );
                    using var snapshot = await sessions.OpenListSnapshotAsync();
                    var view = await ListViewAsync(request, snapshot);
                    var agent = Query(request.Query, "agent");
                    var roots = await view.PageAsync(
                        "time",
                        SessionListQueries.Limit(Query(request.Query, "limit"), 50, 100),
                        Query(request.Query, "cursor"),
                        true,
                        agent
                    );
                    var rootIds = (roots["sessions"] as JsonArray)!
                        .OfType<JsonObject>()
                        .Select(row => row["id"]!.GetValue<string>())
                        .ToArray();
                    var children = await view.ChildPagesAsync(
                        rootIds.Select(id => (id, (string?)null)).ToArray(),
                        "time",
                        SessionListQueries.Limit(Query(request.Query, "childLimit"), 10, 20),
                        agent,
                        previews: true
                    );
                    foreach (var child in children)
                        child.Remove("reset");
                    var nodeCounts = await view.NodeCountsAsync();
                    if (!sessions.Capabilities.MasterNode && nodeCounts.FirstOrDefault(row => (string?)row?["node"] == "master") is { } unassigned)
                        nodeCounts.Remove(unassigned);
                    return new JsonObject
                    {
                        ["version"] = 1,
                        ["revision"] = view.Revision,
                        ["summary"] = await view.GlobalSummaryAsync(),
                        ["agentCounts"] = await view.AgentCountsAsync(),
                        ["nodeCounts"] = nodeCounts,
                        ["statusCounts"] = await view.StatusCountsAsync(agent),
                        ["agent"] = agent,
                        ["roots"] = roots,
                        ["children"] = new JsonArray(
                            children.Select(group => (JsonNode?)group).ToArray()
                        ),
                    };
                })
        );
        app.MapGet(
            "/api/session-list/descendants/{id}",
            (string id, HttpRequest request) =>
                ListResult(async () =>
                {
                    SessionListQueries.Keys(request.Query.Keys, "limit");
                    var raw = request
                        .HttpContext.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpRequestFeature>()
                        ?.RawTarget?.Split('?', 2)[0]
                        .Split('/')
                        .Last();
                    var canonical = Uri.UnescapeDataString(raw ?? id);
                    using var snapshot = await sessions.OpenListSnapshotAsync();
                    return await (await ListViewAsync(request, snapshot)).DescendantsAsync(
                        canonical,
                        SessionListQueries.Limit(Query(request.Query, "limit"), 20, 100)
                    );
                })
        );
    }

    private static string? Query(IQueryCollection query, string name)
    {
        if (!query.TryGetValue(name, out var values))
            return null;
        if (values.Count != 1)
            throw new SessionListQueryException(
                "SESSION_LIST_QUERY_INVALID",
                "Expected one query string."
            );
        return values[0];
    }

    // An absent value is null; a present value must be a string.
    private static string? BodyText(JsonObject body, string name) =>
        !body.ContainsKey(name) ? null
        : body[name] is JsonValue value && value.TryGetValue<string>(out var text) ? text
        : throw new SessionListQueryException(
            "SESSION_LIST_DTO_INVALID",
            $"{name} must be a string."
        );

    // Node names and online state for Sidebar Node groups.
    private Dictionary<string, SessionGroupNode> GroupNodes()
    {
        var nodes = new Dictionary<string, SessionGroupNode>(StringComparer.Ordinal);
        foreach (var node in sessions.NodeSummaries().OfType<JsonObject>())
            if (SessionCatalog.Text(node["id"]) is { } id)
                nodes[id] = new(
                    SessionCatalog.Text(node["displayName"]) is { Length: > 0 } name ? name : id,
                    SessionCatalog.Flag(node["online"])
                );
        // Without a master Node, the master group holds the Sessions that have no Node.
        if (!sessions.Capabilities.MasterNode)
            nodes["master"] = new("No node", false);
        return nodes;
    }

    private static int BodyLimit(JsonObject body, string name, int fallback, int max) =>
        !body.ContainsKey(name) ? fallback
        : SessionCatalog.Number(body[name]) is { } number
        && Math.Truncate(number) == number
        && number > 0
        && number <= max
            ? (int)number
        : throw new SessionListQueryException("SESSION_LIST_LIMIT_INVALID", "Invalid limit.");

    private static async Task<IResult> ListResult(Func<Task<JsonObject>> build)
    {
        try
        {
            using var timing = HttpRequestTrace.Measure("list");
            return HttpRequestTrace.Json(Results.Ok(JsonData.WebNode(await build())));
        }
        catch (SessionListQueryException error)
        {
            return Results.Json(
                new JsonObject { ["error"] = error.Message, ["code"] = error.Code },
                statusCode: error.Code == "SESSION_NOT_FOUND" ? 404 : 400
            );
        }
        catch (Exception error)
            when (error
                    is System.Text.Json.JsonException
                        or InvalidOperationException
                        or FormatException
                && error is not WebUiAccessException
            )
        {
            return Results.BadRequest(
                new JsonObject
                {
                    ["error"] = "Invalid Session list request",
                    ["code"] = "SESSION_LIST_DTO_INVALID",
                }
            );
        }
    }

    private static async Task<IResult> ListBody(
        HttpRequest request,
        Func<JsonObject, Task<JsonObject>> build
    )
    {
        try
        {
            var body = await JsonNode.ParseAsync(request.Body) as JsonObject;
            return body is null
                ? Results.BadRequest(
                    new JsonObject
                    {
                        ["error"] = "Request must be an object",
                        ["code"] = "SESSION_LIST_DTO_INVALID",
                    }
                )
                : await ListResult(() => build(body));
        }
        catch (System.Text.Json.JsonException)
        {
            return Results.BadRequest(
                new JsonObject { ["error"] = "Invalid JSON", ["code"] = "SESSION_LIST_DTO_INVALID" }
            );
        }
    }
}
