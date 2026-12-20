using System.Net.WebSockets;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Code;
using Foxwarm.Terminal;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    private void RegisterTerminalRoutes(WebApplication app)
    {
        app.MapGet("/api/sessions/{id}/node-access", async (HttpContext context) =>
        {
            if (WebUiAccess.Request(context) is not { } viewer || RouteIdentity(context.Request) is not { } session)
                return Results.NotFound();
            var access = await MemberNodeAccess.ResolveAsync(sessions, viewer, session, context.RequestAborted);
            return Results.Ok(new JsonObject
            {
                ["nodeId"] = access?.NodeId,
                ["cwd"] = access?.Cwd,
                ["code"] = access?.Code == true,
                ["terminal"] = access?.Terminal == true,
            });
        });
        var terminalRouter = this.terminalRouter;
        if (terminalRouter is null)
        {
            // Without the Code workbench (RuntimeCapabilities.CodeWorkbench) the list is the only
            // route, so the WebUI's registry poll reads an empty, unsupported registry.
            app.MapGet(
                "/api/terminals",
                () =>
                    Results.Ok(
                        new JsonObject
                        {
                            ["terminals"] = new JsonArray(),
                            ["supported"] = false,
                            ["owner"] = "master",
                        }
                    )
            );
            return;
        }
        app.MapGet(
            "/api/terminals",
            async (HttpContext context) =>
            {
                var owner = MemberNodeAccess.Owner(context);
                var rows = await terminalRouter.ListAsync(context.RequestAborted, owner?.NodeId);
                return Results.Ok(new JsonObject
                {
                    ["terminals"] = JsonData.WebNode(await terminalRouter.Owners.FilterAsync(owner, rows, context.RequestAborted)),
                    ["supported"] = terminalRouter.Supported,
                    ["owner"] = "master",
                });
            }
        );
        app.MapPost(
            "/api/terminals",
            async (HttpRequest request) =>
            {
                JsonObject body;
                try
                {
                    body =
                        await JsonNode.ParseAsync(
                            request.Body,
                            cancellationToken: request.HttpContext.RequestAborted
                        ) as JsonObject
                        ?? throw new InvalidDataException("Terminal input must be an object.");
                }
                catch (Exception error) when (error is JsonException or InvalidDataException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
                try
                {
                    var owner = MemberNodeAccess.Owner(request.HttpContext);
                    var access = MemberNodeAccess.For(request.HttpContext);
                    var nodeId = body["nodeId"]?.GetValue<string>()?.Trim() ?? owner?.NodeId ?? "master";
                    if (owner is not null && nodeId != owner.NodeId) return Results.StatusCode(403);
                    var cwd = body["cwd"]?.GetValue<string>() ?? access?.Cwd ?? Environment.CurrentDirectory;
                    var cols = body["cols"]?.GetValue<int>() ?? 100;
                    var rows = body["rows"]?.GetValue<int>() ?? 30;
                    var token = request.HttpContext.RequestAborted;
                    var record = await terminalRouter.Owners.CreateAsync(owner,
                        () => terminalRouter.CreateAsync(nodeId, cwd, cols, rows, token), token);
                    var scope = access is null ? "" : $"&sessionId={Uri.EscapeDataString(access.SessionId)}&nodeId={Uri.EscapeDataString(access.NodeId)}";
                    return Results.Ok(
                        new JsonObject
                        {
                            ["success"] = true,
                            ["terminal"] = JsonData.WebNode(record),
                            ["streamPath"] =
                                $"/api/terminals/stream?terminalId={Uri.EscapeDataString(record["id"]!.GetValue<string>())}{scope}",
                        }
                    );
                }
                catch (CodeServiceException error)
                {
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = error.Message,
                            ["code"] = JsonData.WebNode(error.Code),
                        },
                        statusCode: error.Status
                    );
                }
                catch (Exception error)
                    when (error
                            is IOException
                                or InvalidOperationException
                                or PlatformNotSupportedException
                                or DirectoryNotFoundException
                                or ArgumentOutOfRangeException
                    )
                {
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message },
                        statusCode: 400
                    );
                }
            }
        );
        app.MapGet(
            "/api/terminals/{id}",
            async (string id, HttpContext context) =>
            {
                try
                {
                    var owner = MemberNodeAccess.Owner(context);
                    var record = terminalRouter.Owners.Matches(id, owner)
                        ? await terminalRouter.GetAsync(id, context.RequestAborted, owner?.NodeId) : null;
                    return record is null
                        ? Results.NotFound(new JsonObject { ["error"] = "Terminal not found." })
                        : Results.Ok(new JsonObject { ["terminal"] = JsonData.WebNode(record) });
                }
                catch (CodeServiceException error)
                {
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = error.Message,
                            ["code"] = JsonData.WebNode(error.Code),
                        },
                        statusCode: error.Status
                    );
                }
            }
        );
        app.MapDelete(
            "/api/terminals/{id}",
            async (string id, HttpContext context) =>
            {
                try
                {
                    var owner = MemberNodeAccess.Owner(context);
                    if (!terminalRouter.Owners.Matches(id, owner)) return Results.NotFound();
                    await terminalRouter.CloseAsync(id, "client", context.RequestAborted, owner?.NodeId);
                    return Results.Ok(new JsonObject { ["success"] = true, ["closed"] = true });
                }
                catch (CodeServiceException error)
                {
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = error.Message,
                            ["code"] = JsonData.WebNode(error.Code),
                        },
                        statusCode: error.Status
                    );
                }
            }
        );
        app.MapMethods(
            "/api/terminals/stream",
            [HttpMethods.Get, HttpMethods.Connect],
            async (HttpContext context) =>
            {
                if (!context.WebSockets.IsWebSocketRequest)
                {
                    context.Response.StatusCode = 400;
                    return;
                }
                var id = context.Request.Query["terminalId"].FirstOrDefault();
                if (string.IsNullOrWhiteSpace(id))
                {
                    context.Response.StatusCode = 400;
                    return;
                }
                var owner = MemberNodeAccess.Owner(context);
                try
                {
                    if (!terminalRouter.Owners.Matches(id, owner)
                        || await terminalRouter.GetAsync(id, context.RequestAborted, owner?.NodeId) is null)
                    {
                        context.Response.StatusCode = 404;
                        await context.Response.WriteAsJsonAsync(
                            new JsonObject { ["error"] = "Terminal not found." }
                        );
                        return;
                    }
                }
                catch (CodeServiceException error)
                {
                    context.Response.StatusCode = error.Status;
                    await context.Response.WriteAsJsonAsync(
                        new JsonObject
                        {
                            ["error"] = error.Message,
                            ["code"] = JsonData.WebNode(error.Code),
                        }
                    );
                    return;
                }
                using var socket = await context.WebSockets.AcceptWebSocketAsync(
                    new WebSocketAcceptContext
                    {
                        KeepAliveInterval = TimeSpan.FromSeconds(30),
                        KeepAliveTimeout = TimeSpan.FromSeconds(60),
                    }
                );
                try
                {
                    await terminalRouter.AttachAsync(
                        id,
                        socket,
                        context.RequestAborted,
                        context.Request.Query["control"] == "code",
                        owner?.NodeId
                    );
                }
                catch (CodeServiceException error)
                {
                    if (socket.State == WebSocketState.Open)
                    {
                        await socket.SendAsync(
                            System.Text.Encoding.UTF8.GetBytes(
                                JsonData.Serialize(
                                    new JsonObject
                                    {
                                        ["type"] = "error",
                                        ["message"] = error.Message,
                                    }
                                )
                            ),
                            WebSocketMessageType.Text,
                            true,
                            CancellationToken.None
                        );
                        await socket.CloseOutputAsync(
                            WebSocketCloseStatus.NormalClosure,
                            "Terminal unavailable",
                            CancellationToken.None
                        );
                    }
                }
            }
        );
    }
}
