using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

internal sealed record ConversationQuery(
    int Limit = 40, string? Before = null, string? After = null, long? Around = null,
    string? Row = null)
{
    internal static long? Position(string? key) => key is not null && key.Split(':') is [var seq, var part, var kind, var ordinal]
        && long.TryParse(seq, out var value) && value is > 0 and <= 9007199254740991L
        && int.TryParse(part, out var index) && index >= 0 && int.TryParse(ordinal, out var sub) && sub >= 0
        && kind is "activity" or "user" or "notice" or "text" or "image" or "question" or "communication" or "detail"
        ? value : null;
}

internal sealed class ConversationHistory(IArchiveSession archive, SessionSnapshot snapshot)
{
    private readonly WebUiHistorySource source = new(archive, snapshot);
    private readonly long latest = snapshot.NextMessageSeq - 1;
    private readonly HashSet<long> restoreContent = [];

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
    private List<JsonObject> Read(long first, long last, bool descending, int boundaries, CancellationToken token)
    {
        List<JsonObject> messages = [];
        foreach (var (_, read) in source.Rows(first, last, descending, token))
        {
            token.ThrowIfCancellationRequested();
            var raw = read();
            var message = ConversationEvidence.Read(raw);
            if (message != raw && Text(message["role"]) == "model" && Parts(message).Any(part =>
                Body(part) || Image(part) || part["functionCall"] is JsonObject call && Question(call)))
                restoreContent.Add(Seq(message));
            messages.Add(message);
            if (Hidden(message)) continue;
            var role = Text(message["role"]);
            if (role == "user" && Input(message) == "user" && ConversationActivity.ReceivedSessionCommunication(message) is null
                || role == "model" && !Retry(message) && message["__meta"]?["llmSegment"] is null
                    && Parts(message).All(Body) && Parts(message).Any(part => Text(part["phase"]) != "commentary" && part["functionCall"] is null))
            {
                if (--boundaries == 0) break;
            }
        }
        if (descending) messages.Reverse();
        return messages;
    }

    internal JsonObject? Page(ConversationQuery query, ConversationOptions options, CancellationToken token = default,
        ConversationTimingContext? timing = null)
    {
        var pivot = ConversationQuery.Position(query.Row ?? query.Before ?? query.After) ?? query.Around ?? latest;
        var count = query.Around is null ? query.Limit : (query.Limit + 1) / 2;
        var left = query.Row is not null || query.After is not null ? 3 : count + 3;
        var right = query.Row is not null || query.Before is not null ? 3 : count + 3;
        var messages = Read(1, Math.Min(latest, pivot), true, left, token);
        if (pivot < latest) messages.AddRange(Read(pivot + 1, latest, false, right, token));
        long? retry = null;
        foreach (var item in snapshot.History.Reverse())
        {
            var last = item.ToJson();
            if (Effort(last)) continue;
            if (Retry(last)) retry = item.Sequence;
            break;
        }
        var rows = new ConversationProjection(messages, options, retry,
            messages.Count > 0 && Seq(messages[^1]) == latest ? timing : null).Build(token);
        var page = new JsonObject { ["historyVersion"] = snapshot.HistoryVersion, ["latestSeq"] = latest };
        if (query.Row is not null)
        {
            var activity = rows.Find(row => row.Key == query.Row && row.Activity is not null);
            if (activity is null) return null;
            return Details(page, activity, query, token);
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
        var wire = new List<JsonObject>();
        var size = 0;
        var backwards = query.After is null && query.Around is null;
        for (var i = backwards ? end - 1 : start; i >= start && i < end; i += backwards ? -1 : 1)
        {
            if (size >= 256 * 1024 && query.Around is null && !Pair(backwards ? i + 1 : i))
            {
                if (backwards) start = i + 1;
                else end = i;
                break;
            }
            var data = rows[i].Wire(rows[i].ContentSeq is long seq ? originals.GetValueOrDefault(seq) : null);
            size += Encoding.UTF8.GetByteCount(data.ToJsonString());
            wire.Add(data);
        }
        if (backwards) wire.Reverse();
        page["rows"] = new JsonArray(wire.ToArray());
        Cursors(page, start, end, rows.Count, i => rows[i].Key);
        return page;
    }

    private JsonObject? Details(JsonObject page, ConversationRow row, ConversationQuery query, CancellationToken token)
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
            start = Math.Max(0, position - query.Limit / 2);
        }
        var backwards = query.Before is not null || anchor is null && query.Around is null && row.Activity?["dynamic"]?.GetValue<bool>() == true;
        var size = 0;
        var batch = new List<JsonObject>();
        var first = backwards ? Math.Max(start, end - query.Limit - 1) : start;
        var last = backwards ? end : Math.Min(end, start + query.Limit + 1);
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
        page["messages"] = new JsonArray(batch.ToArray());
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
                if (row["activity"]?["preview"]?["message"] is JsonObject preview) Project(preview);
            }
        void Project(JsonObject message) => WebUiSessionImages.ProjectMessage(message, id, !source.Active(Seq(message)));
    }
}
