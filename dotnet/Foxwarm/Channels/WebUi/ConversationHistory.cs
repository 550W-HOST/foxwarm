using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

internal sealed record ConversationQuery(
    int Limit = 40, string? Before = null, string? After = null, long? Around = null,
    string? Row = null, bool Plain = false)
{
    internal static long? Position(string? key) => key is not null && key.Split(':') is [var seq, var part, var kind, var ordinal]
        && long.TryParse(seq, out var value) && value is > 0 and <= 9007199254740991L
        && int.TryParse(part, out var index) && index >= 0 && int.TryParse(ordinal, out var sub) && sub >= 0
        && kind is "activity" or "user" or "notice" or "text" or "image" or "question" or "communication" or "live" or "detail"
        ? value : null;
}

internal sealed class ConversationHistory(IArchiveSession archive, SessionSnapshot snapshot, TurnFilesReader? files = null)
{
    private readonly WebUiHistorySource source = new(archive, snapshot);
    private readonly long latest = snapshot.NextMessageSeq - 1;
    private readonly HashSet<long> restoreContent = [];
    private readonly Dictionary<long, JsonObject> attachments = [];
    private readonly Dictionary<long, JsonObject> linkBases = [];
    private readonly Dictionary<long, long> turnStarts = [];

    // Only restore content selected for this response. Coalesce nearby parts without
    // bridging a large folded activity or reading through holes in effective membership.
    private Dictionary<long, JsonObject> Originals(IEnumerable<long> sequences, CancellationToken token)
    {
        var wanted = sequences.ToHashSet();
        var result = new Dictionary<long, JsonObject>();
        var keys = wanted.Order().ToArray();
        for (var i = 0; i < keys.Length; i++)
        {
            var first = keys[i];
            while (i + 1 < keys.Length && keys[i + 1] - keys[i] <= 16 && keys[i + 1] - first < 200) i++;
            foreach (var (seq, read) in source.Rows(first, keys[i], false, token))
                if (wanted.Contains(seq)) result[seq] = read();
        }
        return result;
    }

    // Stop only at unambiguous display boundaries, not at a number of source messages.
    // Read through the nearest neighbouring unit too, for attribution, timing and hasMore.
    internal (List<JsonObject> Messages, bool Clipped) Read(long first, long last, bool descending, int boundaries, ConversationOptions options, CancellationToken token)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var standalone = new ConversationActivity([]);
        var haveBoundary = false;
        var hasReceipt = false;
        var calling = false;
        List<JsonObject> messages = [];
        foreach (var (_, read) in source.Rows(first, last, descending, token))
        {
            token.ThrowIfCancellationRequested();
            var raw = read();
            if (ConversationAttachments.Read(raw) is { } receipt) attachments[Seq(raw)] = receipt;
            if (ConversationAttachments.LinkBase(raw) is { } linkBase) linkBases[Seq(raw)] = linkBase;
            if (files is not null && Text(raw["role"]) == "tool" && ConversationFiles.TurnStart(raw) is { } turn) turnStarts[Seq(raw)] = turn;
            var message = ConversationEvidence.Read(raw);
            if (message != raw && Text(message["role"]) == "model" && Parts(message).Any(part =>
                Body(part) || Image(part) || part["functionCall"] is JsonObject call && Question(call)))
                restoreContent.Add(Seq(message));
            messages.Add(message);
            if (Hidden(message)) continue;
            if (Boundary(message))
            {
                // A tool receipt between two visible breaks always owns a displayed
                // activity. Count only this certain extra row, never the three guards.
                if (haveBoundary && hasReceipt && boundaries > 4) boundaries--;
                boundaries--;
                haveBoundary = true;
                hasReceipt = false;
            }
            else if (Text(message["role"]) == "tool") hasReceipt = true;
            // Forwards, the next receipt or answer tells whether the page's last turn goes on.
            calling = ConversationUsage.HasTool(message) || calling && Text(message["role"]) == "model";
            if (boundaries <= 0 && (files is null || descending || Text(message["role"]) == "tool" || !calling && Answer(message))) break;
        }
        if (descending) messages.Reverse();
        return (messages, boundaries <= 0);

        // A fragment of a request still being written, or a retry it goes on after, answers nothing.
        static bool Answer(JsonObject message) => Text(message["role"]) == "model" && !Notice(message)
            && message["__meta"]?["llmSegment"]?["complete"]?.GetValue<bool>() != false
            && (!Retry(message) || message["__meta"]?["retry"]?["final"]?.GetValue<bool>() == true);

