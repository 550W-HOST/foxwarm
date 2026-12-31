using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    private static string WebSender(HttpRequest request)
    {
        var principal = request.HttpContext.Features.GetRequiredFeature<BrowserPrincipal>();
        return $"{principal.Kind}:{principal.Id}";
    }

    private static WebSend? ReadWebSend(HttpRequest request, JsonObject input, bool initialPost = false)
    {
        var id = SessionWait.Text(input["clientMessageId"]);
        if (!WebSend.ValidId(id) || input["attempt"] is not JsonValue value
            || !value.TryGetValue<int>(out var attempt) || attempt < 1)
            return null;
        var scope = SessionWait.Text(input["sendScope"]);
        if (initialPost && attempt == 1 && !input.ContainsKey("sendScope")) scope = "";
        else if (string.IsNullOrEmpty(scope)) return null;
        return new(scope, WebSender(request), id!, attempt);
    }

    private static IResult SendConflict(WebSendConflict conflict) =>
        Results.Conflict(new JsonObject { ["code"] = conflict.Code, ["error"] = "Message attempt is no longer valid." });

    // A Session this sender can't open reads like one that doesn't exist.
    private string[] NotifyTargets(WebUiRequest? scoped, string source, string[] requested) =>
        requested.Select(id =>
        {
            var canonical = SessionCatalog.Text(runtime.Catalog.Resolve(id)["sessionId"]);
            if (canonical is null || canonical == source || scoped?.Allows(canonical) == false)
                throw new NotifyUnavailableException(id, "unavailable");
            return sessions.NotifyProblem(canonical) is { } problem ? throw new NotifyUnavailableException(id, problem) : canonical;
        }).Distinct(StringComparer.Ordinal).ToArray();

    private void RegisterWebSendRoutes(WebApplication app)
    {
        app.MapPost("/api/sessions/{id}/message-scope", async (string id, HttpRequest request) =>
        {
            using var use = await UseRouteOwnerAsync(request, id);
            if (use is null) return Results.NotFound();
            var owner = use.Owner;
            var instance = await owner.Entry.SaveLane.WebSendInstanceAsync(() => WebUiAccess.Request(request)?.Require(owner.Id));
            return Results.Ok(new JsonObject
            {
                ["sendScope"] = $"{instance}:{WebSender(request)}",
                ["serverTime"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            });
        });
        app.MapPost("/api/sessions/{id}/message-close", async (string id, HttpRequest request) =>
        {
            try
            {
                if (await JsonNode.ParseAsync(request.Body) is not JsonObject { Count: 3 } body
                    || ReadWebSend(request, body) is not { } send)
                    return Results.BadRequest(new JsonObject { ["error"] = "Invalid message attempt." });
                using var use = await UseRouteOwnerAsync(request, id);
                if (use is null) return Results.NotFound();
                var owner = use.Owner;
                var accepted = await owner.Entry.SaveLane.CloseWebSendAsync(send,
                    () => WebUiAccess.Request(request)?.Require(owner.Id));
                return Results.Ok(new JsonObject { ["accepted"] = accepted });
            }
            catch (JsonException)
            {
                return Results.BadRequest(new JsonObject { ["error"] = "Invalid JSON." });
            }
            catch (WebSendConflict conflict)
            {
                return SendConflict(conflict);
            }
        });
    }
}
