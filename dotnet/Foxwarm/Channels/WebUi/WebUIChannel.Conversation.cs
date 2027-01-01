using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    internal static JsonObject ConversationTail(SessionManager sessions, SessionSnapshot snapshot, JsonObject session, WebUiRequest? viewer, string? confirm, CancellationToken token)
    {
        var external = ExternalRuntimeState.IsExternal(snapshot.AuthorityEnvelope);
        var memory = viewer is null ? SessionWait.Text(snapshot.AuthorityEnvelope["persistentMemorySnapshot"]) ?? "" : "";
        var confirmed = new JsonArray();
        if (!string.IsNullOrEmpty(confirm) && (snapshot.Queue.Any(item => item.ClientMessageId == confirm)
            || snapshot.History.Any(item => item.Data.TryGetProperty("__meta", out var meta) && HistoryMessage.Text(meta, "clientMessageId") == confirm)))
            confirmed.Add(JsonValue.Create(confirm));
        var tail = new JsonObject
        {
            ["session"] = viewer?.Session(session) ?? session,
            ["queuedMessages"] = WebUiContract.QueuedPreview(snapshot),
            ["queueLength"] = session["queueLength"]?.DeepClone(),
            ["windowedHistory"] = external,
            ["controls"] = ConversationControls.Project(snapshot.History),
            ["confirmedIds"] = confirmed,
        };
        if (!external) tail["context"] = ConversationContext.Project(snapshot.History, memory, token, snapshot.AuthorityEnvelope["pruningEstimate"] as JsonObject);
        if (viewer is null) tail["memorySize"] = MemorySize.Measure(memory, sessions.Models.Capture()).ToJson();
        return tail;
    }

    private static JsonObject AsrMessages(SessionSnapshot snapshot)
    {
        // Only a recording asks for the active text context. The draft is local.
        var recent = new JsonArray();
        var remaining = 2401;
        for (var i = snapshot.History.Count - 1; i >= 0 && recent.Count < 8 && remaining > 0; i--)
        {
            var item = snapshot.History[i];
            if (item.Role is not ("user" or "model")) continue;
            var message = item.ToJson();
            if (message["__meta"]?["temporary"]?.GetValue<bool>() == true) continue;
            var text = string.Join('\n', ConversationMessage.Parts(message)
                .Select(part => SessionWait.Text(part["text"]) is { } value ? ChannelFileNames.WithoutHints(value).Trim() : null)
                .Where(line => !string.IsNullOrEmpty(line)));
            if (text.Length == 0) continue;
            if (text.Length > remaining) text = text[^remaining..];
            recent.Insert(0, new JsonObject { ["role"] = item.Role, ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) });
            remaining -= text.Length;
        }
        return new JsonObject { ["messages"] = recent };
    }

    private async Task<IResult> ConversationAsync(string id, HttpRequest request, bool details)
    {
        if (!TryReadHistoryQuery(request,
                ["limit", "before", "after", "aroundSeq", "row", "version", "commentary", "communications", "usage", "dividers", "plain", "tail", "confirm", "asr"],
                out var values, out var error)
            || !TryParseSafe(values.GetValueOrDefault("limit"), "limit", out var limit, out error)
            || !TryParseSafe(values.GetValueOrDefault("aroundSeq"), "aroundSeq", out var around, out error))
            return Results.BadRequest(new JsonObject { ["error"] = error });
        var before = values.GetValueOrDefault("before");
        var after = values.GetValueOrDefault("after");
        var row = values.GetValueOrDefault("row");
        var communications = values.GetValueOrDefault("communications", "all");
        long version = 0;
        var tail = values.GetValueOrDefault("tail") == "1";
        var confirm = values.GetValueOrDefault("confirm");
        var asr = values.GetValueOrDefault("asr") == "1";
        if (details && (tail || asr) || confirm is not null && (!tail || confirm.Length > 512)
            || asr && values.Count != 1 || limit > 100 || details != (row is not null)
            || row is not null && (ConversationQuery.Position(row) is null || !row.Contains(":activity:", StringComparison.Ordinal))
            || before is not null && (after is not null || ConversationQuery.Position(before) is null)
            || after is not null && ConversationQuery.Position(after) is null
            || around is not null && (before is not null || after is not null)
            || values.TryGetValue("version", out var raw) && !long.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out version)
            || communications is not ("all" or "none" or "parent")
            || values.Any(field => field.Key is "usage" or "commentary" or "dividers" or "plain" or "tail" or "asr" && field.Value is not ("0" or "1")))
            return Results.BadRequest(new JsonObject { ["error"] = "Invalid conversation query." });
        var hosted = await FindRouteAsync(request, id);
        if (hosted is null) return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
        var canonical = hosted.Id;
        var snapshot = hosted.Entry.Snapshot();
        if (values.ContainsKey("version") && version != snapshot.HistoryVersion) return Changed();
        var options = new ConversationOptions(values.GetValueOrDefault("commentary") != "0", communications == "all",
            values.GetValueOrDefault("usage") != "0", values.GetValueOrDefault("dividers") != "0",
            communications == "parent" ? hosted.Metadata().ParentSessionId : null);
        var token = request.HttpContext.RequestAborted;
        var viewer = WebUiAccess.Request(request);
        // Like the Session panel's files, changed files are for full access only.
        var history = new ConversationHistory(hosted.Archive, snapshot, viewer is null && !details ? sessions.Activity.TurnFiles(canonical) : null);
        var page = asr ? AsrMessages(snapshot) : history.Page(new((int)(limit ?? 40), before, after, around, row, values.GetValueOrDefault("plain") == "1"), options, token,
            new ConversationTimingContext { RuntimeState = hosted.RuntimeSnapshot(), BusyStartedAt = snapshot.BusyStartedAt,
                TurnStart = hosted.Entry.TurnStart, Now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
        if (page is null) return Changed();
        if (tail)
        {
            var session = WebUiContract.Session(snapshot, sessions.Models, hosted.ToolActive, hosted.Compacting,
                hosted.ExecutionNode(snapshot.AuthorityEnvelope), hosted.RuntimeSnapshot());
            session["currentNode"] = hosted.PresentedNode(snapshot.AuthorityEnvelope);
            SessionDisplayFields.OverlayHistory(session, hosted.BuildDto());
            page["tail"] = ConversationTail(sessions, snapshot, session, viewer, confirm, token);
        }
        await sessions.Images.ExternalizeTreeAsync(page, strict: false, token);
        if (await CatalogRouteAsync(request) != canonical)
            return Results.Json(new JsonObject { ["error"] = "Session binding changed." }, statusCode: 403);
        if (viewer is { } scoped)
        {
            scoped.Require(canonical);
            history.ProjectImages(page, canonical);
            if (page["tail"] is JsonObject metadata) WebUiSessionImages.Project(metadata, canonical, archive: false);
            page = scoped.ForViewer(page);
        }
        if (hosted.Entry.WithState(state => state.HistoryVersion) != snapshot.HistoryVersion) return Changed();
        return HttpRequestTrace.Json(Results.Ok(JsonData.WebNode(page)));

        IResult Changed() => Results.Json(new JsonObject { ["error"] = "Conversation changed." }, statusCode: 409);
    }
}
