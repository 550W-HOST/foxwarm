using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Channels.WebUi;
using Foxwarm.Code;

namespace Foxwarm.Nodes;

internal static class NodeRoutes
{
    internal static void Register(
        WebApplication app,
        SessionManager sessions,
        PublicWebAddress address,
        bool usePublicTemplateUrl = false,
        NetworkAccess? networkAccess = null
    )
    {
        var hub = sessions.Nodes;
        const string sharing = "/api/nodes/{nodeId}/desktop-sharing";
        app.MapGet(sharing, (HttpContext context, string nodeId) => ManageDesktop(context, nodeId, "status"));
        app.MapGet(sharing + "/windows", (HttpContext context, string nodeId) => ManageDesktop(context, nodeId, "windows"));
        app.MapPost(sharing, (HttpContext context, string nodeId, JsonObject args) => ManageDesktop(context, nodeId, null, args));

        async Task<IResult> ManageDesktop(HttpContext context, string nodeId, string? operation, JsonObject? args = null)
        {
            context.Response.Headers.CacheControl = "no-store";
            static IResult Error(int status, string code, string message) => Results.Json(
                new JsonObject { ["code"] = code, ["error"] = message }, MainJsonContext.Default.JsonObject, statusCode: status);
            if (context.Features.Get<BrowserPrincipal>() is not { Administrator: true })
                return Error(403, "DESKTOP_SHARING_FORBIDDEN", "Only an administrator can manage desktop sharing.");
            if (operation is null)
            {
                operation = SessionWait.Text(args?["action"]);
                if (operation is not ("share" or "stop"))
                    return Error(400, "invalid_request", "Invalid desktop sharing request.");
            }
            try
            {
                return Results.Json(await sessions.DesktopSharingAsync(
                    Uri.UnescapeDataString(nodeId), operation, args ?? new(), context.RequestAborted), MainJsonContext.Default.JsonObject);
            }
            catch (CodeServiceException error) { return Error(error.Status, error.Code, error.Message); }
        }

        app.MapGet(
            "/api/nodes",
            async (CancellationToken token) =>
                Results.Json(
                    new JsonObject
                    {
                        ["nodes"] = JsonData.WebNode(
                            await sessions.NodeSummariesAsync(
                                Foxwarm.Terminal.TerminalRegistry.IsSupported,
                                token
                            )
                        ),
                        ["masterNode"] = sessions.Capabilities.MasterNode,
                        ["agentDefaultNode"] = sessions.Models
                            .ConfigurationOwner
                            ?.AgentDefaultNode,
                        // Node previews are configured: master and Nodes offering
                        // `port-tunnel` have ports to preview.
                        ["previews"] = sessions.Previews is not null,
                    }
                )
        );
        async Task<IResult> PublishedPorts(HttpContext context, string nodeId, string tool, int? port = null, string? protocol = null)
        {
            context.Response.Headers.CacheControl = "no-store";
            try
            {
                return Results.Ok(await sessions.NodeProviders.PortsAsync(
                    Uri.UnescapeDataString(nodeId), tool, port, protocol, context.RequestAborted
                ));
            }
            catch (InvalidDataException error)
            {
                return Results.BadRequest(new JsonObject { ["error"] = error.Message });
            }
            catch (NodeProviderException error)
            {
                return Results.Json(new JsonObject { ["error"] = error.Message }, statusCode: 502);
            }
        }
        app.MapGet("/api/nodes/{nodeId}/published-ports", (HttpContext context, string nodeId) =>
            PublishedPorts(context, nodeId, PublishedPortTools.List));
        app.MapDelete("/api/nodes/{nodeId}/published-ports/{protocol}/{port:int}",
            (HttpContext context, string nodeId, string protocol, int port) =>
                PublishedPorts(context, nodeId, PublishedPortTools.Unpublish, port, protocol));
        var configuredBaseUrl = SessionWait.Text(
            sessions.Models.ConfigurationOwner?.AppConfiguration["url"]
        );
        var bootstrap = sessions.Bootstrap = new NodeBootstrap(
            hub,
            address,
            hasConfiguredUrl: !string.IsNullOrEmpty(configuredBaseUrl),
            usePublicTemplateUrl: usePublicTemplateUrl
        );
        bootstrap.Register(app);
        app.Map("/node_ws", hub.HandleAsync);
        hub.RegisterShellRoutes(app);
        hub.RegisterFileStreamRoutes(app);
        app.MapGet(
            "/api/nodes/onboarding/pending",
            (HttpContext context) =>
            {
                context.Response.Headers.CacheControl = "no-store";
                var offsetText = context.Request.Query["offset"].FirstOrDefault() ?? "0";
                if (!int.TryParse(offsetText, out var offset) || offset < 0)
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "Invalid pending page." }
                    );
                var entries = hub.ListPending()
                    .OfType<JsonObject>()
                    .Where(record => record["approvedNodeId"] is null)
                    .ToArray();
                var items = entries
                    .Skip(offset)
                    .Take(50)
                    .Select(record => new JsonObject
                    {
                        ["id"] = record["id"]!.DeepClone(),
                        ["requestedName"] =
                            record["requestedName"]?.DeepClone() ?? JsonValue.Create(""),
                        ["nodeType"] = record["nodeType"]!.DeepClone(),
                        ["requestedAt"] = record["requestedAt"]!.DeepClone(),
                        ["connected"] = record["connected"]!.DeepClone(),
                    })
                    .ToArray();
                return Results.Ok(
                    new JsonObject
                    {
                        ["items"] = JsonData.WebNode(items),
                        ["total"] = entries.Length,
                        ["nextOffset"] =
                            offset + items.Length < entries.Length
                                ? (int?)(offset + items.Length)
                                : null,
                    }
                );
            }
        );
        // Without a configured or entered address, a command starts from the browser's, or from
        // this computer's network address where the browser's only works on this computer. A
        // configured address is used as it is.
        JsonObject Reachable(JsonObject body)
        {
            if (networkAccess?.ReachableAddress(SessionWait.Text(body["fallbackUrl"])) is { } reachable)
                body["fallbackUrl"] = reachable;
            return body;
        }
        JsonObject Listener(NetworkAccess access)
        {
            var result = access.ToJson();
            result["restart"] = sessions.Restart?.Invoke().ToJson();
            return result;
        }
        if (networkAccess is not null)
        {
            app.MapGet(
                "/api/nodes/onboarding/listener",
                (HttpContext context) =>
                {
                    context.Response.Headers.CacheControl = "no-store";
                    return Results.Ok(Listener(networkAccess));
                }
            );
            MapPost(
                app,
                "/api/nodes/onboarding/network-access",
                async (body, _) =>
                {
                    if (body["allow"] is not JsonValue value || !value.TryGetValue<bool>(out var allow))
                        throw new InvalidDataException("allow must be a boolean.");
                    var failure = await networkAccess.SetAsync(allow);
                    var result = Listener(networkAccess);
                    result["failure"] = failure?.ToJson();
                    return result;
                }
            );
        }
        MapPost(
            app,
            "/api/nodes/onboarding/browser",
            (body, _) =>
                Task.FromResult(
                    new JsonObject
                    {
                        ["baseUrl"] = NodeBootstrap.OnboardingBaseUrl(body, configuredBaseUrl),
                        ["pairingToken"] = hub.Registry.PairingToken,
                    }
                )
        );
        MapPost(
            app,
            "/api/nodes/onboarding/commands",
            (body, _) =>
            {
                var browserUrl = SessionWait.Text(body["fallbackUrl"]);
                var here = NodeBootstrap.OnboardingBaseUrl(body, configuredBaseUrl);
                var input = CommandInput(Reachable(body), configuredBaseUrl);
                var result = bootstrap.Commands(
                    input.Url,
                    input.Id,
                    input.Directory,
                    body.ContainsKey("authToken")
                        ? Field(body, "authToken", "", "auth token")
                        : null
                );
                result["hereUrl"] = here;
                result["elsewhereUrl"] = networkAccess?.ElsewhereAddress(here, browserUrl) ?? here;
                result["appDownloads"] = NodeBootstrap.AppDownloads();
                if (networkAccess is not null)
                    result["listener"] = Listener(networkAccess);
                return Task.FromResult(result);
            }
        );
        MapPost(
            app,
            "/api/nodes/onboarding/approve",
            async (body, _) =>
            {
                var result = await hub.ApproveAsync(
                    Required(body, "pendingId"),
                    Text(body, "nodeId")
                );
                result.Remove("authToken");
                return result;
            }
        );
        MapPost(
            app,
            "/api/nodes/onboarding/reject",
            (body, _) =>
            {
                hub.Reject(Required(body, "pendingId"), Text(body, "reason"));
                return Task.FromResult(new JsonObject { ["success"] = true });
            }
        );
        JsonObject Create(JsonObject body, bool shellOnly)
        {
            // Validate command inputs before reserving an identity, without reading pairing credentials.
            var input = CommandInput(body, configuredBaseUrl);
            var created = hub.Registry.Create(input.Id, Text(body, "parentNode"));
            var commands = bootstrap.Commands(
                input.Url,
                input.Id,
                input.Directory,
                created["authToken"]!.GetValue<string>()
            );
            if (shellOnly)
                return new JsonObject
                {
                    ["nodeId"] = created["nodeId"]!.DeepClone(),
                    ["command"] = commands["commands"]!["shell"]!.DeepClone(),
                };
            created["baseUrl"] = commands["baseUrl"]!.DeepClone();
            created["commands"] = commands["commands"]!.DeepClone();
            created["androidPairing"] = NodeBootstrap.AndroidPairing(
                commands["baseUrl"]!.GetValue<string>(),
                created["nodeId"]!.GetValue<string>(),
                created["authToken"]!.GetValue<string>()
            );
            return created;
        }
        MapPost(
            app,
            "/api/nodes/onboarding/create",
            (body, _) => Task.FromResult(Create(body, false))
        );
        MapPost(
            app,
            "/api/nodes/onboarding/create-shell",
            (body, _) => Task.FromResult(Create(body, true))
        );
        MapPost(
            app,
            "/api/nodes/{nodeId}/rename",
            (body, context) =>
            {
                hub.Rename(
                    context.Request.RouteValues["nodeId"]!.ToString()!,
                    Required(body, "nodeId")
                );
                return Task.FromResult(new JsonObject { ["success"] = true });
            }
        );
        MapPost(
            app,
            "/api/nodes/{nodeId}/parent",
            (body, context) =>
            {
                hub.Registry.SetParent(
                    context.Request.RouteValues["nodeId"]!.ToString()!,
                    Text(body, "parentNode")
                );
                return Task.FromResult(new JsonObject { ["success"] = true });
            }
        );
        JsonObject ApprovedRecord(string id) => hub.Registry.ListApproved().OfType<JsonObject>()
            .FirstOrDefault(record => SessionWait.Text(record["nodeId"]) == id)
            ?? throw new InvalidDataException("Approved Node not found.");
        foreach (var reissue in new[] { false, true })
            MapPost(app, "/api/nodes/{nodeId}/" + (reissue ? "reissue-token" : "restart-command"), (body, context) =>
            {
                var id = context.Request.RouteValues["nodeId"]!.ToString()!;
                var record = ApprovedRecord(id);
                if (SessionWait.Text(record["nodeType"]) is not ("cli-node" or "shell-node"))
                    throw new InvalidDataException("This Node has no command-line launcher.");
                var url = NodeBootstrap.OnboardingBaseUrl(Reachable(body), configuredBaseUrl);
                var launch = bootstrap.ExistingLaunch(record, body);
                // Validate all command inputs before replacing the credential.
                var result = bootstrap.ExistingCommand(url, id, launch);
                if (reissue)
                {
                    var credential = hub.Reissue(id);
                    var token = credential["authToken"]!.GetValue<string>();
                    result = bootstrap.ExistingCommand(url, id, launch, token);
                    result["authToken"] = token;
                    // A WebSocket Node can also take the replacement as a pairing link or QR code.
                    if (!result["requiresToken"]!.GetValue<bool>())
                        result["androidPairing"] = NodeBootstrap.AndroidPairing(
                            result["baseUrl"]!.GetValue<string>(),
                            id,
                            token
                        );
                }
                return Task.FromResult(result);
            });
        app.MapGet("/api/nodes/{nodeId}/removal", (string nodeId) =>
        {
            try
            {
                ApprovedRecord(nodeId);
                var members = hub.Registry.Forest().Subtree(nodeId);
                return Results.Ok(new JsonObject
                {
                    ["nodes"] = new JsonArray(members.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()),
                    ["canDelete"] = members.All(id => id != "master" && !id.Contains('/')),
                });
            }
            catch (InvalidDataException error)
            {
                return Results.BadRequest(new JsonObject { ["error"] = error.Message });
            }
        });
        app.MapDelete(
            "/api/nodes/{nodeId}",
            async (string nodeId, HttpContext context) =>
            {
                try
                {
                    var raw = context.Request.Query["cascade"].FirstOrDefault();
                    var cascade = false;
                    if (raw is not null && !bool.TryParse(raw, out cascade))
                        throw new InvalidDataException("cascade must be a boolean.");
                    using var mutation = await hub.Registry.BeginMutationAsync(context.RequestAborted);
                    var members = hub.Registry.NativeRemovalNodes(nodeId, cascade, mutation);
                    hub.RemoveNodes(members, mutation);
                    return Results.Ok(new JsonObject { ["success"] = true });
                }
                catch (InvalidDataException error)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
                catch (IOException)
                {
                    return Results.Json(new JsonObject { ["error"] = "The request could not be completed. Refresh Nodes before trying again." }, statusCode: 500);
                }
            }
        );
        app.MapGet(
            "/api/nodes/{nodeId}",
            async (string nodeId, HttpContext context) =>
            {
                nodeId = Uri.UnescapeDataString(nodeId);
                var node = (await sessions.NodeSummariesAsync(token: context.RequestAborted))
                    .OfType<JsonObject>()
                    .FirstOrDefault(value => value["id"]!.GetValue<string>() == nodeId);
                return node is null
                    ? Results.NotFound(new JsonObject { ["error"] = "Node not found." })
                    : Results.Ok(JsonData.WebNode(node));
            }
        );
    }

    private static void MapPost(
        WebApplication app,
        string path,
        Func<JsonObject, HttpContext, Task<JsonObject>> action
    )
    {
        app.MapPost(
            path,
            async (HttpContext context) =>
            {
                context.Response.Headers.CacheControl = "no-store";
                try
                {
                    var body =
                        await JsonNode.ParseAsync(
                            context.Request.Body,
                            cancellationToken: context.RequestAborted
                        ) as JsonObject
                        ?? throw new InvalidDataException("Request body must be an object.");
                    return Results.Ok(JsonData.WebNode(await action(body, context)));
                }
                catch (NotSupportedException error)
                {
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message },
                        statusCode: 501
                    );
                }
                catch (InvalidDataException error)
                    when ((
                            path
                            is "/api/nodes/onboarding/create"
                                or "/api/nodes/onboarding/create-shell"
                                or "/api/nodes/onboarding/approve"
                        )
                        && error.Message
                            is "Node id already exists."
                                or "Pending pairing not found."
                                or "Pairing is no longer awaiting approval."
                    )
                {
                    return Results.Conflict(new JsonObject { ["error"] = error.Message });
                }
                catch (IOException)
                {
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] =
                                "The request could not be completed. Refresh Nodes before trying again.",
                        },
                        statusCode: 500
                    );
                }
                catch (Exception error)
                    when (error
                            is InvalidDataException
                                or JsonException
                                or InvalidOperationException
                    )
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
    }

    private static (string Url, string Id, string? Directory) CommandInput(
        JsonObject body,
        string? configured
    )
    {
        var url = NodeBootstrap.OnboardingBaseUrl(body, configured);
        var id = Field(body, "nodeId", "my-node", "Node name", 48);
        ApprovedNodeRegistry.ValidateId(id);
        // Without installDir each platform's command uses its own default directory.
        return (url, id, body.ContainsKey("installDir") ? Field(body, "installDir", "", "installation directory") : null);
    }

    private static string Field(
        JsonObject body,
        string key,
        string fallback,
        string name,
        int max = 4096
    )
    {
        if (!body.ContainsKey(key))
            return fallback;
        var value = Text(body, key);
        if (
            string.IsNullOrWhiteSpace(value)
            || value.Length > max
            || value.Any(c => c is '\0' or '\r' or '\n')
        )
            throw new InvalidDataException("Enter a valid " + name + ".");
        return value.Trim();
    }

    private static string Required(JsonObject body, string key) =>
        Text(body, key) is { Length: > 0 } text
            ? text
            : throw new InvalidDataException(key + " is required.");

    private static string? Text(JsonObject body, string key) =>
        body[key] is null
            ? null
            : SessionWait.Text(body[key])
                ?? throw new InvalidDataException(key + " must be a string.");
}
