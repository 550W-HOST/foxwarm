using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    // Topic and subtree views share the full Workbench catalog scope.
    private void RegisterSimpleModeRoutes(WebApplication app)
    {
        // One Session's subtree: descendants with their state and Task for progress cards, and the
        // open questions and pending approvals of the whole subtree for one dock.
        app.MapGet(
            "/api/sessions/{id}/subtree",
            async (string id, HttpRequest request) =>
            {
                try
                {
                    SessionListQueries.Keys(request.Query.Keys, "limit", "offset");
                    var requested = RouteIdentity(request) ?? id;
                    var limit = SessionListQueries.Limit(Query(request.Query, "limit"), 50, 100);
                    var offset = SessionListQueries.Offset(Query(request.Query, "offset"));
                    var token = request.HttpContext.RequestAborted;
                    token.ThrowIfCancellationRequested();
                    JsonObject view;
                    if (WebUiAccess.Request(request) is null)
                        view = await sessions.SubtreeViewAsync(requested, limit, offset, token);
                    else
                    {
                        Func<Task<JsonObject>> loadRequests;
                        using (var snapshot = await sessions.OpenListSnapshotAsync())
                            loadRequests = await (await ListViewAsync(request, snapshot))
                                .MemberSubtreeAsync(requested, limit, offset, token);
                        view = await loadRequests();
                    }
                    foreach (
                        var group in (view["requests"] as JsonArray ?? []).OfType<JsonObject>()
                    )
                        MarkDecidableApprovals(request, group);
                    return Results.Ok(JsonData.WebNode(view));
                }
                catch (SessionListQueryException error)
                {
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message, ["code"] = error.Code },
                        statusCode: error.Code == "SESSION_NOT_FOUND" ? 404 : 400
                    );
                }
            }
        );
        // Simple-mode topics: the default Agent's top-level Sessions, most recent first.
        app.MapGet(
            "/api/session-list/topics",
            (HttpRequest request) =>
                ListResult(async () =>
                {
                    SessionListQueries.Keys(request.Query.Keys, "limit", "empty", "current");
                    var limit = SessionListQueries.Limit(Query(request.Query, "limit"), 20, 50);
                    // empty=hide: topics someone has written in, plus `current`; empty=only: the rest.
                    bool? empty = Query(request.Query, "empty") switch
                    {
                        null => null,
                        "hide" => false,
                        "only" => true,
                        _ => throw new SessionListQueryException("SESSION_LIST_DTO_INVALID", "Request has an invalid shape."),
                    };
                    var current = empty == false ? Query(request.Query, "current") : null;
                    JsonObject[] rows;
                    if (WebUiAccess.Request(request) is null)
                        rows = await sessions.TopicRowsAsync(limit, empty, current);
                    else
                    {
                        using var snapshot = await sessions.OpenListSnapshotAsync();
                        rows = await (await ListViewAsync(request, snapshot)).TopicsAsync(limit, empty, current);
                    }
                    return new JsonObject
                    {
                        ["version"] = 1,
                        ["agent"] = WebUiMode.DefaultAgent,
                        ["sessions"] = new JsonArray(
                            rows.Select(row => (JsonNode?)row).ToArray()
                        ),
                    };
                })
        );
    }
}
