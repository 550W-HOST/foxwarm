using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

/// <summary>
/// Administrator installation activity (System › Activity): who ran which tool, on which Node,
/// with which effect. Scoped browser identities are not on the route allowlist.
/// </summary>
internal sealed partial class WebUIChannel
{
    private static readonly HashSet<string> ActivityFields = new(
        [
            "from",
            "to",
            "beforeTime",
            "beforeKey",
            "limit",
            "sessionId",
            "tree",
            "agent",
            "executionAgent",
            "node",
            "tool",
            "kind",
            "outcome",
            "initiator",
            "origin",
            "text",
        ],
        StringComparer.Ordinal
    );

    private static readonly HashSet<string> ActivityOutcomes = new(
        [
            "ok",
            "error",
            "denied",
            "approval-rejected",
            "approval-expired",
            "cancelled",
            "skipped",
            "problems",
        ],
        StringComparer.Ordinal
    );

    private static readonly HashSet<string> ActivityOrigins = new(
        ["model", "timer-script", "webhook-script", "grant-script", "external-mcp"],
        StringComparer.Ordinal
    );

    private static IResult ActivityError(string message) =>
        Results.Json(
            new JsonObject { ["code"] = "ACTIVITY_INVALID_QUERY", ["error"] = message },
            statusCode: 400
        );

    internal static ActivityQuery ParseActivityQuery(JsonObject body, ActivityIndex activity)
    {
        foreach (var pair in body)
            if (!ActivityFields.Contains(pair.Key))
                throw new ArgumentException("Unknown activity filter: " + pair.Key + ".");
        string? Text(string name, int max = 256)
        {
            if (body[name] is null)
                return null;
            if (
                body[name] is not JsonValue value
                || !value.TryGetValue<string>(out var text)
                || text.Length is 0
                || text.Length > max
            )
                throw new ArgumentException(name + " must be a non-empty string.");
            return text;
        }
        long? Time(string name)
        {
            if (body[name] is null)
                return null;
            if (
                SessionWait.Number(body[name]) is not double number
                || !double.IsFinite(number)
                || number < 0
                || number != Math.Floor(number)
            )
                throw new ArgumentException(name + " must be epoch milliseconds.");
            return (long)number;
        }
        var limit = Time("limit") ?? 100;
        if (limit is < 1 or > ActivityIndex.MaxLimit)
            throw new ArgumentException($"limit must be 1 to {ActivityIndex.MaxLimit}.");
        var kind = Text("kind") ?? "changes";
        if (kind is not ("changes" or "all") && !ActivityKinds.All.Contains(kind))
            throw new ArgumentException("Unknown activity kind.");
        var outcome = Text("outcome");
        if (outcome is not null && !ActivityOutcomes.Contains(outcome))
            throw new ArgumentException("Unknown activity outcome.");
        var origin = Text("origin");
        if (origin is not null && !ActivityOrigins.Contains(origin))
            throw new ArgumentException("Unknown activity origin.");
        var beforeTime = Time("beforeTime");
        var beforeKey = Text("beforeKey", 1024);
        if (beforeTime is null != beforeKey is null)
            throw new ArgumentException("beforeTime and beforeKey go together.");
        IReadOnlyCollection<string>? scope = null;
        var sessionId = Text("sessionId");
        var tree = false;
        if (body["tree"] is not null)
        {
            if (body["tree"] is not JsonValue flag || !flag.TryGetValue<bool>(out tree))
                throw new ArgumentException("tree must be a boolean.");
        }
        if (sessionId is not null)
            scope = tree ? activity.TreeSessions(sessionId) : [sessionId];
        if (Text("agent") is { } agent)
        {
            var owned = activity.AgentSessions(agent);
            scope = scope is null
                ? owned
                : scope.Intersect(owned, StringComparer.Ordinal).ToArray();
        }
        return new ActivityQuery(
            Time("from"),
            Time("to"),
            beforeTime,
            beforeKey,
            (int)limit,
            scope,
            Text("executionAgent"),
            Text("node"),
            Text("tool"),
            kind,
            outcome,
            Text("initiator", 64),
            origin,
            Text("text", 200)
        );
    }

