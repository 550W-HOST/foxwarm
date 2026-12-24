using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    private void RegisterRelationRoutes(WebApplication app)
    {
        foreach (var action in new[] { "archive", "pin", "move", "promote" })
        {
            app.MapPost(
                "/api/sessions/{id}/" + action,
                async (string id, HttpRequest request) =>
                {
                    var canonical = await CatalogRouteAsync(request);
                    if (canonical is null)
                        return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                    if (!sessions.Accepting)
                        return Results.StatusCode(503);
                    return await PresentationResult(canonical, action switch
                    {
                        "archive" => "ARCHIVE_SESSION_FAILED",
                        "move" => "MOVE_SESSION_FAILED",
                        "promote" => "PROMOTE_FAILED",
                        _ => "PIN_SESSION_FAILED",
                    }, async () =>
                    {
                        var body =
                            await JsonNode.ParseAsync(request.Body) as JsonObject
                            ?? new JsonObject();
                        PresentationChange change;
                        if (action == "pin")
                        {
                            if (
                                body["pinned"] is not JsonValue value
                                || !value.TryGetValue<bool>(out var pinned)
                            )
                                return Results.BadRequest(
                                    new JsonObject { ["error"] = "pinned must be a boolean" }
                                );
                            change = await runtime.ChangePresentationAsync(catalog =>
                                catalog.PinAsync(canonical, pinned)
                            );
                        }
                        else if (action == "archive")
                        {
                            var archived = !(
                                body["archived"] is JsonValue flag
                                && flag.TryGetValue<bool>(out var value)
                                && !value
                            );
                            var descendants =
                                body["includeDescendants"] is JsonValue option
                                && option.TryGetValue<bool>(out var include)
                                && include;
                            change = await runtime.ChangePresentationAsync(catalog =>
                                catalog.ArchiveAsync(canonical, archived, descendants)
                            );
                        }
                        else
                            change = await runtime.ChangePresentationAsync(catalog =>
                                catalog.MoveAsync(canonical, body, action == "promote")
                            );
                        return Results.Ok(JsonData.WebNode(change.Result));
                    });
                }
            );
        }
        // Several Sessions as one change; the preview says how many descendants could join it.
        app.MapPost("/api/session-list/archive/preview", (HttpRequest request) =>
            PresentationResult(null, "ARCHIVE_SESSION_FAILED", async () =>
            {
                var (ids, _) = await ArchiveBody(request);
                var descendants = await runtime.Catalog.QueryAsync(() => runtime.Catalog.ArchiveDescendantCount(ids));
                return Results.Ok(new JsonObject { ["descendants"] = descendants });
            }));
        app.MapPost("/api/session-list/archive", async (HttpRequest request) =>
            !sessions.Accepting
                ? Results.StatusCode(503)
                : await PresentationResult(null, "ARCHIVE_SESSION_FAILED", async () =>
                {
                    var (ids, body) = await ArchiveBody(request);
                    if (body["archived"] is not JsonValue flag || !flag.TryGetValue<bool>(out var archived))
                        throw new SessionPresentationException("archived must be a boolean", "ARCHIVE_REQUEST_INVALID");
                    var change = await runtime.ChangePresentationAsync(catalog =>
                        catalog.ArchiveManyAsync(ids, archived, SessionCatalog.Flag(body["includeDescendants"]))
                    );
                    return Results.Ok(JsonData.WebNode(change.Result));
                }));
    }

    private const int ArchiveLimit = 200;

    private static async Task<(string[] Ids, JsonObject Body)> ArchiveBody(HttpRequest request)
    {
        var body = await JsonNode.ParseAsync(request.Body) as JsonObject ?? new JsonObject();
        var requested = body["sessionIds"] as JsonArray ?? [];
        var ids = requested.Select(SessionCatalog.Text).OfType<string>().Where(id => id.Trim().Length > 0).ToArray();
        if (ids.Length is 0 or > ArchiveLimit || ids.Length != requested.Count)
            throw new SessionPresentationException(
                $"sessionIds must list 1 to {ArchiveLimit} Session IDs",
                "ARCHIVE_REQUEST_INVALID"
            );
        return (ids, body);
    }

    private static async Task<IResult> PresentationResult(string? sessionId, string failure, Func<Task<IResult>> run)
    {
        try
        {
            return await run();
        }
        catch (SessionPresentationException error)
        {
            var body = new JsonObject { ["error"] = error.Message, ["code"] = error.Code };
            if (sessionId is not null)
                body["sessionId"] = sessionId;
            return Results.Json(body, statusCode: error.Status);
        }
        catch (PresentationCommittedException error)
        {
            return Results.Json(
                new JsonObject
                {
                    ["error"] = error.Message,
                    ["committed"] = true,
                    ["result"] = JsonData.WebNode(error.Change.Result),
                },
                statusCode: 500
            );
        }
        catch (System.Data.Common.DbException error)
        {
            return Results.Json(
                new JsonObject { ["error"] = error.Message, ["code"] = failure },
                statusCode: 500
            );
        }
        catch (System.Text.Json.JsonException error)
        {
            return Results.BadRequest(new JsonObject { ["error"] = error.Message });
        }
    }
}
