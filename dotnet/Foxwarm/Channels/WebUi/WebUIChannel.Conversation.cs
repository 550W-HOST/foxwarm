using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    private async Task<IResult> ConversationAsync(string id, HttpRequest request, bool details)
    {
        if (!TryReadHistoryQuery(request,
                ["limit", "before", "after", "aroundSeq", "row", "version", "commentary", "communications", "usage", "dividers", "plain"],
                out var values, out var error)
            || !TryParseSafe(values.GetValueOrDefault("limit"), "limit", out var limit, out error)
            || !TryParseSafe(values.GetValueOrDefault("aroundSeq"), "aroundSeq", out var around, out error))
            return Results.BadRequest(new JsonObject { ["error"] = error });
        var before = values.GetValueOrDefault("before");
        var after = values.GetValueOrDefault("after");
        var row = values.GetValueOrDefault("row");
        var communications = values.GetValueOrDefault("communications", "all");
        long version = 0;
        if (limit > 100 || details != (row is not null)
            || row is not null && (ConversationQuery.Position(row) is null || !row.Contains(":activity:", StringComparison.Ordinal))
            || before is not null && (after is not null || ConversationQuery.Position(before) is null)
            || after is not null && ConversationQuery.Position(after) is null
            || around is not null && (before is not null || after is not null)
            || values.TryGetValue("version", out var raw) && !long.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out version)
            || communications is not ("all" or "none" or "parent")
            || values.Any(field => field.Key is "usage" or "commentary" or "dividers" or "plain" && field.Value is not ("0" or "1")))
            return Results.BadRequest(new JsonObject { ["error"] = "Invalid conversation query." });
        var hosted = await FindRouteAsync(request, id);
        if (hosted is null) return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
        var canonical = hosted.Id;
        var snapshot = hosted.Entry.Snapshot();
        if (values.ContainsKey("version") && version != snapshot.HistoryVersion) return Changed();
        var options = new ConversationOptions(values.GetValueOrDefault("commentary") != "0", communications == "all",
            values.GetValueOrDefault("usage") != "0", values.GetValueOrDefault("dividers") != "0",
            communications == "parent" ? hosted.Metadata().ParentSessionId : null);
        var history = new ConversationHistory(hosted.Archive, snapshot);
        var token = request.HttpContext.RequestAborted;
        var page = history.Page(new((int)(limit ?? 40), before, after, around, row, values.GetValueOrDefault("plain") == "1"), options, token,
            new ConversationTimingContext { RuntimeState = hosted.RuntimeSnapshot(), BusyStartedAt = snapshot.BusyStartedAt,
                Now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
        if (page is null) return Changed();
        await sessions.Images.ExternalizeTreeAsync(page, strict: false, token);
        if (await CatalogRouteAsync(request) != canonical)
            return Results.Json(new JsonObject { ["error"] = "Session binding changed." }, statusCode: 403);
        if (WebUiAccess.Request(request) is { } scoped)
        {
            scoped.Require(canonical);
            history.ProjectImages(page, canonical);
            page = scoped.ForViewer(page);
        }
        if (hosted.Entry.WithState(state => state.HistoryVersion) != snapshot.HistoryVersion) return Changed();
        return HttpRequestTrace.Json(Results.Ok(JsonData.WebNode(page)));

        IResult Changed() => Results.Json(new JsonObject { ["error"] = "Conversation changed." }, statusCode: 409);
    }
}
