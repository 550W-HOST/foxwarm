using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    private void RegisterHistoryRoutes(WebApplication app)
    {
        var models = sessions.Models;
        app.MapPost(
            "/api/sessions/{id}/fork",
            async (string id, HttpRequest request) =>
            {
                var parent = await FindRouteAsync(request, id);
                if (parent is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                JsonObject? body;
                try
                {
                    body = await request.ReadFromJsonAsync<JsonObject>() ?? new JsonObject();
                }
                catch (System.Text.Json.JsonException)
                {
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "Invalid fork request" }
                    );
                }
                if (
                    body.Any(pair => pair.Key is not ("suffix" or "displayName"))
                    || body.ContainsKey("suffix") && body["suffix"] is not JsonValue
                )
                    return Results.BadRequest(new JsonObject { ["error"] = "Invalid fork suffix" });
                if (WebUiAccess.Request(request) is not null && body.ContainsKey("suffix"))
                    throw new WebUiAccessException();
                // The WebUI names the fork after its source in the user's language; a fork's
                // inherited first input never receives an automatic title.
                // Any name that isn't a string (number, boolean, null, object) is refused before
                // anything is created.
                if (body.ContainsKey("displayName") && SessionWait.Text(body["displayName"]) is null)
                    return Results.BadRequest(new JsonObject { ["error"] = "Invalid fork name" });
                var displayName = SessionWait.Text(body["displayName"])?.Trim() is { Length: > 0 } named
                    ? named
                    : null;
                try
                {
                    using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
                    if (use is null)
                        return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                    parent = use.Owner;
                    var child = await sessions.ForkAsync(
                        parent,
                        SessionWait.Text(body["suffix"]),
                        displayName: displayName
                    );
                    return Forked(child.Id);
                }
                catch (CommittedSessionCreationException error) when (error.SessionId is { } childId
                    && error.InnerException is Foxwarm.Limits.TenantLimitException { Limit: "hotOwnerBytes" })
                {
                    return Forked(childId);
                }
                catch (CommittedSessionCreationException error)
                {
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = error.Message,
                            ["code"] = "partial_create",
                            ["sessionId"] = error.SessionId,
                        },
                        statusCode: 500
                    );
                }
                catch (InvalidDataException error)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }

                static IResult Forked(string childId) => Results.Ok(
                    new JsonObject { ["success"] = true, ["newSessionId"] = childId });
            }
        );
        app.MapGet(
            "/api/sessions/{id}/state",
            async (string id, HttpRequest request) =>
                await FindRouteAsync(request, id) is { } hosted
                    ? Results.Ok(
                        new JsonObject { ["session"] = JsonData.WebNode(hosted.BuildDto()) }
                    )
                    : Results.NotFound(new JsonObject { ["error"] = "Session not found" })
        );
        app.MapGet(
            "/api/sessions/{id}/debug-file",
            async (string id, HttpRequest request) =>
            {
                var resolved = await CatalogRouteAsync(request);
                if (resolved is null || await runtime.Catalog.QueryAsync(() => runtime.Catalog.Get(resolved)) is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                var stored = await sessions.Storage.Authority.ReadRawAsync(
                    resolved,
                    request.HttpContext.RequestAborted
                );
                if (stored is null)
                    return Results.NotFound(
                        new JsonObject { ["error"] = "Session file not found" }
                    );
                var payload =
                    stored.Document?.AsObject()
                    ?? throw new InvalidDataException("Session file JSON must be an object.");
                payload.Remove("contextFrontier");
                WebUiMessageTransport.ProjectMessages(payload["history"]);
                foreach (var item in (payload["queue"] as JsonArray ?? []).OfType<JsonObject>())
                {
                    if (item["message"] is JsonObject message)
                        WebUiMessageTransport.ProjectMessage(message);
                    if (item["parts"] is JsonArray parts)
                    {
                        item["parts"] = WebUiContract.SanitizeQueuedPreviewParts(
                            parts.OfType<JsonObject>()
                        );
                        WebUiMessageTransport.ProjectParts(item["parts"]);
                    }
                }
                await sessions.Images.ExternalizeTreeAsync(
                    payload,
                    strict: false,
                    request.HttpContext.RequestAborted
                );
                return Results.Ok(
                    new JsonObject
                    {
                        ["resolvedPath"] = stored.Locator,
                        ["payload"] = JsonData.WebNode(payload),
                    }
                );
            }
        );
        app.MapGet(
            "/api/sessions/{id}/brief",
            async (HttpRequest request) =>
            {
                if (RouteIdentity(request) is not { } routeId)
                    return Results.NotFound();
                var scoped = WebUiAccess.Request(request);
                var id = await runtime.Catalog.QueryAsync(() =>
                    scoped?.Bind(routeId) ?? SessionCatalog.Text(runtime.Catalog.Resolve(routeId)["sessionId"]));
                if (id is null)
                    return Results.NotFound();
                var brief = await sessions.ReadBriefAsync(id, request.HttpContext.RequestAborted, includeCodeTarget: scoped is null);
                if (scoped is not null)
                {
                    scoped.Require(routeId);
                    brief.Remove("path");
                }
                return Results.Json(brief);
            }
        );
        app.MapGet(
            "/api/sessions/{id}/history",
            async (string id, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                var query = request.Query;
                if (
                    query.Keys.Any(key =>
                        key is not ("tail" or "prefixLength" or "afterSeq" or "historyVersion")
                    )
                )
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "Invalid history query",
                            ["code"] = "HISTORY_RANGE_INVALID",
                        }
                    );
                if (
                    !ReadInt(query, "tail", out var tail)
                    || !ReadInt(query, "prefixLength", out var prefix)
                    || !ReadLong(query, "afterSeq", out var after)
                    || !ReadLong(query, "historyVersion", out var version)
                    || (tail.HasValue && tail.Value is < 1 or > 500)
                    || new[] { tail.HasValue, prefix.HasValue, after.HasValue }.Count(value =>
                        value
                    ) > 1
                    || (version.HasValue != (prefix.HasValue || after.HasValue))
                )
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "Invalid history query",
                            ["code"] = "HISTORY_RANGE_INVALID",
                        }
                    );
                var snapshot = hosted.Entry.Snapshot();
                if (
                    version.HasValue && version.Value != snapshot.HistoryVersion
                    || prefix.HasValue && prefix.Value > snapshot.History.Count
                )
                    return Results.Conflict(
                        new JsonObject
                        {
                            ["error"] = "History changed while loading",
                            ["code"] = "SESSION_HISTORY_BOUNDARY_STALE",
                            ["retryable"] = true,
                            ["historyVersion"] = snapshot.HistoryVersion,
                        }
                    );
                using var timing = HttpRequestTrace.Measure("build");
                var result = WebUiContract.History(
                    snapshot,
                    models,
                    hosted.ToolActive,
                    hosted.Compacting,
                    tail,
                    prefix,
                    after,
                    hosted.ExecutionNode(snapshot.AuthorityEnvelope),
                    hosted.RuntimeSnapshot()
                );
                // A window containing a native CTX anchor must start on the same raw sequence
                // axis as its next /continuous page. A summary has no seq to use as a cursor.
                if (prefix is null && after is null && ExternalRuntimeState.IsExternal(snapshot.AuthorityEnvelope)
                    && AcpHistory.Anchored(snapshot.History) > Math.Max(0, snapshot.History.Count - (tail ?? int.MaxValue)))
                {
                    var page = WebUiContinuousHistory.ReadAcp(hosted.Archive, snapshot, null, null, tail ?? AcpHistory.Recent);
                    var messages = page["messages"]!.AsArray();
                    foreach (var message in messages.OfType<JsonObject>())
                        WebUiMessageTransport.ProjectMessage(message);
                    page.Remove("messages");
                    result["messages"] = messages;
                    result["hasEarlier"] = page["hasMore"]!.DeepClone();
                    result["historyComplete"] = !SessionCatalog.Flag(page["hasMore"]);
                }
                result["session"]!["currentNode"] = hosted.PresentedNode(snapshot.AuthorityEnvelope);
                SessionDisplayFields.OverlayHistory(result["session"]!.AsObject(), hosted.BuildDto());
                if (WebUiAccess.Request(request) is { } scoped)
                {
                    scoped.Require(hosted.Id);
                    result["persistentMemorySnapshot"] = null;
                    result.Remove("memorySize");
                    result["session"] = scoped.Session(result["session"]!.AsObject());
                    WebUiSessionImages.Project(result, hosted.Id, archive: false);
                    result = scoped.ForViewer(result);
                }
                return HttpRequestTrace.Json(Results.Ok(JsonData.WebNode(result)));
            }
        );
        app.MapGet("/api/sessions/{id}/history/conversation",
            (string id, HttpRequest request) => ConversationAsync(id, request, details: false));
        app.MapGet("/api/sessions/{id}/history/conversation/details",
            (string id, HttpRequest request) => ConversationAsync(id, request, details: true));
        app.MapGet(
            "/api/sessions/{id}/history/continuous",
            async (string id, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (
                    !TryReadHistoryQuery(
                        request,
                        ["beforeSeq", "afterSeq"],
                        out var query,
                        out var error
                    )
                    || !TryParseSafe(
                        query.GetValueOrDefault("beforeSeq"),
                        "beforeSeq",
                        out var before,
                        out error
                    )
                    || !TryParseSafe(
                        query.GetValueOrDefault("afterSeq"),
                        "afterSeq",
                        out var after,
                        out error
                    )
                )
                    return Results.BadRequest(new JsonObject { ["error"] = error });
                if (before is not null && after is not null)
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "Choose one paging direction." }
                    );
                var canonicalId = hosted.Id;
                var snapshot = hosted.Entry.Snapshot();
                var page = ExternalRuntimeState.IsExternal(snapshot.AuthorityEnvelope)
                    ? WebUiContinuousHistory.ReadAcp(hosted.Archive, snapshot, before, after)
                    : WebUiContinuousHistory.Read(hosted.Archive, before, after, snapshot.NextMessageSeq - 1);
                WebUiMessageTransport.ProjectMessages(page["messages"]);
                await sessions.Images.ExternalizeTreeAsync(
                    page,
                    strict: false,
                    request.HttpContext.RequestAborted
                );
                if (await CatalogRouteAsync(request) != canonicalId)
                    return Results.Json(
                        new JsonObject { ["error"] = "Session binding changed." },
                        statusCode: 403
                    );
                if (WebUiAccess.Request(request) is { } scoped)
                {
                    scoped.Require(canonicalId);
                    WebUiSessionImages.Project(page, canonicalId, archive: true);
                    page = scoped.ForViewer(page);
                }
                return HttpRequestTrace.Json(Results.Ok(JsonData.WebNode(page)));
            }
        );
        app.MapGet(
            "/api/sessions/{id}/history/find",
            async (string id, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (
                    !TryReadHistoryQuery(
                        request,
                        ["query", "view", "beforeSeq"],
                        out var query,
                        out var error
                    )
                    || !TryParseSafe(
                        query.GetValueOrDefault("beforeSeq"),
                        "beforeSeq",
                        out var before,
                        out error
                    )
                )
                    return Results.BadRequest(new JsonObject { ["error"] = error });
                var text = query.GetValueOrDefault("query", "");
                if (text.Length is 0 or > WebUiSessionFind.MaxQueryLength)
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] =
                                $"Enter text to find (up to {WebUiSessionFind.MaxQueryLength} characters).",
                        }
                    );
                var view = query.GetValueOrDefault("view", "conversation");
                if (view is not ("conversation" or "detailed"))
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "view must be conversation or detailed." }
                    );
                var canonicalId = hosted.Id;
                // Closing Find, another query or Cancel aborts the request and stops the scan.
                var aborted = request.HttpContext.RequestAborted;
                JsonObject found;
                try
                {
                    found = WebUiSessionFind.Find(
                        hosted.Archive,
                        hosted.Entry.Snapshot(),
                        text,
                        view == "conversation",
                        before,
                        aborted
                    );
                }
                catch (OperationCanceledException) when (aborted.IsCancellationRequested)
                {
                    return Results.Empty;
                }
                if (await CatalogRouteAsync(request) != canonicalId)
                    return Results.Json(
                        new JsonObject { ["error"] = "Session binding changed." },
                        statusCode: 403
                    );
                WebUiAccess.Request(request)?.Require(canonicalId);
                return Results.Ok(JsonData.WebNode(found));
            }
        );
        app.MapGet(
            "/api/sessions/{id}/history/delivery",
            async (string id, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (
                    !TryReadHistoryQuery(request, [.. WebUiDeliveryLookup.Keys.SelectMany(key => key), "since"], out var query, out var error)
                    || !TryParseSafe(query.GetValueOrDefault("since"), "since", out var since, out error)
                )
                    return Results.BadRequest(new JsonObject { ["error"] = error });
                var given = query.Where(pair => pair.Key != "since").ToArray();
                if (
                    since is null
                    || !WebUiDeliveryLookup.Keys.Any(key => key.Length == given.Length && key.All(query.ContainsKey))
                )
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "Give since with timerId and firedAt, or with webhook and deliveryId." }
                    );
                return Results.Ok(
                    new JsonObject
                    {
                        ["seq"] = WebUiDeliveryLookup.Find(
                            hosted.Archive,
                            given,
                            since.Value,
                            request.HttpContext.RequestAborted
                        ),
                    }
                );
            }
        );
        app.MapPost(
            "/api/sessions/{id}/history/delete",
            async (string id, HttpRequest request) =>
            {
                using var use = await UseRouteOwnerAsync(request, id);
                if (use is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                try
                {
                    var body = await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("The selection must be an object.");
                    HashSet<long> Ids(string key) => (body[key] as JsonArray ?? [])
                        .Select(value => CompactCandidateBuilder.Number(value) is long number and > 0
                            ? number : throw new InvalidDataException($"{key} must list positive integers."))
                        .ToHashSet();
                    var messages = Ids("messages");
                    var blocks = Ids("blocks");
                    if (messages.Count + blocks.Count == 0)
                        throw new InvalidDataException("Choose at least one message.");
                    if (CompactCandidateBuilder.Number(body["historyVersion"]) is not long version)
                        throw new InvalidDataException("historyVersion is required.");
                    var result = await sessions.DeleteSelectedAsync(use.Owner, messages, blocks, version);
                    return result.Refused is { } refused
                        ? Results.Conflict(new JsonObject
                        {
                            ["error"] = refused switch
                            {
                                "running" => "The Session is running. Delete once it stops.",
                                "partial" => "A tool call and its results can only be deleted together.",
                                _ => "The conversation changed. Choose the messages again.",
                            },
                            ["code"] = refused switch
                            {
                                "running" => "SESSION_RUNNING",
                                "partial" => "SELECTION_INCOMPLETE",
                                _ => "HISTORY_CHANGED",
                            },
                        })
                        : Results.Ok(new JsonObject { ["deleted"] = result.Deleted, ["remaining"] = result.Remaining });
                }
                catch (Exception error)
                    when (error is InvalidDataException or InvalidOperationException or System.Text.Json.JsonException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        app.MapGet(
            "/api/sessions/{id}/history/turns",
            async (string id, HttpRequest request) =>
            {
                // ACP bounds turn previews to the surviving conversation. Native Sessions
                // retain their Archive-wide turn index, even when the owner is cold; only
                // turns deleted from the conversation leave it.
                if (RouteIdentity(request) is not { } routeId)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                var scoped = WebUiAccess.Request(request);
                var (canonicalId, agent, external) = await runtime.Catalog.QueryAsync(() =>
                {
                    var key = scoped?.Bind(routeId) ?? SessionCatalog.Text(runtime.Catalog.Resolve(routeId)["sessionId"]);
                    var row = key is null ? null : runtime.Catalog.Get(key);
                    return (key, SessionCatalog.Text(row?["agent"]) ?? "main", row is not null && ExternalRuntimeState.IsExternal(ExternalRuntimeState.Current(row)));
                });
                if (canonicalId is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (
                    !TryReadHistoryQuery(
                        request,
                        ["afterSeq", "beforeSeq", "limit"],
                        out var query,
                        out var error
                    )
                    || !TryParseSafe(
                        query.GetValueOrDefault("afterSeq"),
                        "afterSeq",
                        out var after,
                        out error
                    )
                    || !TryParseSafe(
                        query.GetValueOrDefault("beforeSeq"),
                        "beforeSeq",
                        out var before,
                        out error
                    )
                    || !TryParseSafe(
                        query.GetValueOrDefault("limit"),
                        "limit",
                        out var limit,
                        out error
                    )
                )
                    return Results.BadRequest(new JsonObject { ["error"] = error });
                if (limit > WebUiTurnIndex.MaxLimit)
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = $"limit must be at most {WebUiTurnIndex.MaxLimit}.",
                        }
                    );
                var resident = sessions.Find(canonicalId)?.Entry.Snapshot();
                if (resident is null && external)
                {
                    resident = (await FindRouteAsync(request, id))?.Entry.Snapshot();
                    if (resident is null)
                        return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                }
                using var timing = HttpRequestTrace.Measure("turns");
                var envelope = resident?.AuthorityEnvelope
                    ?? await sessions.Storage.Authority.ReadEnvelopeAsync(canonicalId, agent!);
                var index = WebUiTurnIndex.Read(
                    sessions.ArchiveReader(canonicalId),
                    after ?? 0,
                    before,
                    (int)(limit ?? WebUiTurnIndex.DefaultLimit),
                    resident,
                    DeletedHistory.Read(envelope)
                );
                if (scoped is not null)
                    await runtime.Catalog.QueryAsync(() => { scoped.Require(canonicalId); return true; });
                return HttpRequestTrace.Json(Results.Ok(JsonData.WebNode(index)));
            }
        );
        app.MapGet(
            "/api/sessions/{id}/archive/messages/{seq}",
            async (string id, string seq, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (
                    !long.TryParse(
                        seq,
                        NumberStyles.None,
                        CultureInfo.InvariantCulture,
                        out var index
                    ) || index is <= 0 or > 9007199254740991L
                )
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "seq must be a positive safe integer." }
                    );
                var record = hosted
                    .Archive.ReadEffectiveMessagesRange(index, index)
                    .FirstOrDefault();
                if (record is not null)
                    await sessions.Images.ExternalizeMessageAsync(
                        record.Message,
                        strict: false,
                        request.HttpContext.RequestAborted
                    );
                var projectedMessage = record is null
                    ? null
                    : WebUiMessageTransport.Message(record.Message);
                return record is null
                    ? Results.NotFound(new JsonObject { ["error"] = "Archived message not found" })
                    : Results.Ok(
                        new JsonObject
                        {
                            ["seq"] = record.Seq,
                            ["message"] = JsonData.WebNode(projectedMessage),
                            ["messageJson"] = EcmaJson.Stringify(
                                Foxwarm.Images.ImageTransport.Project(projectedMessage)!
                            ),
                            ["sourceSessionId"] = record.SessionId,
                            ["inherited"] = record.SessionId != hosted.Id,
                        }
                    );
            }
        );
        app.MapGet(
            "/api/sessions/{id}/context-blocks/{blockId}/expand",
            async (string id, string blockId, HttpRequest request) =>
            {
                var hosted = await FindRouteAsync(request, id);
                if (hosted is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (
                    !long.TryParse(
                        blockId,
                        NumberStyles.None,
                        CultureInfo.InvariantCulture,
                        out var index
                    ) || index is <= 0 or > 9007199254740991L
                )
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "blockId must be a positive integer.",
                            ["code"] = "INVALID_CONTEXT_BLOCK_ID",
                        }
                    );
                var preview = 6000;
                if (
                    request.Query.TryGetValue("previewLength", out var rawPreview)
                    && (
                        !int.TryParse(
                            rawPreview,
                            NumberStyles.None,
                            CultureInfo.InvariantCulture,
                            out preview
                        ) || preview is < 1 or > 20000
                    )
                )
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "previewLength must be a positive integer at most 20000.",
                        }
                    );
                var result = ContextBlockExpansion.Render(
                    hosted.Archive,
                    hosted.Id,
                    index,
                    preview,
                    sessions.Clock.Zone,
                    DeletedHistory.Read(hosted.Entry.Snapshot().AuthorityEnvelope)
                );
                if (result is not null)
                {
                    WebUiMessageTransport.ProjectMessages(result["messages"]);
                    foreach (var item in (result["items"] as JsonArray ?? []).OfType<JsonObject>())
                        if (item["message"] is JsonObject message)
                            WebUiMessageTransport.ProjectMessage(message);
                    await sessions.Images.ExternalizeTreeAsync(
                        result,
                        strict: false,
                        request.HttpContext.RequestAborted
                    );
                }
                return result is null
                    ? Results.NotFound(
                        new JsonObject
                        {
                            ["error"] = $"CTX-BLOCK B#{index} not found.",
                            ["code"] = "CTX_BLOCK_NOT_FOUND",
                        }
                    )
                    : Results.Ok(JsonData.WebNode(result));
            }
        );
        app.MapGet(
            "/api/history/search",
            async (HttpRequest request) =>
            {
                if (
                    !TryReadHistoryQuery(
                        request,
                        new[] { "query", "limit", "agentName", "sessionId", "view", "scope" },
                        out var query,
                        out var queryError
                    )
                )
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = queryError,
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                var view = query.GetValueOrDefault("view", "full");
                if (view is not ("full" or "compact"))
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "view must be full or compact.",
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                var search = query.GetValueOrDefault("query", "");
                if (search.Length == 0 || search.Length > 2000)
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "Enter a search query (up to 2,000 characters).",
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                if (
                    !TryParseSafe(
                        query.GetValueOrDefault("limit"),
                        "limit",
                        out var limit,
                        out queryError
                    )
                    || limit is long limitValue && (limitValue < 1 || limitValue > 20)
                )
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = queryError ?? "limit must be between 1 and 20.",
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                var agentName = query.GetValueOrDefault("agentName", "");
                var sessionId = query.GetValueOrDefault("sessionId", "");
                // Simple mode: the topics and their background work, without other filters.
                var scope = query.GetValueOrDefault("scope", "");
                if (
                    scope is not ("" or "topics")
                    || scope == "topics" && (agentName.Length > 0 || sessionId.Length > 0)
                )
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "scope must be topics, without agentName or sessionId.",
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                if (agentName.Length > 200 || sessionId.Length > 300)
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "Agent or session name is too long.",
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                var member = WebUiAccess.Request(request);
                if (agentName.Length > 0) member?.RequireAgent(agentName);
                if (sessionId.Length > 0)
                {
                    member?.RequireWork(sessionId);
                    var archive = sessions.ArchiveReader(sessionId);
                    var session = runtime.Catalog.Get(sessionId);
                    if (session is null && !archive.HasReadOnlyIdentity())
                        return Results.NotFound(
                            new JsonObject
                            {
                                ["error"] = "Session not found",
                                ["code"] = "SESSION_NOT_FOUND",
                            }
                        );
                    if (session is not null && agentName.Length > 0)
                    {
                        var sessionAgent = SessionCatalog.Text(session["agent"]) ?? "main";
                        if (!string.Equals(sessionAgent, agentName, StringComparison.Ordinal))
                            return Results.BadRequest(
                                new JsonObject
                                {
                                    ["error"] = "The selected session is not in that agent.",
                                    ["code"] = "HISTORY_SEARCH_INVALID",
                                }
                            );
                    }
                    else if (session is null && agentName.Length > 0)
                        return Results.BadRequest(
                            new JsonObject
                            {
                                ["error"] =
                                    "Search this archived session without an additional agent filter.",
                                ["code"] = "HISTORY_SEARCH_INVALID",
                            }
                        );
                }
                // A browser that leaves (a new search, a closed tab or palette) stops the work.
                var aborted = request.HttpContext.RequestAborted;
                try
                {
                    using var timing = HttpRequestTrace.Measure("search");
                    var result = await sessions.SearchVectorHistoryAsync(
                        search,
                        (int)(limit ?? 5),
                        agentName,
                        sessionId,
                        view == "compact",
                        aborted,
                        topics: scope == "topics",
                        workAgent: member is null ? null : member.Principal.CanWorkIn
                    );
                    foreach (
                        var source in (result["results"] as JsonArray ?? []).OfType<JsonObject>()
                    )
                    {
                        member?.RequireWork(SessionWait.Text(source["sessionId"])!);
                        if (SessionWait.Text(source["topicId"]) is { } topic) member?.RequireWork(topic);
                        WebUiMessageTransport.ProjectHistoryViewerMessages(source["messages"]);
                    }
                    return HttpRequestTrace.Json(Results.Ok(JsonData.WebNode(member?.ForViewer(result) ?? result)));
                }
                catch (WebUiAccessException) { throw; }
                catch (OperationCanceledException) when (aborted.IsCancellationRequested)
                {
                    return Results.Empty;
                }
                catch (Foxwarm.Vector.VectorUnavailableException error)
                {
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message, ["code"] = error.Code },
                        statusCode: error.Code is "VECTOR_DISABLED" or "VECTOR_UNAVAILABLE"
                            ? 503
                            : 500
                    );
                }
                catch (Exception error)
                {
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = error.Message,
                            ["code"] = "HISTORY_SEARCH_FAILED",
                        },
                        statusCode: 500
                    );
                }
            }
        );
        app.MapGet(
            "/api/history/window",
            async (HttpRequest request) =>
            {
                if (
                    !TryReadHistoryQuery(
                        request,
                        new[] { "sessionId", "target", "beforeSeq", "afterSeq", "targetEndSeq" },
                        out var query,
                        out var queryError
                    )
                )
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = queryError,
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                var sessionId = query.GetValueOrDefault("sessionId", "");
                if (string.IsNullOrWhiteSpace(sessionId))
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "Choose a session.",
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                if (sessionId.Length > 300)
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "Choose a session.",
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                var target = query.GetValueOrDefault("target", "");
                if (
                    !TryParseSafe(
                        query.GetValueOrDefault("beforeSeq"),
                        "beforeSeq",
                        out var before,
                        out queryError
                    )
                    || !TryParseSafe(
                        query.GetValueOrDefault("afterSeq"),
                        "afterSeq",
                        out var after,
                        out queryError
                    )
                    || !TryParseSafe(
                        query.GetValueOrDefault("targetEndSeq"),
                        "targetEndSeq",
                        out var targetEnd,
                        out queryError
                    )
                )
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = queryError,
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                if (target.Length == 0 && before is null && after is null)
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "Choose a message reference or page direction.",
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                if (targetEnd is not null && (after is null || target.Length > 0))
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "targetEndSeq is only valid with afterSeq.",
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                if (
                    before is not null && after is not null
                    || target.Length > 0 && (before is not null || after is not null)
                )
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] = "Choose one paging direction.",
                            ["code"] = "HISTORY_SEARCH_INVALID",
                        }
                    );
                long? start = null;
                long? end = null;
                long? blockId = null;
                var blockTarget = System.Text.RegularExpressions.Regex.Match(
                    target,
                    "^B#([1-9][0-9]*)$",
                    System.Text.RegularExpressions.RegexOptions.IgnoreCase
                );
                if (blockTarget.Success)
                {
                    if (
                        !TryParseSafe(
                            blockTarget.Groups[1].Value,
                            "block",
                            out var parsedBlock,
                            out queryError
                        )
                    )
                        return Results.BadRequest(
                            new JsonObject
                            {
                                ["error"] = queryError,
                                ["code"] = "HISTORY_SEARCH_INVALID",
                            }
                        );
                    blockId = parsedBlock;
                }
                else if (target.Length > 0)
                {
                    var match = System.Text.RegularExpressions.Regex.Match(
                        target,
                        "^msg#([1-9][0-9]*)(?:-([1-9][0-9]*))?$",
                        System.Text.RegularExpressions.RegexOptions.IgnoreCase
                    );
                    if (
                        !match.Success
                        || !TryParseSafe(
                            match.Groups[1].Value,
                            "start message",
                            out var parsedStart,
                            out queryError
                        )
                    )
                        return Results.BadRequest(
                            new JsonObject
                            {
                                ["error"] = queryError ?? "Use msg#123, msg#123-130 or B#12.",
                                ["code"] = "HISTORY_SEARCH_INVALID",
                            }
                        );
                    start = parsedStart;
                    long? parsedEnd = null;
                    if (
                        match.Groups[2].Success
                        && !TryParseSafe(
                            match.Groups[2].Value,
                            "end message",
                            out parsedEnd,
                            out queryError
                        )
                    )
                        return Results.BadRequest(
                            new JsonObject
                            {
                                ["error"] = queryError,
                                ["code"] = "HISTORY_SEARCH_INVALID",
                            }
                        );
                    end = match.Groups[2].Success ? parsedEnd : start;
                    if (end < start)
                        return Results.BadRequest(
                            new JsonObject
                            {
                                ["error"] = "Select an ascending message range.",
                                ["code"] = "HISTORY_SEARCH_INVALID",
                            }
                        );
                }
                var member = WebUiAccess.Request(request);
                member?.RequireWork(sessionId);
                var archive = sessions.ArchiveReader(sessionId);
                if (runtime.Catalog.Get(sessionId) is null && !archive.HasReadOnlyIdentity())
                    return Results.NotFound(
                        new JsonObject
                        {
                            ["error"] = "Session not found",
                            ["code"] = "SESSION_NOT_FOUND",
                        }
                    );
                using var timing = HttpRequestTrace.Measure("window");
                var all = archive.EffectiveMessageStats();
                if (blockId is long requestedBlock)
                    return await BlockWindowAsync(request, sessionId, archive, all, requestedBlock);
                IReadOnlyList<ArchiveMessageRecord> records;
                if (start is long selectedStart)
                    records = archive.ReadEffectiveMessagesPage(selectedStart, end!.Value, 21);
                else if (before is long beforeValue)
                    records = archive.ReadEffectiveMessagesPage(
                        null,
                        beforeValue - 1,
                        21,
                        descending: true
                    );
                else if (after is long afterValue)
                    records = archive.ReadEffectiveMessagesPage(afterValue + 1, targetEnd, 21);
                else
                    records = archive.ReadEffectiveMessagesPage(null, null, 21);
                var pageHasMore = records.Count > 20;
                if (pageHasMore)
                    records = records.Take(20).ToArray();
                if (before is not null)
                    records = records.Reverse().ToArray();
                var first = records.FirstOrDefault()?.Seq;
                var last = records.LastOrDefault()?.Seq;
                var messages = new JsonArray();
                foreach (var record in records)
                {
                    var message = record.Message.DeepClone().AsObject();
                    var meta = message["__meta"] as JsonObject ?? new JsonObject();
                    meta["seq"] = record.Seq;
                    meta["timestamp"] = record.Timestamp;
                    meta["contextArchiveItem"] = new JsonObject
                    {
                        ["kind"] = "message",
                        ["seq"] = record.Seq,
                        ["sourceSessionId"] = record.SessionId,
                        ["inherited"] = record.SessionId != archive.CanonicalSessionId,
                    };
                    message["__meta"] = meta;
                    WebUiMessageTransport.ProjectHistoryViewerMessage(message);
                    messages.Add(message);
                }
                await sessions.Images.ExternalizeTreeAsync(
                    messages,
                    strict: false,
                    request.HttpContext.RequestAborted
                );
                member?.RequireWork(sessionId);
                return Results.Ok(
                    new JsonObject
                    {
                        ["sessionId"] = sessionId,
                        ["messages"] = JsonData.WebNode(member?.ForViewer(messages) ?? messages),
                        ["firstSeq"] = first,
                        ["lastSeq"] = last,
                        ["hasEarlier"] =
                            first is long firstValue
                            && all.First is long archiveFirst
                            && archiveFirst < firstValue,
                        ["hasLater"] =
                            last is long lastValue
                            && all.Last is long archiveLast
                            && archiveLast > lastValue,
                        ["requestedRange"] = JsonData.WebNode(
                            start is null
                                ? null
                                : new JsonObject { ["startSeq"] = start, ["endSeq"] = end }
                        ),
                        ["shownRange"] = JsonData.WebNode(
                            first is null
                                ? null
                                : new JsonObject { ["startSeq"] = first, ["endSeq"] = last }
                        ),
                        ["hasMoreInTarget"] =
                            (start is not null || targetEnd is not null) && pageHasMore,
                    }
                );
            }
        );
    }

    // A `B#N` reference: the CTX-BLOCK's card, with the block's original range as the window
    // bounds, so earlier and later pages continue around it like a block search hit.
    private async Task<IResult> BlockWindowAsync(
        HttpRequest request,
        string sessionId,
        IArchiveSession archive,
        ArchiveStats all,
        long blockId
    )
    {
        var block = archive.ReadEffectiveBlocksRange(blockId, blockId).FirstOrDefault();
        if (block is null)
            return Results.NotFound(
                new JsonObject
                {
                    ["error"] = $"CTX-BLOCK B#{blockId} not found.",
                    ["code"] = "CTX_BLOCK_NOT_FOUND",
                }
            );
        block = ArchiveContextReader.HydrateBlock(archive, block);
        var card = block.ToMessage(sessions.Clock.Zone);
        card["__meta"]!["contextArchiveItem"] = new JsonObject
        {
            ["kind"] = "block",
            ["id"] = block.Id,
        };
        WebUiMessageTransport.ProjectHistoryViewerMessage(card);
        var messages = new JsonArray(card);
        await sessions.Images.ExternalizeTreeAsync(
            messages,
            strict: false,
            request.HttpContext.RequestAborted
        );
        var member = WebUiAccess.Request(request);
        member?.RequireWork(sessionId);
        return Results.Ok(
            new JsonObject
            {
                ["sessionId"] = sessionId,
                ["kind"] = "block",
                ["block"] = new JsonObject
                {
                    ["id"] = block.Id,
                    ["level"] = block.Level,
                    ["rawStartSeq"] = block.RawStartSeq,
                    ["rawEndSeq"] = block.RawEndSeq,
                },
                ["messages"] = JsonData.WebNode(member?.ForViewer(messages) ?? messages),
                ["firstSeq"] = block.RawStartSeq,
                ["lastSeq"] = block.RawEndSeq,
                ["hasEarlier"] = all.First is long first && first < block.RawStartSeq,
                ["hasLater"] = all.Last is long last && last > block.RawEndSeq,
                ["requestedRange"] = null,
                ["shownRange"] = null,
                ["hasMoreInTarget"] = false,
            }
        );
    }

    private static bool TryReadHistoryQuery(
        HttpRequest request,
        IEnumerable<string> allowedValues,
        out Dictionary<string, string> values,
        out string? error
    )
    {
        var allowed = allowedValues.ToHashSet(StringComparer.Ordinal);
        values = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var pair in request.Query)
        {
            if (!allowed.Contains(pair.Key) || pair.Value.Count != 1)
            {
                error = $"Invalid history search parameter: {pair.Key}.";
                return false;
            }
            values[pair.Key] = pair.Value[0]!.Trim();
        }
        error = null;
        return true;
    }

    private static bool TryParseSafe(
        string? value,
        string name,
        out long? number,
        out string? error
    )
    {
        number = null;
        if (value is null)
        {
            error = null;
            return true;
        }
        if (
            !System.Text.RegularExpressions.Regex.IsMatch(
                value,
                "^[1-9][0-9]*$",
                System.Text.RegularExpressions.RegexOptions.CultureInvariant
            )
            || !long.TryParse(
                value,
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out var parsed
            )
            || parsed > 9007199254740991L
        )
        {
            error = $"{name} must be a positive integer.";
            return false;
        }
        number = parsed;
        error = null;
        return true;
    }
}