        bool Boundary(JsonObject message)
        {
            if (Notice(message)) return true;
            if (Text(message["role"]) == "model")
            {
                // A segmented reply can receive its tools, timing and usage in another
                // fragment. Only count self-contained requests, at most once per ID.
                if (Retry(message) || message["__meta"]?["llmSegment"] is not null) return false;
                var visible = Parts(message).Any(part => Body(part) && (options.Commentary
                    || (Text(part["phase"]) is { Length: > 0 } phase ? phase != "commentary" : !ConversationUsage.HasTool(message))));
                return visible && (Text(message["__meta"]?["llmRequestId"]) is not { Length: > 0 } id || seen.Add(id));
            }
            // A receipt with its own delivery metadata is conclusive. Legacy receipts
            // that need a preceding call are projected later but cannot stop this scan.
            var deliveries = standalone.Communications(message);
            if (deliveries.Any(item => options.Communications || options.Peer is not null && Text(item["peerSessionId"]) == options.Peer)) return true;
            return Text(message["role"]) == "user" && deliveries.All(item => Text(item["direction"]) != "received")
                && Input(message) != "activity";
        }
    }

    internal JsonObject? Page(ConversationQuery query, ConversationOptions options, CancellationToken token = default,
        ConversationTimingContext? timing = null)
    {
        var pivot = ConversationQuery.Position(query.Row ?? query.Before ?? query.After) ?? query.Around ?? latest;
        // Near either end an around page can be filled entirely from the other side.
        // Keep at least one proven display boundary outside each returned edge.
        var count = query.Limit;
        var left = query.Row is not null || query.After is not null ? 3 : count + 3;
        var right = query.Row is not null || query.Before is not null ? 3 : count + 3;
        var (messages, clipped) = Read(1, Math.Min(latest, pivot), true, left, options, token);
        if (pivot < latest) messages.AddRange(Read(pivot + 1, latest, false, right, options, token).Messages);
        long? retry = null;
        foreach (var item in snapshot.History.Reverse())
        {
            var last = item.ToJson();
            if (Effort(last)) continue;
            if (Retry(last)) retry = item.Sequence;
            break;
        }
        var rows = new ConversationProjection(messages, options, retry,
            messages.Count > 0 && Seq(messages[^1]) == latest ? timing : null, clipped).Build(token);
        var page = new JsonObject { ["historyVersion"] = snapshot.HistoryVersion, ["latestSeq"] = latest };
        if (query.Row is not null)
        {
            var activity = rows.Find(row => row.Key == query.Row && row.Activity is not null);
            if (activity is null) return null;
            return Details(page, activity, query, token, timing);
        }
        var anchor = query.Before ?? query.After;
        var index = anchor is not null ? rows.FindIndex(row => row.Key == anchor) : rows.Count;
        if (index < 0) return null;
        if (query.Around is long target)
        {
            index = rows.FindIndex(row => row.First == target && row.Activity is null);
            if (index < 0) index = rows.FindIndex(row => row.Sources.Any(message => Seq(message) == target)
                || row.Requests.Any(request => request.Messages.Any(message => Seq(message) == target)));
            if (index >= 0) page["target"] = rows[index].Key;
            else
            {
                index = rows.FindIndex(row => row.First > target);
                if (index < 0) index = rows.Count;
            }
        }
        var end = query.After is not null ? Math.Min(rows.Count, index + 1 + query.Limit)
            : query.Around is not null ? Math.Min(rows.Count, Math.Max(query.Limit, index + (query.Limit + 1) / 2)) : index;
        var start = query.After is not null ? index + 1 : Math.Max(0, end - query.Limit);
        bool Pair(int at) => at > 0 && at < rows.Count && rows[at - 1].Activity is not null && rows[at].Reply;
        if (query.After is null && Pair(start)) start--;
        if (query.Before is null && Pair(end)) end++;
        var originals = Originals(rows.Skip(start).Take(end - start).Select(row => row.ContentSeq).OfType<long>().Where(restoreContent.Contains), token);
        // Grow one contiguous interval. Around pages start at the target, so even a
        // single oversized reply cannot displace the message the reader asked for.
        var min = start;
        var max = end;
        var center = query.Around is not null ? Math.Clamp(index, min, max) : query.After is not null ? min : max;
        start = end = center;
        var wire = new JsonObject[max - min];
        var size = 0;
        while (start > min || end < max)
        {
            var leftPair = start > min && Pair(start) && start < end;
            var rightPair = end < max && Pair(end) && start < end;
            if (size >= 256 * 1024 && !leftPair && !rightPair) break;
            var takeLeft = end == max || start > min && (leftPair || !rightPair && center - start < end - center);
            var i = takeLeft ? --start : end++;
            var data = rows[i].Wire(rows[i].ContentSeq is long seq ? originals.GetValueOrDefault(seq) : null);
            if (i > 0 && rows[i - 1].First == rows[i].First) data["secondary"] = true;
            if (rows[i].Activity is not null && linkBases.Count > 0 && rows[i].Messages
                .Select(message => linkBases.GetValueOrDefault(Seq(message))).LastOrDefault(value => value is not null) is { } linkBase)
                data["linkBase"] = linkBase.DeepClone();
            if (rows[i].Activity is not null && attachments.Count > 0)
            {
                var items = rows[i].Messages.Select(message => attachments.GetValueOrDefault(Seq(message))).OfType<JsonObject>().ToArray();
                if (items.Length > 0) data["attachments"] = new JsonArray(items.Select(item => item.DeepClone()).ToArray());
            }
            size += Encoding.UTF8.GetByteCount(data.ToJsonString());
            wire[i - min] = data;
        }
        if (files is not null)
        {
            var turns = ConversationFiles.Rows(rows, turnStarts, timing?.TurnStart, timing?.RuntimeState?["busy"]?.GetValue<bool>() == true)
                .Where(turn => turn.Index >= start && turn.Index < end).ToArray();
            var changed = turns.Length > 0 ? files(turns.Select(turn => (turn.First, turn.Last)).ToArray()) : [];
            for (var i = 0; i < changed.Count; i++)
                if (changed[i] is { } value) rows[turns[i].Index].Activity!["files"] = value;
        }
        page["rows"] = new JsonArray(wire[(start - min)..(end - min)]);
        Cursors(page, start, end, rows.Count, i => rows[i].Key);
        return page;
    }

    private JsonObject? Details(JsonObject page, ConversationRow row, ConversationQuery query, CancellationToken token, ConversationTimingContext? timing)
    {
        var messages = row.Messages;
        string Key(int i) => $"{Seq(messages[i])}:0:detail:0";
        var anchor = query.Before ?? query.After;
        var index = anchor is null ? -1 : messages.FindIndex(message => Seq(message) == ConversationQuery.Position(anchor));
        if (anchor is not null && (index < 0 || Key(index) != anchor)) return null;
        var start = query.After is not null ? index + 1 : 0;
        var end = query.Before is not null ? index : messages.Count;
        if (query.Around is long target)
        {
            var position = messages.FindIndex(message => Seq(message) == target);
            if (position < 0) return null;
            // Start at the target (or its call) so an oversized earlier fragment
            // cannot consume the entire budget before the requested message.
            start = position > 0 && Text(messages[position]["role"]) == "tool"
                && Parts(messages[position - 1]).Any(part => part["functionCall"] is not null) ? position - 1 : position;
        }
        var backwards = query.Before is not null || anchor is null && query.Around is null && row.Activity?["dynamic"]?.GetValue<bool>() == true;
        var size = 0;
        var batch = new List<JsonObject>();
        var first = backwards ? Math.Max(start, end - query.Limit - 1) : start;
        var last = backwards ? end : Math.Min(end, start + query.Limit + 1);
        // A call may have been disclosed before its receipt existed. Reproject just
        // that pair for a Simple-mode update, keyed by the original step.
        var updateCall = query.Plain && query.After is not null && index >= 0 && start < messages.Count
            && Text(messages[start]["role"]) == "tool" && Parts(messages[index]).Any(part => part["functionCall"] is not null);
        if (updateCall) first = index;
        var originals = Originals(messages.Skip(first).Take(last - first).Select(Seq), token);
        for (var i = backwards ? end - 1 : start; i >= start && i < end; i += backwards ? -1 : 1)
        {
            if (batch.Count >= query.Limit || size >= 512 * 1024)
            {
                var next = backwards ? i + 1 : i;
                if (next <= 0 || next >= messages.Count || Text(messages[next]["role"]) != "tool"
                    || !Parts(messages[next - 1]).Any(part => part["functionCall"] is not null))
                {
                    if (backwards) start = next;
                    else end = next;
                    break;
                }
            }
            var fragment = row.Detail(originals[Seq(messages[i])]);
            size += Encoding.UTF8.GetByteCount(fragment.ToJsonString());
            batch.Add(fragment);
        }
        if (backwards) batch.Reverse();
        page["row"] = row.Key;
        page["throughSeq"] = row.Last;
        if (start < end) page["through"] = Key(end - 1);
        if (query.Plain)
        {
            if (updateCall) batch.Insert(0, row.Detail(originals[Seq(messages[index])]));
            page["steps"] = ConversationSteps.Project(batch, timing?.RuntimeState?["busy"]?.GetValue<bool>() == true && row.Last == latest);
        }
        else page["messages"] = new JsonArray(batch.ToArray());
        Cursors(page, start, end, messages.Count, Key);
        return page;
    }

    private static void Cursors(JsonObject page, int start, int end, int count, Func<int, string> key)
    {
        page["hasEarlier"] = start > 0;
        page["hasLater"] = end < count;
        if (start >= end) return;
        if (start > 0) page["prev"] = key(start);
        if (end < count) page["next"] = key(end - 1);
    }

    internal void ProjectImages(JsonObject page, string id)
    {
        if (page["messages"] is JsonArray messages)
            foreach (var message in messages.OfType<JsonObject>()) Project(message);
        if (page["rows"] is JsonArray rows)
            foreach (var row in rows.OfType<JsonObject>())
            {
                if (row["message"] is JsonObject message) Project(message);
                if (row["attachments"] is JsonArray items)
                    foreach (var item in items.OfType<JsonObject>()) Project(item);
                if (row["activity"]?["preview"]?["message"] is JsonObject preview) Project(preview);
            }
        void Project(JsonObject message) => WebUiSessionImages.ProjectMessage(message, id, !source.Active(Seq(message)));
    }
}
