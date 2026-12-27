using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

internal readonly record struct ConversationWorkInterval(double Start, double End);

internal sealed record ConversationTimingContext
{
    internal JsonObject? RuntimeState { get; init; }
    internal double? BusyStartedAt { get; init; }
    internal double? Now { get; init; }
}

internal static partial class ConversationTiming
{
    private const double MinWaitingGapMs = 2000;
    private const string TaskReminderPrefix = "<foxwarm-system kind=\"task-reminder\"";

    private readonly record struct RightBoundary(double? Time, int Index);

    private sealed class SegmentInfo(
        List<JsonObject> messages,
        Dictionary<string, ConversationWorkInterval> requests,
        Dictionary<string, JsonObject> responses,
        JsonObject? lastModelCall,
        List<ConversationWorkInterval> merged,
        double[] starts
    )
    {
        internal List<JsonObject> Messages { get; } = messages;
        internal Dictionary<string, ConversationWorkInterval> Requests { get; } = requests;
        internal Dictionary<string, JsonObject> Responses { get; } = responses;
        internal JsonObject? LastModelCall { get; } = lastModelCall;
        internal List<ConversationWorkInterval> Merged { get; } = merged;
        internal double[] Starts { get; } = starts;
    }

    private static bool? Bool(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var flag) ? flag : null;

    private static double? Timestamp(JsonNode? node) =>
        Number(node) is double value && double.IsFinite(value) && value > 0 ? value : null;

    private static double? Timestamp(double? value) =>
        value is double number && double.IsFinite(number) && number > 0 ? number : null;

    private static string? RequestId(JsonObject? meta) =>
        Text(meta?["llmRequestId"]) is { Length: > 0 } id ? id : null;

    private static bool Synthetic(JsonObject message) =>
        !string.IsNullOrEmpty(Text((message["__meta"] as JsonObject)?["synthetic"]));

    private static bool IsCommittedRow(JsonObject message)
    {
        var meta = message["__meta"] as JsonObject;
        return Bool(meta?["temporary"]) != true && Bool(meta?["optimistic"]) != true
            && Bool(meta?["queuedPreview"]) != true;
    }

    private static bool IsCompactCompletionMaintenance(JsonObject message)
    {
        if (Text(message["role"]) != "user" || message["parts"] is not JsonArray parts)
            return false;
        var meta = message["__meta"] as JsonObject;
        if (parts.Count == 1 && parts[0] is JsonObject single && single.Count == 1
            && IsCompactCompletedText(single["system"]))
            return true;
        return Bool(meta?["goalReminder"]) == true
            && Text(meta?["goalReminderKind"]) == "compact-completion"
            && parts.Count == 2
            && parts[0] is JsonObject marker && marker.Count == 1
            && parts[1] is JsonObject reminder && reminder.Count == 1
            && IsCompactCompletedText(marker["system"])
            && IsCompactCompletionGoalReminderText(reminder["system"]);
    }

    private static bool IsCompactCompletedText(JsonNode? value)
    {
        if (Text(value) is not string text) return false;
        var marker = text.Trim();
        return SelfClosingSystem().IsMatch(marker)
            && SessionBoundaryKind().IsMatch(marker)
            && CompactCompletedEvent().IsMatch(marker);
    }

    private static bool IsCompactCompletionGoalReminderText(JsonNode? value) =>
        Text(value) is { } text
        && GoalReminder().Match(text) is { Success: true } match
        && match.Groups[1].Value.Trim().Length > 0;

    private static bool IsTaskReminderMessage(JsonObject message)
    {
        if (Text(message["role"]) != "user") return false;
        var meta = message["__meta"] as JsonObject;
        return Bool(meta?["taskReminder"]) == true
            && message["parts"] is JsonArray { Count: 1 } parts
            && parts[0] is JsonObject { Count: 1 } part
            && Text(part["system"]) is { } system
            && system.StartsWith(TaskReminderPrefix, StringComparison.Ordinal)
            && system.Length > TaskReminderPrefix.Length
            && system[TaskReminderPrefix.Length] is ' ' or '>'
            && system.EndsWith("</foxwarm-system>", StringComparison.Ordinal);
    }

    private static string PartMetadataLine(JsonObject part) =>
        Text(part["system"]) is { Length: > 0 } system ? system : Text(part["text"]) ?? "";