    private void RegisterActivityRoutes(WebApplication app)
    {
        app.MapPost(
            "/api/activity",
            async (HttpRequest request) =>
            {
                ActivityQuery query;
                try
                {
                    var body =
                        await JsonNode.ParseAsync(
                            request.Body,
                            cancellationToken: request.HttpContext.RequestAborted
                        ) as JsonObject
                        ?? throw new ArgumentException("Expected an activity filter object.");
                    query = ParseActivityQuery(body, sessions.Activity);
                }
                catch (Exception error)
                    when (error is ArgumentException or System.Text.Json.JsonException)
                {
                    return ActivityError(error.Message);
                }
                using var timing = HttpRequestTrace.Measure("activity");
                var result = await Task.Run(
                    () => sessions.Activity.Query(query),
                    request.HttpContext.RequestAborted
                );
                return HttpRequestTrace.Json(Results.Json(result));
            }
        );
        // The files one Session changed or sent through file tools, or its subtree's with
        // tree=1, for the Session panel.
        app.MapGet(
            "/api/sessions/{id}/files",
            async (string id, HttpRequest request) =>
            {
                IReadOnlyCollection<string> scope;
                string root;
                var offset = 0;
                var limit = ActivityIndex.DefaultFiles;
                var depth = 0;
                string? group = null;
                try
                {
                    foreach (var key in request.Query.Keys)
                        if (key is not ("tree" or "group" or "offset" or "limit" or "depth"))
                            throw new ArgumentException("Unknown files query parameter.");
                    // Paging: a group's files after `offset`, in the same order.
                    int Whole(string name, int fallback, int min, int max)
                    {
                        if (!request.Query.TryGetValue(name, out var raw))
                            return fallback;
                        return System.Text.RegularExpressions.Regex.IsMatch(raw.ToString(), "^(0|[1-9][0-9]*)$")
                            && int.TryParse(raw.ToString(), out var value)
                            && value >= min
                            && value <= max
                            ? value
                            : throw new ArgumentException($"{name} must be an integer from {min} to {max}.");
                    }
                    offset = Whole("offset", 0, 0, int.MaxValue);
                    limit = Whole("limit", ActivityIndex.DefaultFiles, 1, ActivityIndex.MaxFiles);
                    depth = Whole("depth", 0, 0, ActivityIndex.MaxFileDepth);
                    if (request.Query.TryGetValue("group", out var rawGroup))
                        group = ArchiveToolEffects.FileGroups.FirstOrDefault(item => item.Name == rawGroup.ToString())?.Name
                            ?? throw new ArgumentException("Unknown files group.");
                    var tree = request.Query["tree"].ToString() switch
                    {
                        "" or "0" => false,
                        "1" => true,
                        _ => throw new ArgumentException("tree must be 0 or 1."),
                    };
                    var requested = RouteIdentity(request) ?? id;
                    var resolution = await sessions.Catalog.QueryAsync(() => sessions.Catalog.Resolve(requested));
                    if (SessionCatalog.Text(resolution["kind"]) is "missing" or "ambiguous")
                        return Results.Json(
                            new JsonObject
                            {
                                ["code"] = "SESSION_NOT_FOUND",
                                ["error"] = "Session not found.",
                            },
                            statusCode: 404
                        );
                    root = SessionCatalog.Text(resolution["sessionId"])!;
                    scope = tree ? await sessions.Catalog.QueryAsync(() => sessions.Activity.TreeSessions(root)) : [root];
                }
                catch (ArgumentException error)
                {
                    return ActivityError(error.Message);
                }
                var result = await Task.Run(
                    () => sessions.Activity.Files(scope, offset, limit, group, depth),
                    request.HttpContext.RequestAborted
                );
                result["sessionId"] = root;
                // The directory the Session's relative paths start from, for showing paths
                // relative to it: its own, else on master its Agent directory.
                var row = await sessions.Catalog.QueryAsync(() => sessions.Catalog.Get(root));
                var cwdNode = SessionCatalog.Text(row?["currentNode"]) ?? "master";
                result["cwd"] =
                    SessionCatalog.Text(row?["cwd"])
                    ?? (
                        sessions.Capabilities.MasterNode && cwdNode == "master" && SessionCatalog.Text(row?["agent"]) is { } agent
                            ? sessions.AgentDirectory(agent)
                            : null
                    );
                result["cwdNode"] = cwdNode;
                return HttpRequestTrace.Json(Results.Json(result));
            }
        );
    }
}
