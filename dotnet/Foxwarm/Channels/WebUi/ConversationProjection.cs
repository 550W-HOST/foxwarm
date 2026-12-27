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
    ConversationTimingContext? timing = null)
{
    private const int SegmentDuration = 10 * 60 * 1000;
    private readonly ConversationUsage.RequestMap requests = ConversationUsage.BuildRequests(history);
    private readonly HashSet<ConversationUsage.Request> owned = [];
    private readonly List<ConversationRow> rows = [];
    private readonly Dictionary<JsonObject, List<JsonObject>> deliveries = [];
    private ConversationRow? activity;
    private double? segmentStart;
    private readonly HashSet<string> pending = new(StringComparer.Ordinal);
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
        if (activity is null) return;
        if (reply) activity.Preview = null;
        foreach (var source in activity.Sources)
            if (requests.For(source) is { } request && owned.Add(request)) activity.Requests.Add(request);
        rows.Add(activity);
        activity = null;
        segmentStart = null;
        nextCut = null;
    }

    private static double? Start(ConversationUsage.Request request) =>
        request.Messages.Select(item => ConversationTiming.ReadWorkInterval(item["__meta"]?["llmRequestTiming"])?.Start)
            .FirstOrDefault(value => value is > 0) ?? Time(request.Messages[0]);

    private void StartRequest(ConversationUsage.Request request)
    {
        if (!started.Add(request)) return;
        var start = Start(request);
        if (activity is null || pending.Count > 0 || start is not > 0 || segmentStart is not > 0
            || start - segmentStart < SegmentDuration || !request.Messages.Any(HasTechnical)) return;
        activity.InlineTime = segmentStart;
        Flush();
        nextCut = start;
    }

    private bool HasTechnical(JsonObject message) => Parts(message).Any(part =>
        !(part["functionCall"] is JsonObject call && Question(call)) && Technical(message, part));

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
        foreach (var part in Parts(message))
            if (Text(part["functionResponse"]?["tool_use_id"]) is { } id) pending.Remove(id);
        Begin(message).Messages.Add(message);
    }

    private void Model(JsonObject message)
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
                rows.Add(new(message, "question", index));
                fragment = null;
                continue;
            }
            if (Technical(message, part))
            {
                if (Text(part["functionCall"]?["id"]) is { Length: > 0 } id) pending.Add(id);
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
                Model(message);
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
        Markers();
        if (timing?.Now is not null && ConversationTiming.GetLiveRequestStart(timing) is double live
            && history.Count > 0 && rows.LastOrDefault()?.Messages.Any() != true)
        {
            var previous = history.LastOrDefault(item => Boundary(item) is not null);
            var start = previous is null ? live : Math.Max(live, Time(previous) ?? live);
            var baseline = Time(history[^1]);
            rows.Add(new(history[^1], "live")
            {
                Activity = new JsonObject { ["runtimeOnly"] = true }, RuntimeOnly = true,
                Marker = options.Dividers && (baseline is null || Math.Abs(start - baseline.Value) >= 60000) ? start : null,
            });
        }
        ConversationTiming.Apply(rows, history, Boundary, timing);
        return rows;
    }

    private void Markers()
    {
        if (!options.Dividers) return;
        var indices = history.Select((message, index) => (message, index)).ToDictionary(item => item.message, item => item.index);
        var marked = new HashSet<JsonObject>();
        JsonObject? previous = null;
        var showed = false;
        for (var i = 0; i < rows.Count; i++)
        {
            var row = rows[i];
            var message = row.Message;
            if (row.Reply && i > 0 && rows[i - 1].Activity is not null
                || row.Activity is null && (Text(message["role"]) == "tool" || Retry(message))
                || !marked.Add(message)) continue;
            var index = indices[message];
            var baseline = index > 0 ? Time(history[index - 1]) : null;
            var start = row.InlineTime ?? Number(message["__meta"]?["llmRequestTiming"]?["startedAt"]) ?? Time(message);
            if (requests.For(message) is { } request)
            {
                if (previous is not null && requests.For(previous) == request) start = Time(previous);
                else if (request.Messages.Any(item => item["__meta"]?["llmRequestTiming"] is not null)) start = Start(request);
                else if (message["__meta"]?["llmSegment"] is not null) start = null;
            }
            if (row.Activity is not null)
            {
                if (previous is null) start = row.InlineTime ?? ConversationTiming.GetActivityStart(row.Sources, history);
                else if (Text(message["role"]) == "tool")
                {
                    var executions = Parts(message).Select(part => ConversationTiming.ReadWorkInterval(part["functionResponse"]?["executionTiming"]))
                        .OfType<ConversationWorkInterval>().ToArray();
                    if (executions.Length > 0)
                    {
                        start = executions.Min(span => span.Start);
                        if (Time(previous) is double cut && executions.Any(span => span.Start <= cut && cut <= span.End))
                            start = Math.Max(start.Value, cut);
                    }
                    else if (i + 1 == rows.Count || !rows[i + 1].Reply) start = null;
                }
            }
            if (Boundary(message) is not null || row.Kind == "image") previous = message;
            if (start is not >= 0) continue;
            row.PreviousTime = baseline;
            if (!showed || baseline is null || Math.Abs(start.Value - baseline.Value) >= 60_000) row.Marker = start;
            showed = true;
        }
    }
}
