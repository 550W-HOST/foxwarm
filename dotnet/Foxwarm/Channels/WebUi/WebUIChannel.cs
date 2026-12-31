using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel(
    SessionManager sessions,
    SessionRuntime runtime,
    MessageRouter router,
    // Null without Main-local terminals (RuntimeCapabilities.MainTerminals).
    Foxwarm.Terminal.TerminalRegistry? terminals,
    WebUiDownloadSignatures downloads
)
{
    private readonly WebUiLogs? logs = sessions.Capabilities.LogsView
        ? (sessions.Storage as ITenantLogStorage)?.LogView
            ?? (sessions.Capabilities.Limits is null
                ? new WebUiLogFile(MainLog.Destination(sessions.Models.ConfigurationOwner, sessions.DataRoot)) : null)
        : null;
    private WebUiRealtime realtime = null!;
    // Node terminals come with the Code workbench; master PTYs only with a local registry.
    private readonly Foxwarm.Terminal.TerminalRouter? terminalRouter = sessions
        .Capabilities
        .CodeWorkbench
        ? new(terminals, sessions.NodeProviders, sessions.Storage.Documents)
        : null;

    private static IResult FrozenConflict(AgentFrozenException error, IReadOnlyList<JsonObject>? saved = null)
    {
        var body = new JsonObject { ["error"] = error.Message, ["code"] = "agent_frozen" };
        if (saved is { Count: > 0 })
            body["savedFiles"] = JsonData.WebNode(saved);
        return Results.Conflict(body);
    }

    public void Register(WebApplication app)
    {
        realtime = new WebUiRealtime(runtime, logs);
        if (logs is not null)
        {
            app.Lifetime.ApplicationStopped.Register(logs.Dispose);
            RegisterLogRoutes(logs, app);
        }
        sessions.ChannelRegistry.Register(
            "webui",
            (conversation, message, token) =>
            {
                token.ThrowIfCancellationRequested();
                sessions.PresentChannelText(conversation, message);
                return Task.CompletedTask;
            }
        );
        app.Lifetime.ApplicationStopped.Register(() =>
            sessions.ChannelRegistry.Unregister("webui")
        );
        var models = sessions.Models;
        if (terminalRouter is { } terminalsRouter)
            app.Lifetime.ApplicationStopped.Register(() =>
                terminalsRouter.DisposeAsync().AsTask().GetAwaiter().GetResult()
            );
        app.Use(
            async (context, next) =>
            {
                try
                {
                    await next();
                }
                catch (OperationCanceledException)
                    when (context.RequestAborted.IsCancellationRequested) { }
                catch (AgentFrozenException error) when (!context.Response.HasStarted)
                {
                    await FrozenConflict(error).ExecuteAsync(context);
                }
                catch (WebUiAccessException) when (!context.Response.HasStarted)
                {
                    await Results
                        .Json(
                            new JsonObject
                            {
                                ["error"] = "Session access denied.",
                                ["code"] = "WEBUI_SESSION_NOT_ALLOWED",
                            },
                            statusCode: 403
                        )
                        .ExecuteAsync(context);
                }
                catch (SessionAuthorityUnavailableException error)
                    when (!context.Response.HasStarted)
                {
                    await Results
                        .Json(
                            new JsonObject
                            {
                                ["error"] = MainLog.SafeFailure(error),
                                ["code"] = "SESSION_STATE_UNAVAILABLE",
                            },
                            statusCode: 500
                        )
                        .ExecuteAsync(context);
                }
                catch (HostShuttingDownException) when (!context.Response.HasStarted)
                {
                    // Main is stopping; the same request succeeds against the restarted Main.
                    context.Response.Headers.RetryAfter = "5";
                    await Results
                        .Json(
                            new JsonObject
                            {
                                ["error"] = "Main server is shutting down.",
                                ["code"] = "MAIN_SERVER_STOPPING",
                                ["retryable"] = true,
                            },
                            statusCode: 503
                        )
                        .ExecuteAsync(context);
                }
                catch (BadHttpRequestException error) when (!context.Response.HasStarted)
                {
                    await Results
                        .Problem(
                            "Request body is invalid or too large.",
                            statusCode: error.StatusCode is >= 400 and <= 599
                                ? error.StatusCode
                                : 400
                        )
                        .ExecuteAsync(context);
                }
                catch (Exception error)
                    when (!context.Response.HasStarted
                        && error
                            is IOException
                                or InvalidDataException
                                or InvalidOperationException
                                or NotSupportedException
                    )
                {
                    await Results.Problem(error.Message, statusCode: 500).ExecuteAsync(context);
                }
            }
        );
        app.MapGet(
            "/api/models",
            (HttpRequest request) =>
                Results.Ok(JsonData.WebNode(WebUiContract.Models(models, request.Query["current"])))
        );
        RegisterTransferRoutes(app);
        RegisterSetupRoutes(app);
        RegisterSessionNodeRoutes(app);
        RegisterSessionExecRoutes(app);
        app.MapPost(
            "/api/sessions/{id}/cwd",
            async (string id, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (!sessions.Accepting)
                    return Results.StatusCode(503);
                JsonObject body;
                try
                {
                    body =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new JsonException("Cwd settings must be an object.");
                }
                catch (JsonException error)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
                using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
                if (use is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                hosted = use.Owner;
                return Results.Ok(
                    JsonData.WebNode(await hosted.UpdateCwdAsync(SessionWait.Text(body["cwd"])))
                );
            }
        );
        app.MapPost(
            "/api/sessions/{id}/model",
            async (string id, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (!sessions.Accepting)
                    return Results.StatusCode(503);
                try
                {
                    var body =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Model settings must be an object.");
                    using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
                    if (use is null)
                        return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                    hosted = use.Owner;
                    return await ChangeModelAsync(request, hosted, body, child: false);
                }
                catch (Exception error)
                    when (error
                            is JsonException
                                or InvalidDataException
                                or InvalidOperationException
                    )
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        app.MapPost(
            "/api/sessions/{id}/runtime",
            async (string id, HttpRequest request) =>
            {
                if (WebUiAccess.Request(request) is not null)
                    return Results.StatusCode(403);
                if (!sessions.Accepting)
                    return Results.StatusCode(503);
                try
                {
                    var body = await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Runtime settings must be an object.");
                    using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
                    if (use is null)
                        return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                    return Results.Ok(await sessions.SwitchRuntimeAsync(use.Owner,
                        body["runtime"]?.GetValue<string>(), body["preview"]?.GetValue<bool>() ?? false,
                        body["from"]?.GetValue<string>(), body["historyVersion"]?.GetValue<long>(),
                        body["nextMessageSeq"]?.GetValue<long>()));
                }
                catch (Exception error) when (error is JsonException or InvalidDataException or InvalidOperationException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        app.MapPost(
            "/api/sessions/{id}/acp-model",
            async (string id, HttpRequest request) =>
            {
                if (!sessions.Accepting)
                    return Results.StatusCode(503);
                try
                {
                    var body =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("ACP model settings must be an object.");
                    using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
                    if (use is null)
                        return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                    await use.Owner.Entry.SaveLane.CommitSettingsAsync(
                        new JsonObject { ["acpSelection"] = body },
                        models
                    );
                    var dto = use.Owner.BuildDto();
                    return Results.Ok(new JsonObject { ["session"] = WebUiAccess.Request(request)?.Session(dto) ?? dto });
                }
                catch (Exception error)
                    when (error is JsonException or InvalidDataException or InvalidOperationException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        app.MapPost(
            "/api/sessions/{id}/child-model",
            async (string id, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (!sessions.Accepting)
                    return Results.StatusCode(503);
                try
                {
                    var body =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Child settings must be an object.");
                    using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
                    if (use is null)
                        return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                    hosted = use.Owner;
                    return await ChangeModelAsync(request, hosted, body, child: true);
                }
                catch (Exception error)
                    when (error
                            is JsonException
                                or InvalidDataException
                                or InvalidOperationException
                    )
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        app.MapGet(
            "/api/commands",
            () =>
                Results.Ok(
                    new JsonObject
                    {
                        ["commands"] = JsonData.WebNode(
                            Foxwarm.Channels.UserCommands.WebUiCommands()
                        ),
                    }
                )
        );
        new Foxwarm.Asr.AsrProxy(
            models.ConfigurationOwner,
            app.Lifetime.ApplicationStopping,
            sessions.Capabilities.Egress,
            sessions.UploadStaging
        ).Register(app);
        RegisterTerminalRoutes(app);
        RegisterAgentRoutes(app);
        RegisterListRoutes(app);
        RegisterSequenceRoutes(app);
        RegisterPresentationRoutes(app);
        RegisterRelationRoutes(app);
        RegisterDeleteRoute(app);
        RegisterHistoryRoutes(app);
        RegisterTaskRoutes(app);
        RegisterTimerRoutes(app);
        RegisterProposalRoutes(app);
        RegisterLiveRoutes(app);
        RegisterUsageRoutes(app);
        RegisterRedactionRoutes(app);
        RegisterActivityRoutes(app);
        RegisterUploadAndImageRoutes(app);
        RegisterFileRoutes(app);
        RegisterArtifactRoutes(app);
        RegisterQuestionRoutes(app);
        RegisterSimpleModeRoutes(app);
        RegisterApprovalRoutes(app);
        RegisterWebSendRoutes(app);
        // Where file paths start for a Session that has set no cwd. Members use `node-access`.
        app.MapGet("/api/sessions/{id}/default-cwd", async (string id, HttpRequest request) =>
        {
            if (await FindRouteAsync(request, id) is not { } owner)
                return Results.NotFound();
            var token = request.HttpContext.RequestAborted;
            var node = sessions.CurrentNode(owner);
            if (node == "master" && !sessions.Capabilities.MasterNode)
                return Results.Ok(new JsonObject { ["nodeId"] = node, ["cwd"] = null });
            if (node != "master")
                await sessions.NodeProviders.RefreshAsync(node, token);
            return Results.Ok(new JsonObject
            {
                ["nodeId"] = node,
                ["cwd"] = await sessions.DefaultCwdAsync(owner, node, authorize: false, token),
            });
        });
        app.MapPost(
            "/api/sessions/{id}/message",
            async (string id, HttpRequest request) =>
            {
                var receivedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                var canonical = await CatalogRouteAsync(request);
                if (!sessions.Accepting)
                    return Results.StatusCode(503);
                JsonObject? input;
                try
                {
                    input = await JsonNode.ParseAsync(request.Body) as JsonObject;
                }
                catch (JsonException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = "Invalid JSON" });
                }
                if (
                    input is null
                    || input.Any(pair =>
                        pair.Key
                            is not (
                                "text"
                                or "parts"
                                or "uploadedFiles"
                                or "filePaths"
                                or "clientMessageId"
                                or "sendScope"
                                or "attempt"
                                or "controlRequestId"
                                or "delivery"
                                or "notifySessions"
                            )
                    )
                )
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "Invalid message fields." }
                    );
                if (
                    new[] { "parts", "uploadedFiles", "filePaths" }.Any(key =>
                        input.ContainsKey(key) && input[key] is not JsonArray
                    )
                )
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "Message parts and uploaded files must be arrays.",
                        }
                    );
                var text =
                    SessionWait.Text(input["text"])
                    ?? string.Join(
                        "\n",
                        (input["parts"] as JsonArray ?? [])
                            .OfType<JsonObject>()
                            .Select(part => SessionWait.Text(part["text"]) ?? "")
                    );
                var hasUploads =
                    (input["uploadedFiles"] as JsonArray ?? input["filePaths"] as JsonArray)?.Count
                    > 0;
                if (string.IsNullOrWhiteSpace(text) && !hasUploads)
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "Missing message content." }
                    );
                var clientId =
                    input["clientMessageId"] is JsonValue idValue
                    && idValue.TryGetValue<string>(out var idText)
                    && idText.Length is > 0 and <= 160
                        ? idText
                        : null;
                if (input.ContainsKey("clientMessageId") && clientId is null)
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "Invalid clientMessageId" }
                    );
                var delivery = QueueDelivery.Now;
                if (input.ContainsKey("delivery"))
                {
                    var requested = SessionWait.Text(input["delivery"]);
                    delivery = requested switch
                    {
                        "now" => QueueDelivery.Now,
                        _ => SessionQueueJson.ParseDelivery(requested),
                    };
                    if (requested != "now" && delivery == QueueDelivery.Now)
                        return Results.BadRequest(
                            new JsonObject { ["error"] = "Invalid delivery" }
                        );
                    if (
                        delivery != QueueDelivery.Now
                        && MessageRouter.IsKnownCommand(text, allowMention: true)
                    )
                        return Results.BadRequest(
                            new JsonObject
                            {
                                ["error"] = "Session commands are sent without a delivery mode.",
                            }
                        );
                }
                var controlId = SessionWait.Text(input["controlRequestId"]);
                if (
                    input.ContainsKey("controlRequestId")
                    && (controlId is null || controlId.Length is < 1 or > 128)
                )
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "Invalid controlRequestId" }
                    );
                var scoped = WebUiAccess.Request(request);
                if (scoped is not null && delivery != QueueDelivery.Now && !scoped.CanWork(canonical!))
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = "WebUI identity tokens send ordinary messages only.",
                            ["code"] = "WEBUI_DELIVERY_DISABLED",
                        },
                        statusCode: 403
                    );
                if (scoped is not null)
                {
                    if (
                        input["parts"] is JsonArray scopedParts
                        && scopedParts.Any(part =>
                            part is not JsonObject obj
                            || obj.Count != 1
                            || SessionWait.Text(obj["text"]) is null
                        )
                    )
                        return Results.BadRequest(
                            new JsonObject
                            {
                                ["error"] = "WebUI identity messages may only include text parts.",
                            }
                        );
                    var partsText = string.Join(
                        "\n",
                        (input["parts"] as JsonArray ?? [])
                            .OfType<JsonObject>()
                            .Select(part => SessionWait.Text(part["text"]) ?? "")
                    );
                    if (
                        MessageRouter.IsKnownCommand(text, allowMention: true)
                        || MessageRouter.IsKnownCommand(partsText, allowMention: true)
                    )
                        return Results.Json(
                            new JsonObject
                            {
                                ["error"] = "WebUI identity tokens cannot use slash commands.",
                                ["code"] = "WEBUI_COMMANDS_DISABLED",
                            },
                            statusCode: 403
                        );
                }
                WebSend? send = null;
                if (input.ContainsKey("sendScope") || input.ContainsKey("attempt"))
                {
                    send = ReadWebSend(request, input, initialPost: true);
                    if (send is null || controlId is not null || MessageRouter.IsKnownCommand(text, allowMention: true))
                        return Results.BadRequest(new JsonObject { ["error"] = "Invalid ordinary message attempt." });
                }
                string[] notify = [];
                if (input.ContainsKey("notifySessions"))
                {
                    if (input["notifySessions"] is not JsonArray targets || targets.Any(value => SessionWait.Text(value) is null))
                        return Results.BadRequest(new JsonObject { ["error"] = "notifySessions must be an array of Session IDs." });
                    notify = SessionWait.Strings(targets).Distinct(StringComparer.Ordinal).ToArray();
                    if (notify.Length > 0 && MessageRouter.IsKnownCommand(text, allowMention: true))
                        return Results.BadRequest(new JsonObject { ["error"] = "Session commands can't be sent to other Sessions." });
                }
                IReadOnlyList<JsonObject> savedFiles = [];
                try
                {
                    SessionOwner? ingressOwner = null;
                    var presentation = MessageRouter.IsPresentationCommand(text);
                    using var ingressUse = presentation ? null : await UseRouteOwnerAsync(request, id);
                    if (presentation)
                    {
                        if (canonical is null)
                            return Results.NotFound(
                                new JsonObject { ["error"] = "Session not found" }
                            );
                    }
                    else
                    {
                        var owner = ingressUse?.Owner;
                        if (owner is null)
                            return Results.NotFound(
                                new JsonObject { ["error"] = "Session not found" }
                            );
                        canonical = owner.Id;
                        ingressOwner = owner;
                        // Reject stale scopes before attaching the channel or preparing files.
                        // A previous admission may already have consumed the upload.
                        if (send is not null)
                        {
                            scoped?.Require(owner.Id);
                            if (send.Scope.Length == 0)
                            {
                                var instance = await owner.Entry.SaveLane.WebSendInstanceAsync(() => scoped?.Require(owner.Id));
                                send = send with { Scope = $"{instance}:{send.Sender}" };
                            }
                            var prior = owner.Entry.WithState(state => send.Read(state.Meta));
                            if (prior >= send.Attempt)
                                throw new WebSendConflict("attempt_closed");
                            if (prior == 0)
                                return Results.Json(new JsonObject { ["accepted"] = true, ["sendScope"] = send.Scope }, statusCode: 202);
                        }
                    }
                    if (ingressOwner is not null)
                        notify = NotifyTargets(scoped, ingressOwner.Id, notify);
                    if (hasUploads && MessageRouter.IsKnownCommand(text, allowMention: true))
                        return Results.BadRequest(
                            new JsonObject
                            {
                                ["error"] =
                                    "Send attachments as a message without a Session command.",
                            }
                        );
                    if (scoped is not null && hasUploads)
                        foreach (
                            var entry in input["uploadedFiles"] as JsonArray
                                ?? input["filePaths"] as JsonArray
                                ?? []
                        )
                        {
                            var path =
                                SessionWait.Text(entry)
                                ?? SessionWait.Text((entry as JsonObject)?["path"]);
                            if (path is null)
                                throw new WebUiAccessException();
                            scoped.RequireUpload(ingressOwner!.Id, path);
                        }
                    using var ingress = hasUploads
                        ? sessions.BeginFileIngress(ingressOwner!)
                        : null;
                    var prepared = await new WebUiUploadedFiles(sessions).PrepareAsync(
                        input,
                        ingressOwner,
                        request.HttpContext.RequestAborted,
                        scoped
                    );
                    savedFiles = prepared.SavedFiles;
                    scoped?.Require(canonical);
                    sessions.AttachWebUi(canonical!, ingressOwner);
                    if (ingressOwner is not null)
                        canonical = ingressOwner.Id;
                    // Ordinary commands have no materialized input tied to the source. Target
                    // resolution can need the source's memory; the router pins its actual operand.
                    if (!hasUploads && scoped is null && MessageRouter.IsKnownCommand(text))
                        ingressUse?.Dispose();
                    var result = await router.HandleMessageAsync(
                        new ChannelContext(canonical, "webui"),
                        new ChannelMessage(
                            text,
                            clientId,
                            prepared.Parts,
                            controlId,
                            WebUiAccess.Sender(request),
                            receivedAt,
                            WebUiAccess.Author(request)
                        ),
                        hasUploads || scoped is not null || send is not null || notify.Length > 0 ? ingressOwner : null,
                        scoped is null && notify.Length == 0 ? null : () =>
                        {
                            scoped?.Require(ingressOwner!.Id);
                            NotifyTargets(scoped, ingressOwner!.Id, notify);
                        },
                        delivery,
                        send,
                        notify.Length == 0 ? null : NotifiedSessions.Choice(notify, savedFiles
                            .Where(file => SessionWait.Text(file["node"]) == AgentStorePaths.Endpoint)
                            .Select(file => SessionWait.Text(file["path"])![(Foxwarm.Tools.AgentFolderPaths.Variable.Length + 1)..]))
                    );
                    return Results.Json(JsonData.WebNode(result.Value), statusCode: result.Status);
                }
                catch (WebSendConflict conflict)
                {
                    return SendConflict(conflict);
                }
                catch (NotifyUnavailableException error)
                {
                    return Results.Conflict(new JsonObject
                    {
                        ["code"] = "notify_unavailable",
                        ["error"] = error.Message,
                        ["sessionId"] = error.Session,
                        ["reason"] = error.Reason,
                        ["savedFiles"] = JsonData.WebNode(savedFiles),
                    });
                }
                catch (Exception error) when (send is not null && (error is UploadAccessException
                    or UploadPreparationException { InnerException: UploadAccessException or StagedUploadUnavailableException }))
                {
                    // Missing and other senders' files must be indistinguishable.
                    return Results.BadRequest(new JsonObject
                    {
                        ["code"] = "upload_unavailable",
                        ["error"] = "Upload the attachment again.",
                        ["savedFiles"] = JsonData.WebNode((error as UploadPreparationException)?.SavedFiles ?? savedFiles),
                    });
                }
                catch (WebUiAccessException)
                {
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = "Session access denied.",
                            ["savedFiles"] = JsonData.WebNode(savedFiles),
                            ["code"] = "WEBUI_SESSION_NOT_ALLOWED",
                        },
                        statusCode: 403
                    );
                }
                catch (AgentFrozenException error)
                {
                    return FrozenConflict(error, savedFiles);
                }
                catch (UploadPreparationException error)
                {
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = error.Message,
                            ["savedFiles"] = JsonData.WebNode(error.SavedFiles),
                        },
                        statusCode: error.InnerException is WebUiAccessException ? 403
                            : error.InvalidInput ? 400
                            : 500
                    );
                }
                catch (Foxwarm.Images.ImageInputException error)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
                catch (Exception error)
                {
                    if (!hasUploads)
                        return Results.Problem(error.Message, statusCode: 500);
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = error.Message,
                            ["savedFiles"] = JsonData.WebNode(savedFiles),
                            ["note"] =
                                savedFiles.Count > 0
                                    ? "Saved attachment files were not removed; message admission did not complete."
                                    : null,
                        },
                        statusCode: 500
                    );
                }
            }
        );
        app.MapMethods(
            "/api/webui/stream",
            [HttpMethods.Get, HttpMethods.Connect],
            async (HttpContext context) =>
            {
                if (!context.WebSockets.IsWebSocketRequest)
                {
                    context.Response.StatusCode = 400;
                    return;
                }
                using var socket = await context.WebSockets.AcceptWebSocketAsync();
                using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(
                    context.RequestAborted,
                    app.Lifetime.ApplicationStopping
                );
                await realtime.RunAsync(socket, lifetime.Token, WebUiAccess.Request(context), context.Features.Get<BrowserPrincipal>());
            }
        );
        app.MapPost(
            "/api/sessions/{id}/stop",
            async (string id, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (hosted.Compactor.Standalone)
                    return Results.Ok(
                        new JsonObject { ["stoppedCurrent"] = false, ["abortedInFlight"] = false }
                    );
                if (!hosted.Metadata().Busy && !hosted.Processing)
                    return Results.Ok(
                        new JsonObject { ["stoppedCurrent"] = false, ["abortedInFlight"] = false }
                    );
                try
                {
                    var result = await runtime.StopAsync(hosted.Id);
                    return Results.Ok(
                        new JsonObject
                        {
                            ["stoppedCurrent"] = result.StoppedCurrent,
                            ["abortedInFlight"] = result.AbortedInFlight,
                        }
                    );
                }
                catch (Exception error)
                {
                    return Results.Problem(error.Message, statusCode: 500);
                }
            }
        );
        app.MapPost(
            "/api/sessions/{id}/continue",
            async (string id, HttpRequest request) =>
            {
                using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
                if (use is null) return Results.NotFound();
                try
                {
                    return await MessageRouter.TryContinueAsync(use.Owner) is { } refusal
                        ? Results.Conflict(new JsonObject { ["error"] = refusal.Message })
                        : Results.NoContent();
                }
                catch (AgentFrozenException error)
                {
                    return FrozenConflict(error);
                }
                catch (InvalidOperationException error)
                {
                    return Results.Conflict(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        // Retry now ({waitId}): the exact owner ends the retry backoff its projection named.
        // A wait that already ended, or an unknown ID, is a no-op.
        app.MapPost(
            "/api/sessions/{id}/retry-now",
            async (string id, HttpRequest request) =>
            {
                JsonObject? input;
                try
                {
                    input = await JsonNode.ParseAsync(request.Body) as JsonObject;
                }
                catch (JsonException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = "Invalid JSON" });
                }
                var waitId = input is { Count: 1 } ? SessionWait.Text(input["waitId"]) : null;
                if (waitId is null || waitId.Length > 64)
                    return Results.BadRequest(new JsonObject { ["error"] = "Invalid waitId" });
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                return Results.Ok(new JsonObject { ["retried"] = hosted.RetryNow(waitId) });
            }
        );
        // A user's own queued WebUI message: change its delivery (POST {delivery}) or remove it.
        async Task<IResult> ChangeQueued(
            string id,
            string clientMessageId,
            HttpRequest request,
            bool remove
        )
        {
            QueueDelivery? delivery = null;
            if (!remove)
            {
                JsonObject? input;
                try
                {
                    input = await JsonNode.ParseAsync(request.Body) as JsonObject;
                }
                catch (JsonException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = "Invalid JSON" });
                }
                var requested = input is { Count: 1 } ? SessionWait.Text(input["delivery"]) : null;
                delivery = requested switch
                {
                    "now" => QueueDelivery.Now,
                    "no-wake" => QueueDelivery.NoWake,
                    "when-idle" => QueueDelivery.WhenIdle,
                    _ => null,
                };
                if (delivery is null)
                    return Results.BadRequest(new JsonObject { ["error"] = "Invalid delivery" });
            }
            var hosted = await FindRouteAsync(request, id);
            if (hosted is null)
                return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
            var scoped = WebUiAccess.Request(request);
            var result = await runtime.ChangeQueuedInputAsync(hosted.Id, clientMessageId, delivery,
                scoped is null ? null : scoped.Owns);
            if (result == QueuedInputChange.Dispatched)
                return Results.Json(
                    new JsonObject
                    {
                        ["error"] =
                            "This message was already sent to the model and can't be changed or removed.",
                        ["code"] = "QUEUED_MESSAGE_DISPATCHED",
                    },
                    statusCode: 409
                );
            return result == QueuedInputChange.Missing
                ? Results.Json(
                    new JsonObject
                    {
                        ["error"] = "The message is no longer queued.",
                        ["code"] = "QUEUED_MESSAGE_GONE",
                    },
                    statusCode: 409
                )
                : Results.Ok(new JsonObject { ["changed"] = result == QueuedInputChange.Changed });
        }
        app.MapPost(
            "/api/sessions/{id}/queue/{clientMessageId}",
            (string id, string clientMessageId, HttpRequest request) =>
                ChangeQueued(id, clientMessageId, request, remove: false)
        );
        app.MapDelete(
            "/api/sessions/{id}/queue/{clientMessageId}",
            (string id, string clientMessageId, HttpRequest request) =>
                ChangeQueued(id, clientMessageId, request, remove: true)
        );
        app.MapGet(
            "/api/sessions/{id}/stream",
            async (string id, HttpContext context) =>
            {
                var admission = runtime.Manager.Admission;
                using var connection = admission?.WebSockets.TryOpen();
                if (admission is not null && connection is null)
                {
                    await Limits.RequestLimits.RefuseConnectionAsync(context);
                    return;
                }
                using var use = await UseRouteOwnerAsync(context.Request, id);
                var hosted = use?.Owner;
                if (hosted is null)
                {
                    context.Response.StatusCode = 404;
                    return;
                }
                var scoped = WebUiAccess.Request(context);
                var canonicalId = hosted.Id;
                context.Response.Headers.ContentType = "text/event-stream";
                context.Response.Headers.CacheControl = "no-cache";
                context.Response.Headers["X-Accel-Buffering"] = "no";
                using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(
                    context.RequestAborted,
                    app.Lifetime.ApplicationStopping
                );
                var (subscriptionId, reader) = hosted.Subscribe(dropped: () => { _ = lifetime.CancelAsync(); });
                use!.Dispose(); // The installed subscriber now blocks retirement.
                try
                {
                    await SendSse(context, new JsonObject { ["type"] = "connected" }, lifetime.Token);
                    await SendSse(
                        context,
                        new JsonObject
                        {
                            ["type"] = "session-state",
                            ["session"] = JsonData.WebNode(
                                scoped is null
                                    ? hosted.BuildDto()
                                    : scoped.Session(hosted.BuildDto())
                            ),
                        }, lifetime.Token
                    );
                    await SendSse(context, WebUiContract.ToolCalls(hosted), lifetime.Token);
                    var available = reader.WaitToReadAsync(lifetime.Token).AsTask();
                    var keepAlive = Task.Delay(TimeSpan.FromSeconds(30), lifetime.Token);
                    var deleted = false;
                    while (!deleted)
                    {
                        await Task.WhenAny(available, keepAlive);
                        scoped?.Require(canonicalId);
                        if (keepAlive.IsCompleted)
                        {
                            await keepAlive;
                            await context.Response.WriteAsync(": keep-alive\n\n", lifetime.Token);
                            await context.Response.Body.FlushAsync(lifetime.Token);
                            keepAlive = Task.Delay(TimeSpan.FromSeconds(30), lifetime.Token);
                        }
                        if (!available.IsCompleted)
                            continue;
                        if (!await available)
                            break;
                        while (reader.TryRead(out var item))
                        {
                            if (item.Kind == SessionEventKind.RequestProgress)
                                continue;
                            var payloads =
                                item.Kind == SessionEventKind.QueueHistoryAppended
                                && item.Data is JsonArray messages
                                    ? messages.Select(message =>
                                        WebUiContract.Event(
                                            new(
                                                item.SessionId,
                                                SessionEventKind.MessageCommitted,
                                                message
                                            ),
                                            runtime
                                        )
                                    )
                                    : [WebUiContract.Event(item, runtime)];
                            foreach (var payload in payloads)
                            {
                                if (scoped is not null && payload["session"] is JsonObject session)
                                    payload["session"] = scoped.Session(session);
                                await SendSse(
                                    context,
                                    scoped is null ? payload : scoped.ForViewer(payload), lifetime.Token
                                );
                            }
                            if (item.Kind == SessionEventKind.Deleted)
                            {
                                deleted = true;
                                break;
                            }
                        }
                        available = reader.WaitToReadAsync(lifetime.Token).AsTask();
                    }
                }
                catch (WebUiAccessException)
                {
                    context.Abort();
                }
                catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
                catch (IOException) when (context.RequestAborted.IsCancellationRequested) { }
                finally
                {
                    lifetime.Cancel();
                    hosted.Unsubscribe(subscriptionId);
                }
            }
        );
    }

    internal static string? RouteIdentity(HttpRequest request, bool sessionOnly = false)
    {
        var raw = request
            .HttpContext.Features.Get<IHttpRequestFeature>()
            ?.RawTarget?.Split('?', 2)[0];
        if (raw is null)
            return null;
        // RawTarget retains encoded Session IDs even after the declared mount is removed.
        foreach (
            var segment in (request.PathBase.Value ?? "").Split(
                '/',
                StringSplitOptions.RemoveEmptyEntries
            )
        )
        {
            var next = raw.IndexOf('/', 1);
            raw = next < 0 ? "/" : raw[next..];
        }
        var parts = raw.Split('/');
        if (
            parts.Length < (sessionOnly ? 4 : 5)
            || parts[1] != "api"
            || parts[2] != "sessions"
            || parts[3].Length == 0
        )
            return null;
        try
        {
            return Uri.UnescapeDataString(parts[3]);
        }
        catch (UriFormatException)
        {
            return null;
        }
    }

    private async Task<SessionOwner?> FindRouteAsync(HttpRequest request, string routeId)
    {
        if (RouteIdentity(request) is not { } id)
            return null;
        var scoped = WebUiAccess.Request(request);
        var canonical = scoped is null ? null : await runtime.Catalog.QueryAsync(() => scoped.Bind(id));
        var owner = await runtime.GetOwnerAsync(id, request.HttpContext.RequestAborted);
        if (scoped is not null)
            await runtime.Catalog.QueryAsync(() => { scoped.Require(id); return true; });
        if (scoped is not null && WebUiAccess.WorkRoute(request.HttpContext)) scoped.RequireWork(id);
        if (scoped is not null && owner?.Id != canonical)
            throw new WebUiAccessException();
        return owner;
    }

    private sealed record RouteOwnerUse(SessionOwner Owner, IDisposable Lease) : IDisposable
    {
        public void Dispose() => Lease.Dispose();
    }

    // Resolve after reading the body. Retry only the unused lookup if retirement won.
    // Ordinary mutations also register with deletion/shutdown; SSE and command dispatch
    // only need residency here and manage their own subscription or operation lifetimes.
    private async Task<RouteOwnerUse?> UseRouteOwnerAsync(HttpRequest request, string id, bool admitMutation = false)
    {
        while (await FindRouteAsync(request, id) is { } owner)
        {
            request.HttpContext.RequestAborted.ThrowIfCancellationRequested();
            IDisposable? lease = admitMutation ? sessions.AdmitCurrentOwner(owner) : sessions.TryUseOwner(owner);
            if (lease is not null)
                return new(owner, lease);
        }
        return null;
    }

    private async Task<string?> CatalogRouteAsync(HttpRequest request) =>
        RouteIdentity(request) is { } id
            ? await runtime.Catalog.QueryAsync(() => SessionCatalog.Text(runtime.Catalog.Resolve(id)["sessionId"]))
            : null;

    private static async Task SendSse(HttpContext context, JsonObject payload, CancellationToken token)
    {
        WebUiAccess.Request(context)?.Require();
        await context.Response.WriteAsync(
            "data: " + Foxwarm.Images.ImageTransport.Project(payload)!.ToJsonText() + "\n\n",
            token
        );
        await context.Response.Body.FlushAsync(token);
    }

    static bool ReadInt(IQueryCollection query, string name, out int? value)
    {
        value = null;
        if (!query.TryGetValue(name, out var text))
            return true;
        if (!int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed))
            return false;
        value = parsed;
        return true;
    }

    static bool ReadLong(IQueryCollection query, string name, out long? value)
    {
        value = null;
        if (!query.TryGetValue(name, out var text))
            return true;
        if (!long.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed))
            return false;
        value = parsed;
        return true;
    }

    private async Task<IResult> ChangeModelAsync(HttpRequest request, SessionOwner owner, JsonObject body, bool child)
    {
        var patch = NormalizeHttpModelSettings(body, child);
        var scoped = WebUiAccess.Request(request);
        if (scoped is not null && SessionWait.Text(patch["model"]) is { } key
            && !sessions.Models.Options.Any(option => option.Key == key))
            throw new InvalidDataException("Model is not offered.");
        var dto = await owner.UpdateSettingsAsync(patch, child);
        if (scoped is null) return Results.Ok(JsonData.WebNode(dto));
        scoped.RequireWork(owner.Id);
        var result = scoped.Session(dto);
        result["success"] = true;
        result["sessionId"] = owner.Id;
        return Results.Ok(JsonData.WebNode(result));
    }

    private JsonObject NormalizeHttpModelSettings(JsonObject body, bool child)
    {
        var allowed = child
            ? new[] { "model", "childModelDefault", "clear", "effort", "childEffortDefault" }
            : ["model", "clear", "effort", "compactPrewarm"];
        if (body.Any(pair => !allowed.Contains(pair.Key)))
            throw new InvalidDataException("Unsupported model settings.");
        var patch = new JsonObject();
        if (body.TryGetPropertyValue("compactPrewarm", out var prewarm))
            patch["compactPrewarm"] = prewarm?.DeepClone();
        var modelKey =
            child && body.ContainsKey("childModelDefault") ? "childModelDefault" : "model";
        if (body.ContainsKey(modelKey))
        {
            var raw = HttpSettingString(body[modelKey], "model");
            var value = raw is null ? null : SessionGoal.Trim(raw);
            if (value is "" or "default" or "unset" or "clear")
                value = null;
            if (value is not null && !sessions.Models.Contains(value))
                throw new InvalidDataException("Unknown or unsupported model key.");
            patch["model"] = value;
        }
        else if (body["clear"] is JsonValue clear && clear.TryGetValue<bool>(out var flag) && flag)
            patch["clear"] = true;
        var effortKey =
            child && body.ContainsKey("childEffortDefault") ? "childEffortDefault" : "effort";
        if (body.ContainsKey(effortKey))
        {
            var raw = HttpSettingString(body[effortKey], "effort");
            var value = raw is null ? null : SessionGoal.Trim(raw).ToLowerInvariant();
            if (value is "" or "default" or "unset")
                value = null;
            if (value is not null && !HostModels.Efforts.Contains(value, StringComparer.Ordinal))
                throw new InvalidDataException(
                    "effort must be a canonical effort string, default, unset, or null."
                );
            patch[child ? "childEffortDefault" : "effort"] = value;
        }
        return patch;
    }

    private static string? HttpSettingString(JsonNode? value, string name) =>
        value switch
        {
            null => null,
            JsonValue scalar when scalar.TryGetValue<string>(out var text) => text,
            _ => throw new InvalidDataException($"{name} must be a string or null."),
        };
}
