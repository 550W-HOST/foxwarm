using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    // Administrator-only read of a Session's plan (not in the scoped-identity allowlist).
    private void RegisterPlanRoutes(WebApplication app)
    {
        app.MapGet(
            "/api/sessions/{id}/plan",
            async (string id, HttpRequest request) =>
            {
                try
                {
                    SessionListQueries.Keys(request.Query.Keys, "node");
                    var node = Query(request.Query, "node");
                    var view = await sessions.PlanViewAsync(
                        RouteIdentity(request) ?? id,
                        string.IsNullOrEmpty(node) ? null : node,
                        request.HttpContext.RequestAborted
                    );
                    return Results.Ok(JsonData.WebNode(view));
                }
                catch (SessionListQueryException error)
                {
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message, ["code"] = error.Code },
                        statusCode: error.Code == "SESSION_NOT_FOUND" ? 404 : 400
                    );
                }
                catch (SessionPlanException error)
                {
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message, ["code"] = error.Code },
                        statusCode: error.Code == "PLAN_INVALID" ? 422 : 404
                    );
                }
            }
        );
    }
}