    private static bool IsActivityInputTag(JsonObject part)
    {
        var tag = SessionSequenceProjection.ParseWrapper(PartMetadataLine(part));
        if (tag is null) return false;
        if (tag.Tag == "foxwarm-message")
            return tag.Attributes.TryGetValue("type", out var type) && type.Length > 0;
        if (tag.Tag != "foxwarm-system") return false;
        var kind = tag.Attributes.GetValueOrDefault("kind");
        return kind == "external-input"
            || kind == "event"
                && tag.Attributes.TryGetValue("type", out var eventType)
                && eventType.Length > 0;
    }

    private static bool IsSkippedInputSystemTag(JsonObject part) =>
        SessionSequenceProjection.ParseWrapper(PartMetadataLine(part)) is { Tag: "foxwarm-system" } tag
        && tag.Attributes.GetValueOrDefault("kind") is "time" or "goal-reminder" or "session-boundary";

    internal static ConversationWorkInterval? ReadWorkInterval(JsonNode? value)
    {
        if (value is not JsonObject timing) return null;
        var start = Timestamp(timing["startedAt"]);
        var end = Timestamp(timing["completedAt"]);
        return start is double from && end is double to && to >= from
            && Number(timing["durationMs"]) is double duration && double.IsFinite(duration) && duration >= 0
            ? new ConversationWorkInterval(from, to) : null;
    }

    private static bool HeldWithoutRunning(JsonObject? response)
    {
        if (ReadWorkInterval(response?["executionTiming"]) is not null) return false;
        var approval = (response?["__meta"] as JsonObject)?["approval"] as JsonObject;
        return Text(approval?["status"]) != "approved"
            && Timestamp(approval?["requestedAt"]) is not null
            && Timestamp(approval?["decidedAt"]) is not null;
    }

    private static bool Covers(List<ConversationWorkInterval> merged, ConversationWorkInterval? live, double? time)
    {
        if (time is not double value) return false;
        if (live is ConversationWorkInterval span && span.Start <= value && span.End >= value) return true;
        var low = 0;
        var high = merged.Count - 1;
        var found = -1;
        while (low <= high)
        {
            var mid = low + (high - low) / 2;
            if (merged[mid].End >= value) { found = mid; high = mid - 1; }
            else low = mid + 1;
        }
        return found >= 0 && merged[found].Start <= value;
    }

    private static bool HasStartBetween(double[] starts, ConversationWorkInterval? live, double time, double next)
    {
        if (live is ConversationWorkInterval span && span.Start >= time && span.Start < next) return true;
        var low = 0;
        var high = starts.Length;
        while (low < high)
        {
            var mid = low + (high - low) / 2;
            if (starts[mid] < time) low = mid + 1;
            else high = mid;
        }
        return low < starts.Length && starts[low] < next;
    }

    private static (double Busy, double Waiting) Measure(
        List<ConversationWorkInterval> merged,
        ConversationWorkInterval? live,
        IReadOnlyList<ConversationWorkInterval> waits,
        double start,
        double end,
        double? waitingStart = null
    )
    {
        if (end <= start) return (0, 0);
        var intervals = new List<ConversationWorkInterval>();
        var low = 0;
        var high = merged.Count;
        while (low < high)
        {
            var mid = low + (high - low) / 2;
            if (merged[mid].End < start) low = mid + 1;
            else high = mid;
        }
        for (var index = low; index < merged.Count && merged[index].Start < end; index++)
        {
            var from = Math.Max(start, merged[index].Start);
            var to = Math.Min(end, merged[index].End);
            if (to > from) intervals.Add(new ConversationWorkInterval(from, to));
        }
        if (live is ConversationWorkInterval liveSpan)
        {
            var from = Math.Max(start, liveSpan.Start);
            var to = Math.Min(end, liveSpan.End);
            if (to > from) intervals.Add(new ConversationWorkInterval(from, to));
        }
        foreach (var wait in waits)
        {
            var rest = new List<ConversationWorkInterval>(intervals.Count);
            foreach (var span in intervals)
            {
                if (wait.End <= span.Start || wait.Start >= span.End) { rest.Add(span); continue; }
                var left = new ConversationWorkInterval(span.Start, wait.Start);
                var right = new ConversationWorkInterval(wait.End, span.End);
                if (left.End > left.Start) rest.Add(left);
                if (right.End > right.Start) rest.Add(right);
            }
            intervals = rest;
        }
        var floor = waitingStart ?? start;
        double busy = 0;
        double waiting = 0;
        var previousEnd = start;
        foreach (var span in intervals.OrderBy(span => span.Start))
        {
            var gap = span.Start - Math.Max(previousEnd, floor);
            if (gap >= MinWaitingGapMs) waiting += gap;
            busy += Math.Max(0, span.End - Math.Max(span.Start, previousEnd));
            previousEnd = Math.Max(previousEnd, span.End);
        }
        var tailGap = end - Math.Max(previousEnd, floor);
        if (tailGap >= MinWaitingGapMs) waiting += tailGap;
        return (busy, waiting);
    }

