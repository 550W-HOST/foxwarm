using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    private void RegisterLiveRoutes(WebApplication app)
    {
        if (sessions.Capabilities.Profile is not null)
            return;
        app.MapGet("/api/live/status", () =>
        {
            var live = sessions.Models.Capture().Live;
            return Results.Ok(new JsonObject
            {
                ["enabled"] = live is not null,
                ["model"] = live?.Model,
                ["service"] = live?.BaseUrl.Host,
            });
        });
        app.MapMethods("/api/sessions/{id}/live", [HttpMethods.Get, HttpMethods.Connect],
            async (HttpContext context, string id) =>
            {
                if (!context.Features.GetRequiredFeature<BrowserPrincipal>().Administrator)
                {
                    context.Response.StatusCode = 403;
                    return;
                }
                if (!context.WebSockets.IsWebSocketRequest || sessions.Models.Capture().Live is not { } connection)
                {
                    context.Response.StatusCode = 400;
                    return;
                }
                using var use = await UseRouteOwnerAsync(context.Request, id);
                if (use is null || use.Owner.Entry.WithState(s => ExternalRuntimeState.IsExternal(s.AuthorityEnvelope)))
                {
                    context.Response.StatusCode = 404;
                    return;
                }
                var request = WebUiAccess.Request(context);
                using var socket = await context.WebSockets.AcceptWebSocketAsync();
                using var call = new LiveCall(sessions, use.Owner, connection, socket,
                    WebUiAccess.Sender(context.Request), WebUiAccess.Author(context.Request),
                    () => request?.Current != false, context.RequestAborted, app.Lifetime.ApplicationStopping);
                await call.RunAsync();
            });
    }
}
