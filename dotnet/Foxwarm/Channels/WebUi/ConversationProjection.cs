using System.Text.Json.Nodes;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

internal sealed record ConversationOptions(bool Commentary = true, bool Communications = true,
    bool Usage = true, bool Dividers = true, string? Peer = null);

// Build in source order even for a backward page. Activity ownership (especially a split
// request's final usage) must be settled before slicing the result into display pages.
internal sealed class ConversationProjection(
    IReadOnlyList<JsonObject> history, ConversationOptions options, long? tailRetry,
    ConversationTimingContext? timing = null, bool clipped = false)
{
    private const int SegmentDuration = 10 * 60 * 1000;
    private readonly ConversationUsage.RequestMap requests = ConversationUsage.BuildRequests(history);
    private readonly HashSet<ConversationUsage.Request> owned = [];
    private readonly List<ConversationRow> rows = [];
    private readonly Dictionary<JsonObject, List<JsonObject>> deliveries = [];
    private ConversationRow? activity;
    private double? segmentStart;
    private readonly HashSet<ConversationUsage.Request> started = [];
    private double? nextCut;

    private bool ShowText(JsonObject message, JsonObject part) => Body(part) && (options.Commentary
        || (Text(part["phase"]) is { Length: > 0 } phase ? phase != "commentary" : requests.For(message)?.Tools != true));

    private string? Boundary(JsonObject message, int? index = null)
    {
        if (deliveries.TryGetValue(message, out var items)) return items.Count > 0 ? "visible" : null;
        if (Notice(message)) return "visible";
        if (Text(message["role"]) == "user") return Input(message) == "activity" ? null : "visible";
        if (Text(message["role"]) != "model" || Retry(message)) return null;
        var visible = index is int part ? ShowText(message, message["parts"]![part]!.AsObject())
            : Parts(message).Any(item => ShowText(message, item));
        return visible ? "visible" : null;
    }

    private void Flush(bool reply = false)
    {
        nextCut = null;
        if (activity is null) return;
        if (reply) activity.Preview = null;
        foreach (var source in activity.Sources)
            if (requests.For(source) is { } request && owned.Add(request)) activity.Requests.Add(request);
        rows.Add(activity);
        activity = null;
        segmentStart = null;
    }

    private static double? Start(ConversationUsage.Request request) =>
        request.Messages.Select(item => ConversationTiming.ReadWorkInterval(item["__meta"]?["llmRequestTiming"])?.Start)
            .FirstOrDefault(value => value is > 0) ?? Time(request.Messages[0]);

    private void StartRequest(ConversationUsage.Request request)
    {
        if (!started.Add(request)) return;
        var start = Start(request);
        if (activity is null || start is not > 0 || segmentStart is not > 0
            || start - segmentStart < SegmentDuration || !StartsWithWork(request)) return;
        activity.InlineTime = segmentStart;
        Flush();
        nextCut = start;
    }

    // A new independent request ends the previous tool batch, even when an old receipt
    // is missing. A visible reply before its first tool already divides the activities.
    private bool StartsWithWork(ConversationUsage.Request request)
    {
        foreach (var message in request.Messages)
        foreach (var part in Parts(message))
        {
            if (ShowText(message, part) || Image(part) || part["functionCall"] is JsonObject call && Question(call)) return false;
            if (Body(part) || part["functionCall"] is not null || ConversationUsage.WebSearch(part, message)) return true;
        }
        return false;
    }

    private bool Technical(JsonObject message, JsonObject part) => Body(part) && !ShowText(message, part)
        || part["system"] is not null || part["functionCall"] is not null || part["functionResponse"] is not null
        || part["toolUseId"] is not null || part["thinking"] is not null
        || ConversationUsage.WebSearch(part, message) || !Image(part) && !part.ContainsKey("text") && part.Count > 0;

    private ConversationRow Begin(JsonObject message, int part = 0)
    {
        if (activity is null)
        {
            activity = new(message, "activity", part) { Activity = new(), SplitAt = nextCut, InlineTime = nextCut };
            segmentStart = nextCut ?? (requests.For(message) is { } request ? Start(request) : Time(message));
            nextCut = null;
        }
        activity.Include(message);
        return activity;
    }

    private void Add(JsonObject message)
    {
        Begin(message).Messages.Add(message);
    }

    private void Model(JsonObject message, ConversationActivity counts)
    {
        var request = requests.For(message);
        var parts = message["parts"] as JsonArray ?? [];
        if (request is not null)
        {
            if (parts.Count == 0 && (owned.Contains(request) || request.Messages.Any(item => Parts(item).Any(Body)))) return;
            StartRequest(request);
        }
        activity?.Include(message);
        var visible = false;
        JsonObject? fragment = null;
        for (var index = 0; index < parts.Count; index++)
        {
            if (parts[index] is not JsonObject part) continue;
            var text = ShowText(message, part);
            var image = Image(part);
            if (part["functionCall"] is JsonObject call && Question(call))
            {
                Flush();
                rows.Add(new(message, "question", index) { QuestionResult = counts.QuestionResults.GetValueOrDefault(call) });
                fragment = null;
                continue;
            }
            if (Technical(message, part))
            {
                var row = Begin(message, index);
                if (Body(part) && !text) row.Preview = (message, index);
                if (parts.Count == 1 && !text && !image) row.Messages.Add(message);
                else
                {
                    if (fragment is null)
                    {
                        fragment = new JsonObject { ["role"] = "model", ["__meta"] = message["__meta"]?.DeepClone(), ["parts"] = new JsonArray() };
                        row.Messages.Add(fragment);
                    }
                    row.KeepPart(message, index, text, image);
                    var technical = part.DeepClone().AsObject();
                    if (text) technical.Remove("text");
                    if (image)
                    {
                        technical.Remove("inlineData");
                        technical.Remove("inlineDataRef");
                        technical.Remove("inlineDataUnavailable");
                    }
                    fragment["parts"]!.AsArray().Add(technical);
                }
            }
            if (!text && !image) continue;
            if (text && (activity is not null || options.Usage && request?.HasModelUsage == true && !owned.Contains(request)))
                Begin(message, index);
            Flush(text);
            rows.Add(new(message, text ? "text" : "image", index));
            fragment = null;
            visible = true;
        }
        if (!visible && request is not null && ConversationUsage.GetModelMessageUsage(message) is not null && !owned.Contains(request))
            Begin(message);
    }

    internal List<ConversationRow> Build(CancellationToken token = default)
    {
        var counts = new ConversationActivity(history);
        foreach (var message in history)
        {
            token.ThrowIfCancellationRequested();
            if (Hidden(message)) continue;
            if (Notice(message) || Seq(message) == tailRetry && Retry(message))
            {
                Flush();
                rows.Add(new(message, "notice"));
                continue;
            }
            var role = Text(message["role"]);
            if (role == "model" && !Retry(message))
            {
                Model(message, counts);
                continue;
            }
            var all = counts.Communications(message);
            var received = all.Count > 0 && Text(all[0]["direction"]) == "received";
            var shown = all.Where(item => options.Communications || options.Peer is not null && Text(item["peerSessionId"]) == options.Peer).ToList();
            if (all.Count > 0) deliveries.Add(message, shown);
            if (role == "user" && !received && Input(message) is var input && input != "activity")
            {
                Flush();
                rows.Add(new(message, "user") { Literal = input == "user" });
                continue;
            }
            if (!received || shown.Count == 0) Add(message);
            if (shown.Count > 0)
            {
                Flush();
                foreach (var item in shown) rows.Add(new(message, "communication", null, all.IndexOf(item)) { Communication = item });
            }
            if (message["__meta"]?["retry"]?["final"]?.GetValue<bool>() == true) Flush();
        }
        Flush();
        foreach (var row in rows)
        {
            if (row.Activity is null) continue;
            row.Activity = counts.Summary(row.Messages);
            if (options.Usage)
                foreach (var field in ConversationUsage.SummarizeActivity(row.Requests))
                    row.Activity[field.Key] = field.Value?.DeepClone();
        }
        ConversationReasoning.Apply(history, rows);
        Markers();
        if (timing?.Now is not null && ConversationTiming.GetLiveRequestStart(timing) is double live
            && history.Count > 0 && rows.LastOrDefault()?.Messages.Any() != true)
        {
            var previous = history.LastOrDefault(item => Boundary(item) is not null);
            var start = previous is null ? live : Math.Max(live, Time(previous) ?? live);
            var baseline = history.LastOrDefault(message => !Hidden(message)) is { } last ? Time(last) : null;
            rows.Add(new(history[^1], "live")
            {
                Activity = new JsonObject { ["runtimeOnly"] = true }, RuntimeOnly = true,
                Marker = options.Dividers && ShowsClock(start, baseline, rows.LastOrDefault(row => row.Marker is not null)?.Marker) ? start : null,
            });
        }
        ConversationTiming.Apply(rows, history, Boundary, timing);
        return rows;
    }

    /// <summary>
    /// A clock is shown after a gap of a minute, but never the one shown last: a slow or retried
    /// request can start in that minute although the row before it ended later.
    /// </summary>
    private static bool ShowsClock(double start, double? baseline, double? shown) =>
        (shown is null || Math.Floor(start / 60_000) != Math.Floor(shown.Value / 60_000))
        && (baseline is null || Math.Abs(start - baseline.Value) >= 60_000);

    private void Markers()
    {
        if (!options.Dividers) return;
        // Marker ownership is per persisted message. Walk even the source fragments
        // without their own row: a visible reply can share the previous activity's clock
        // and still supply the time floor for later parts of that same request.
        var owners = new Dictionary<JsonObject, ConversationRow>();
        var activities = new Dictionary<JsonObject, ConversationRow>();
        var paired = new HashSet<JsonObject>();
        for (var i = 0; i < rows.Count; i++)
        {
            var row = rows[i];
            if (row.Activity is not null) activities[row.Message] = row;
            if (row.Reply && i > 0 && rows[i - 1].Activity is not null)
            {
                paired.Add(rows[i - 1].Message);
                continue;
            }
            if (row.Activity is null && (Text(row.Message["role"]) == "tool" || Grouped(row.Message))) continue;
            owners.TryAdd(row.Message, row);
        }
        var leading = new List<JsonObject>();
        foreach (var item in history)
        {
            var boundary = Boundary(item) is not null;
            if (!boundary || Text(item["role"]) == "model") leading.Add(item);
            if (boundary) break;
        }
        var leadingStart = ConversationTiming.GetActivityStart(leading, history, ConversationTiming.GetLiveRequestStart(timing));
        var seen = new HashSet<ConversationUsage.Request>();
        JsonObject? previous = null;
        double? baseline = null;
        // A clipped page already has preceding units outside the evidence window.
        var showed = clipped;
        double? shown = null;
        foreach (var message in history)
        {
            if (Hidden(message)) continue;
            var request = requests.For(message);
            var first = request is not null && seen.Add(request);
            if (owners.TryGetValue(message, out var row))
            {
                var start = Origin(row, request, first);
                if (start is >= 0)
                {
                    row.PreviousTime = baseline;
                    row.ClockStart = start;
                    if (ShowsClock(start.Value, showed ? baseline : null, shown)) shown = row.Marker = start;
                    showed = true;
                }
            }
            if (Boundary(message) is not null || request is not null && Parts(message).Any(Image)) previous = message;
            baseline = Time(message);
        }

        double? Origin(ConversationRow row, ConversationUsage.Request? request, bool first)
        {
            var message = row.Message;
            if (row.InlineTime is double inline) return inline;
            var activity = activities.GetValueOrDefault(message);
            if (activity is { Messages.Count: > 0 } && activity.Messages.All(ConversationTiming.IsCompactCompletionMaintenance)) return null;
            var start = Number(message["__meta"]?["llmRequestTiming"]?["startedAt"]) ?? Time(message);
            if (request is not null)
            {
                if (previous is not null && (requests.For(previous) == request || Text(previous["role"]) != "model" && !first))
                    return Time(previous);
                var origin = request.Messages.Select(item => ConversationTiming.ReadWorkInterval(item["__meta"]?["llmRequestTiming"])?.Start)
                    .FirstOrDefault(value => value is not null);
                if (message["__meta"]?["llmSegment"] is JsonObject segment
                    && (origin is null || first && Number(segment["outputStart"]) > 0)) return null;
                if (origin is not null) start = origin;
            }
            if (activity is null) return start;
            if (previous is null) return leadingStart;
            if (Grouped(message)) return ConversationTiming.GetActivityStart([message]) ?? (paired.Contains(message) ? start : null);
            if (Text(message["role"]) != "tool") return start;
            var executions = Parts(message).Select(part => ConversationTiming.ReadWorkInterval(part["functionResponse"]?["executionTiming"]))
                .OfType<ConversationWorkInterval>().ToArray();
            if (executions.Length == 0) return paired.Contains(message) ? start : null;
            var earliest = executions.Min(span => span.Start);
            return Time(previous) is double cut && executions.Any(span => span.Start <= cut && cut <= span.End)
                ? Math.Max(earliest, cut) : earliest;
        }
    }
}