    internal static double? GetActivityStart(
        IReadOnlyList<JsonObject> messages,
        IReadOnlyList<JsonObject>? history = null,
        double? liveStart = null
    )
    {
        var requests = new Dictionary<string, ConversationWorkInterval>(StringComparer.Ordinal);
        foreach (var message in history ?? messages)
        {
            if (!IsCommittedRow(message) || Synthetic(message) || IsCompactCompletionMaintenance(message))
                continue;
            if (ReadWorkInterval((message["__meta"] as JsonObject)?["llmRequestTiming"]) is not { } span)
                continue;
            if (RequestId(message["__meta"] as JsonObject) is { } id) requests[id] = span;
        }
        double? inputStart = null;
        foreach (var message in messages)
        {
            var meta = message["__meta"] as JsonObject;
            if (!IsCommittedRow(message) || Synthetic(message) || IsCompactCompletionMaintenance(message))
                continue;
            var role = Text(message["role"]);
            if (role == "user")
            {
                if (Parts(message).Any(IsActivityInputTag) && inputStart is null)
                {
                    inputStart = Timestamp(meta?["timestamp"]);
                    if (inputStart is null) return null;
                }
            }
            else if (role is "model" or "tool")
            {
                if ((Number((meta?["llmSegment"] as JsonObject)?["outputStart"]) ?? 0) > 0)
                    return inputStart;
                var starts = new List<double>();
                if (ReadWorkInterval(meta?["llmRequestTiming"]) is { } direct) starts.Add(direct.Start);
                else if (RequestId(meta) is { } requestId && requests.TryGetValue(requestId, out var inherited))
                    starts.Add(inherited.Start);
                foreach (var part in Parts(message))
                    if (part["functionResponse"] is JsonObject response
                        && ReadWorkInterval(response["executionTiming"]) is { } execution)
                        starts.Add(execution.Start);
                if (starts.Count > 0)
                    return inputStart is double origin ? Math.Min(origin, starts.Min()) : starts.Min();
                if (message["parts"] is JsonArray { Count: > 0 } || RequestId(meta) is not null)
                {
                    if (inputStart is double known) return known;
                    if (liveStart is double live)
                        return (Timestamp(meta?["timestamp"]) ?? double.NegativeInfinity) >= live ? live : null;
                    return null;
                }
            }
        }
        return inputStart ?? liveStart;
    }

    internal static double? GetLiveRequestStart(ConversationTimingContext? context = null) =>
        context is { RuntimeState: JsonObject runtime }
        && Bool(runtime["busy"]) == true
        && Text(runtime["state"]) == "requesting-model"
            ? Timestamp(context.BusyStartedAt) ?? Timestamp(runtime["since"])
            : null;

