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

    private static WebSend? ReadWebSend(HttpRequest request, JsonObject input)
    {
        var id = SessionWait.Text(input["clientMessageId"]);
        if (!WebSend.ValidId(id) || SessionWait.Text(input["sendScope"]) is not { Length: > 0 } scope
            || input["attempt"] is not JsonValue value || !value.TryGetValue<int>(out var attempt) || attempt < 1)
            return null;
        return new(scope, WebSender(request), id!, attempt);
    }

    private static IResult SendConflict(WebSendConflict conflict) =>
        Results.Conflict(new JsonObject { ["code"] = conflict.Code, ["error"] = "Message attempt is no longer valid." });

    private void RegisterWebSendRoutes(WebApplication app)
    {
        app.MapPost("/api/sessions/{id}/message-scope", async (string id, HttpRequest request) =>
        {
            using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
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
                using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
                if (use is null) return Results.NotFound();
                var owner = use.Owner;
                var accepted = await owner.Registry.Ingress.CloseWebSendAsync(owner.Id, send,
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