    internal static void Apply(
        IReadOnlyList<ConversationRow> rows,
        IReadOnlyList<JsonObject> history,
        Func<JsonObject, int?, string?> boundary,
        ConversationTimingContext? context = null
    )
    {
        var count = history.Count;
        var indices = new Dictionary<JsonObject, int>(ReferenceEqualityComparer.Instance);
        var timestamps = new double?[count];
        var committed = new bool[count];
        var timingEvidence = new bool[count];
        var boundaries = new string?[count];
        for (var index = 0; index < count; index++)
        {
            var message = history[index];
            indices[message] = index;
            timestamps[index] = Timestamp((message["__meta"] as JsonObject)?["timestamp"]);
            committed[index] = IsCommittedRow(message);
            timingEvidence[index] = committed[index] && !IsCompactCompletionMaintenance(message);
            boundaries[index] = boundary(message, null);
        }

        Dictionary<JsonObject, int>? metaIndices = null;
        int SourceIndex(JsonObject? message)
        {
            if (message is null) return -1;
            if (indices.TryGetValue(message, out var index)) return index;
            if (message["__meta"] is not JsonObject meta) return -1;
            if (metaIndices is null)
            {
                metaIndices = new(ReferenceEqualityComparer.Instance);
                for (var at = 0; at < count; at++)
                    if (history[at]["__meta"] is JsonObject existing) metaIndices.TryAdd(existing, at);
            }
            return metaIndices.TryGetValue(meta, out var found) ? found : -1;
        }

        var firstIndex = 0;
        foreach (var row in rows)
        {
            if (SourceIndex(row.Message) is var rowIndex && rowIndex >= 0) { firstIndex = rowIndex; break; }
            if (row.Activity is null) continue;
            var messageIndex = row.Messages.Select(SourceIndex).FirstOrDefault(index => index >= 0, -1);
            if (messageIndex >= 0) { firstIndex = messageIndex; break; }
        }

        var runtime = context?.RuntimeState;
        var liveRequestStart = GetLiveRequestStart(context);
        var activeStart = Timestamp(context?.BusyStartedAt) ?? Timestamp(runtime?["since"]);
        JsonObject? openingInput = null;
        if (activeStart is double activeSince)
            for (var index = count - 1; index >= 0; index--)
            {
                if (!committed[index]) continue;
                if ((timestamps[index] ?? double.NegativeInfinity) < activeSince) break;
                openingInput = history[index];
            }
        var liveStart = activeStart;
        if (openingInput is not null && Text(openingInput["role"]) == "user" && activeStart is double started)
            liveStart = Math.Max(started, Timestamp((openingInput["__meta"] as JsonObject)?["timestamp"]) ?? double.NaN);

        var left = new RightBoundary(null, -1);
        for (var index = 0; index < firstIndex && index < count; index++)
            if (committed[index] && !string.IsNullOrEmpty(boundaries[index])) left = new(timestamps[index], index);

        var messages = new List<JsonObject>();
        var spans = new List<ConversationWorkInterval>();
        var requests = new Dictionary<string, ConversationWorkInterval>(StringComparer.Ordinal);
        var responses = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        JsonObject? lastModelCall = null;
        for (var index = 0; index < count; index++)
        {
            if (!timingEvidence[index]) continue;
            var message = history[index];
            messages.Add(message);
            if (Text(message["role"]) == "model" && Parts(message).Any(part => part["functionCall"] is JsonObject))
                lastModelCall = message;
            var meta = message["__meta"] as JsonObject;
            if (ReadWorkInterval(meta?["llmRequestTiming"]) is { } timing)
            {
                spans.Add(timing);
                if (RequestId(meta) is { } requestId) requests[requestId] = timing;
            }
            foreach (var part in Parts(message))
            {
                if (part["functionResponse"] is not JsonObject response) continue;
                if (ReadWorkInterval(response["executionTiming"]) is { } execution) spans.Add(execution);
                if (Text(response["tool_use_id"]) is { Length: > 0 } responseId) responses[responseId] = response;
            }
        }
        var merged = new List<ConversationWorkInterval>();
        foreach (var span in spans.OrderBy(span => span.Start))
            if (merged.Count > 0 && span.Start <= merged[^1].End)
                merged[^1] = new(merged[^1].Start, Math.Max(merged[^1].End, span.End));
            else merged.Add(span);
        var starts = spans.Select(span => span.Start).OrderBy(start => start).ToArray();
        var info = new SegmentInfo(messages, requests, responses, lastModelCall, merged, starts);

        var pending = new List<int>();
        void Close(RightBoundary right, bool isDynamic)
        {
            if (pending.Count == 0) return;
            var timedIndex = pending.FirstOrDefault(index =>
                rows[index].RuntimeOnly
                || rows[index].Messages.Any(message => !IsCompactCompletionMaintenance(message))
                || rows[index].Sources.Any(message => !IsCompactCompletionMaintenance(message)),
                -1
            );
            if (timedIndex < 0) { pending.Clear(); return; }

            var end = right.Time;
            double? start;
            if (left.Index < 0)
            {
                var leading = new List<JsonObject>();
                for (var index = 0; index <= Math.Min(count - 1, right.Index); index++)
                    if (boundaries[index] != "visible" || Text(history[index]["role"]) == "model")
                        leading.Add(history[index]);
                start = GetActivityStart(leading, info.Messages, liveRequestStart);
            }
            else start = left.Time;

            if (start is double startValue && end is double endValue
                && (endValue > startValue || isDynamic && liveRequestStart is not null && endValue == startValue))
            {
                ConversationWorkInterval? live = null;
                if (Bool(runtime?["busy"]) == true
                    && Text(runtime?["state"]) is ("requesting-model" or "running-tool")
                    && liveStart is double liveFrom && context?.Now is double now)
                    live = new(liveFrom, now);

                var toolId = Text((runtime?["tool"] as JsonObject)?["id"]) is { Length: > 0 } id ? id : null;
                JsonObject? activeBatch = live is not null && Text(runtime?["state"]) == "running-tool"
                    && toolId is not null ? info.LastModelCall : null;
                var activeBatchConfirmed = activeBatch is { } batch && toolId is { } confirmedId
                    && Parts(batch).Any(part => part["functionCall"] is JsonObject call && Text(call["id"]) == confirmedId);

                var complete = true;
                var leftMessage = left.Index >= 0 && left.Index < count ? history[left.Index] : null;
                var rangeStart = Math.Max(0, left.Index);
                var rangeEnd = Math.Max(rangeStart, Math.Min(count, right.Index + 1));
                for (var index = rangeStart; index < rangeEnd; index++)
                {
                    if (!timingEvidence[index]) continue;
                    var message = history[index];
                    var time = timestamps[index];
                    var retry = Retry(message);
                    if (retry && ReferenceEquals(message, leftMessage)) continue;
                    var meta = message["__meta"] as JsonObject;
                    var request = ReadWorkInterval(meta?["llmRequestTiming"]);
                    if (request is null && RequestId(meta) is { } requestId
                        && info.Requests.TryGetValue(requestId, out var inherited))
                        request = inherited;
                    var liveCovers = live is ConversationWorkInterval liveSpan && time is double at
                        && liveSpan.Start <= at && liveSpan.End >= at;
                    if (retry && !Covers(info.Merged, live, time)) complete = false;
                    else if (Text(message["role"]) == "model" && !retry && request is null && !liveCovers) complete = false;
                    foreach (var part in Parts(message))
                    {
                        if (part["functionResponse"] is JsonObject result
                            && ReadWorkInterval(result["executionTiming"]) is null
                            && !HeldWithoutRunning(result) && !liveCovers)
                            complete = false;
                        if (part["functionCall"] is not JsonObject call) continue;
                        JsonObject? response = null;
                        if (Text(call["id"]) is { Length: > 0 } callId) info.Responses.TryGetValue(callId, out response);
                        var awaitingReceipt = !liveCovers && response is null && live is ConversationWorkInterval running
                            && activeBatchConfirmed && ReferenceEquals(message, activeBatch)
                            && time is double callTime
                            && Measure(info.Merged, running, [], callTime, Math.Min(running.Start, endValue)).Waiting == 0;
                        if (ReadWorkInterval(response?["executionTiming"]) is null
                            && !HeldWithoutRunning(response) && !liveCovers && !awaitingReceipt)
                            complete = false;
                    }
                }

                var rightMessage = right.Index >= 0 && right.Index < count ? history[right.Index] : null;
                var inputs = new List<int>();
                for (var index = rangeStart; index < rangeEnd; index++)
                {
                    if (!timingEvidence[index]) continue;
                    var message = history[index];
                    if (Text(message["role"]) != "user" || IsTaskReminderMessage(message)) continue;
                    if (boundaries[index] == "visible"
                        && (ReferenceEquals(message, rightMessage)
                            || ConversationActivity.ReceivedSessionCommunication(message) is null))
                        continue;
                    if (Parts(message).Any(IsSkippedInputSystemTag)) continue;
                    inputs.Add(index);
                }
                for (var at = 0; at < inputs.Count; at++)
                {
                    var time = timestamps[inputs[at]];
                    if (time is not double inputTime) { complete = false; continue; }
                    var nextTime = (at + 1 < inputs.Count ? timestamps[inputs[at + 1]] : null) ?? endValue;
                    if (!Covers(info.Merged, live, inputTime)
                        && !HasStartBetween(info.Starts, live, inputTime, nextTime))
                        complete = false;
                }

                var row = rows[timedIndex];
                var waitingStart = Math.Max(startValue, row.Marker ?? startValue);
                var held = new List<ConversationWorkInterval>();
                if (live is ConversationWorkInterval heldSpan && runtime?["approvalWaits"] is JsonArray waits)
                    foreach (var item in waits.OfType<JsonObject>())
                        held.Add(new(Number(item["start"]) ?? double.NaN, Number(item["end"]) ?? heldSpan.End));
                var (busy, waiting) = Measure(info.Merged, live, held, startValue, endValue, waitingStart);
                var activity = row.Activity!;
                activity["workedMs"] = JsonValue.Create(busy);
                activity["waitedMs"] = JsonValue.Create(waiting);
                activity["elapsedMs"] = JsonValue.Create(endValue - startValue);
                activity["complete"] = JsonValue.Create(complete);
                activity["dynamic"] = JsonValue.Create(isDynamic);
                activity["workedShown"] = JsonValue.Create(complete && (busy > 0 || isDynamic && liveRequestStart is not null));
            }
            pending.Clear();
        }

        for (var index = 0; index < rows.Count; index++)
        {
            var row = rows[index];
            if (row.SplitAt is double splitAt)
            {
                var first = SourceIndex(row.Message);
                if (first < 0)
                    foreach (var message in row.Messages)
                        if (SourceIndex(message) is var located && located >= 0) { first = located; break; }
                Close(new(splitAt, first - 1), false);
                left = new(splitAt, first);
            }
            if (row.Activity is not null)
            {
                pending.Add(index);

                var error = row.Messages.FirstOrDefault(message => Retry(message)
                    && Bool((message["__meta"] as JsonObject)?["retry"]?["final"]) == true);
                if (error is not null)
                {
                    var errorIndex = SourceIndex(error);
                    var right = new RightBoundary(Timestamp((error["__meta"] as JsonObject)?["timestamp"]),
                        errorIndex >= 0 ? errorIndex : SourceIndex(row.Message));
                    Close(right, false);
                    left = right;
                }
                continue;
            }

            var messageIndex = SourceIndex(row.Message);
            var meta = row.Message["__meta"] as JsonObject;
            var pendingInput = Text(row.Message["role"]) == "user"
                && Bool(meta?["optimistic"]) == true && Bool(meta?["queuedPreview"]) != true;
            if (messageIndex < 0 || (!IsCommittedRow(row.Message) && !pendingInput)) continue;
            var kind = boundary(row.Message, row.PartIndex);
            if (!string.IsNullOrEmpty(kind) || Retry(row.Message) && Bool(meta?["retry"]?["final"]) == true)
            {
                var right = new RightBoundary(Timestamp(meta?["timestamp"]), messageIndex);
                Close(right, false);
                left = right;
            }
        }

        if (pending.Count > 0)
        {
            JsonObject? last = null;
            for (var index = count - 1; index >= 0; index--)
                if (timingEvidence[index]) { last = history[index]; break; }
            var lastMeta = last?["__meta"] as JsonObject;
            var completedRequest = last is not null && Text(last["role"]) == "model"
                && ReadWorkInterval(lastMeta?["llmRequestTiming"]) is not null
                && Bool((lastMeta?["llmSegment"] as JsonObject)?["complete"]) != false
                && !Parts(last).Any(part => part["functionCall"] is JsonObject);
            var incompleteIdle = Text(runtime?["state"]) == "idle"
                && SessionContinuation.IsIncomplete(history) && !completedRequest;
            var liveEndpoint = Text(runtime?["state"]) == "waiting"
                || (Bool(runtime?["busy"]) == true
                    && Text(runtime?["state"]) is ("requesting-model" or "running-tool"));
            double? end = incompleteIdle ? null
                : liveEndpoint ? context?.Now
                : completedRequest ? Timestamp(lastMeta?["timestamp"]) : null;
            Close(new(end, count - 1), liveEndpoint && end is not null);
        }
    }

    [GeneratedRegex(@"\A<foxwarm-system\b[^>]*\/>\z")]
    private static partial Regex SelfClosingSystem();

    [GeneratedRegex(@"\bkind=(?:""session-boundary""|'session-boundary')")]
    private static partial Regex SessionBoundaryKind();

    [GeneratedRegex(@"\bevent=(?:""compact-completed""|'compact-completed')")]
    private static partial Regex CompactCompletedEvent();

    [GeneratedRegex(@"\A<foxwarm-system kind=""goal-reminder""(?: hint=""[^""]*"")?>\n([\s\S]+)\n</foxwarm-system>\z")]
    private static partial Regex GoalReminder();
}
