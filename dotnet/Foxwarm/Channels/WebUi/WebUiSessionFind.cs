using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

/// <summary>
/// Find in Chat over a whole Session: a literal, case-insensitive scan of the messages its Chat
/// can show, newest first. Those are the current context's rows and the originals under its
/// CTX-BLOCKs; cleared or deleted history belongs to neither. It keeps no index: each request
/// examines a bounded number of messages and names where the next one continues. The answer
/// holds sequences only, never text.
/// </summary>
internal static partial class WebUiSessionFind
{
    internal const int MaxQueryLength = 500;

    /// <summary>Messages one request examines.</summary>
    internal const int ScanLimit = 2000;

    private const int PageSize = 200;

    /// <summary>Matches one request returns.</summary>
    internal const int MatchLimit = 500;

    internal static JsonObject Find(
        IArchiveSession archive,
        SessionSnapshot snapshot,
        string query,
        bool conversation,
        long? before,
        CancellationToken token,
        int scanLimit = ScanLimit,
        int matchLimit = MatchLimit
    )
    {
        var last = Math.Min(snapshot.NextMessageSeq, before ?? long.MaxValue) - 1;
        var matches = new JsonArray();
        var examined = 0;
        long? cursor = null;
        long? next = null;
        foreach (var (seq, read) in Rows(archive, snapshot, last, token))
        {
            if (examined == scanLimit || matches.Count == matchLimit)
            {
                next = cursor;
                break;
            }
            token.ThrowIfCancellationRequested();
            examined++;
            cursor = seq;
            if (Matches(seq, read(), query, conversation))
                matches.Add((JsonNode)seq);
        }
        return new JsonObject
        {
            ["matches"] = matches,
            ["examined"] = examined,
            ["nextBeforeSeq"] = next,
        };
    }

    // The Chat's rows through `last`, newest first. The current context owns its rows' content
    // (a pruned result stays pruned); the Archive supplies the older originals.
    private static IEnumerable<(long Seq, Func<JsonObject> Read)> Rows(
        IArchiveSession archive,
        SessionSnapshot snapshot,
        long last,
        CancellationToken token
    )
    {
        var active = snapshot
            .History.Where(row => row.Sequence is not null && !IsBlock(row))
            .DistinctBy(row => row.Sequence)
            .ToDictionary(row => row.Sequence!.Value);
        var older = ExternalRuntimeState.IsExternal(snapshot.AuthorityEnvelope)
            ? AcpHistory
                .Read(snapshot.AuthorityEnvelope)
                .Page(archive, 1, last, descending: true)
            : Covered(archive, snapshot, last, token);
        using var archived = older.Where(row => !active.ContainsKey(row.Seq)).GetEnumerator();
        var more = archived.MoveNext();
        foreach (var row in active.Values.OrderByDescending(row => row.Sequence))
        {
            var seq = row.Sequence!.Value;
            if (seq > last)
                continue;
            for (; more && archived.Current.Seq > seq; more = archived.MoveNext())
                yield return Archived(archived.Current);
            yield return (seq, row.ToJson);
        }
        for (; more; more = archived.MoveNext())
            yield return Archived(archived.Current);

        static (long, Func<JsonObject>) Archived(ArchiveMessageRecord record) =>
            (record.Seq, () => record.Message);
    }

    private static bool IsBlock(HistoryMessage row) => Block(row) is not null;

    private static JsonElement? Block(HistoryMessage row) =>
        row.Data.TryGetProperty("__meta", out var meta)
        && meta.ValueKind == JsonValueKind.Object
        && meta.TryGetProperty("contextBlock", out var block)
        && block.ValueKind == JsonValueKind.Object
            ? block
            : null;

    private static IEnumerable<ArchiveMessageRecord> Covered(
        IArchiveSession archive,
        SessionSnapshot snapshot,
        long last,
        CancellationToken token
    )
    {
        foreach (var (first, end) in CoveredRanges(archive, snapshot))
        {
            // An exact sequence range reads through the primary key on both stores, so a page costs
            // the same however long the Session is.
            for (var upper = Math.Min(end, last); upper >= first; upper -= PageSize)
            {
                token.ThrowIfCancellationRequested();
                var rows = archive.ReadEffectiveMessagesRange(
                    Math.Max(first, upper - PageSize + 1),
                    upper
                );
                foreach (var row in rows.Reverse())
                    yield return row;
            }
        }
    }

    // Only a block over messages proves membership: the span of a block over blocks can hold
    // gaps, so it resolves to the message blocks below it. Disjoint, newest first.
    private static List<(long First, long Last)> CoveredRanges(
        IArchiveSession archive,
        SessionSnapshot snapshot
    )
    {
        var pending = new Stack<long>(
            snapshot
                .History.Select(Block)
                .Where(block => block is not null)
                .Select(block => HistoryMessage.Integer(block!.Value.GetProperty("id")) ?? 0)
        );
        if (pending.Count == 0)
            return [];
        var blocks = archive.EffectiveBlockTopology().DistinctBy(row => row.Id).ToDictionary(row => row.Id);
        var seen = new HashSet<long>();
        var ranges = new List<(long First, long Last)>();
        while (pending.TryPop(out var id))
        {
            if (!seen.Add(id) || !blocks.TryGetValue(id, out var block))
                continue;
            if (block.Kind != "block")
                ranges.Add((block.RawFirst, block.RawLast));
            else if (block.Children.Length > 0)
                foreach (var child in block.Children)
                    pending.Push(child);
            else
                foreach (var child in blocks.Keys.Where(key => key >= block.First && key <= block.Last))
                    pending.Push(child);
        }
        var merged = new List<(long First, long Last)>();
        foreach (var range in ranges.OrderByDescending(range => range.Last))
            if (merged.Count > 0 && range.Last >= merged[^1].First - 1)
                merged[^1] = (Math.Min(merged[^1].First, range.First), merged[^1].Last);
            else
                merged.Add(range);
        return merged;
    }

    internal static bool Matches(long seq, JsonObject message, string query, bool conversation) =>
        Texts(seq, message, conversation)
            .Any(text =>
                text.Contains(query, StringComparison.OrdinalIgnoreCase)
                // The reader sees rendered text, so **bold** words match without their marks.
                || text.AsSpan().IndexOfAny('*', '`', '~') >= 0
                    && Mark()
                        .Replace(text, "")
                        .Contains(query, StringComparison.OrdinalIgnoreCase)
            );

    // Conversation shows what people, other Sessions and the assistant wrote; the technical
    // views add reasoning, tool calls and results, and runtime notices. Metadata (senders,
    // encrypted reasoning, usage) is never text.
    private static IEnumerable<string> Texts(long seq, JsonObject message, bool conversation)
    {
        var role = SessionWait.Text(message["role"]);
        if (conversation && role != "model" && (role != "user" || WebUiTurnIndex.Kind(seq, message) is null))
            yield break;
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
        {
            if (SessionWait.Text(part["system"]) is { } system)
                yield return Framing().Replace(system, "");
            if (SessionWait.Text(part["text"]) is { } text)
                yield return role == "user" ? Framing().Replace(text, "") : text;
            if (part["functionCall"] is JsonObject call)
                foreach (var value in Call(call, conversation))
                    yield return value;
            if (conversation)
                continue;
            if (SessionWait.Text(part["thinking"]) is { } thinking)
                yield return thinking;
            else if (part["providerMeta"]?["thinkingSummaries"] is JsonArray summaries)
                foreach (var summary in summaries)
                    if (SessionWait.Text(summary) is { } value)
                        yield return value;
            if (part["functionResponse"] is JsonObject response)
                foreach (var value in Values(response["response"]))
                    yield return value;
        }
    }

    // Conversation shows only the message a call sent to another Session.
    private static IEnumerable<string> Call(JsonObject call, bool conversation)
    {
        if (conversation)
            return
                SessionWait.Text(call["name"])?.Split('.', 2)[^1] is "send_to_session" or "create_child_session"
                && SessionWait.Text((call["args"] as JsonObject)?["message"]) is { } sent
                ? [sent]
                : [];
        return
            call.ContainsKey("argsParseError") && SessionWait.Text(call["rawArgsText"]) is { } raw
            ? [raw]
            : Values(call["args"]);
    }

    // The strings and numbers in a value; its field names aren't content.
    private static IEnumerable<string> Values(JsonNode? node) =>
        node switch
        {
            JsonObject value => value
                .Where(pair => pair.Key is not ("__meta" or "inlineData" or "toolScriptSubCalls"))
                .SelectMany(pair => Values(pair.Value)),
            JsonArray items => items.SelectMany(Values),
            JsonValue scalar => scalar.TryGetValue<string>(out var text)
                ? [Ansi().Replace(text, "")]
                : [scalar.ToJsonString()],
            _ => [],
        };

    [GeneratedRegex(@"</?(?:foxwarm-(?:system|message|metadata)|quote|pasted-text)\b[^>]*>", RegexOptions.IgnoreCase)]
    private static partial Regex Framing();

    [GeneratedRegex(@"\*+|`+|~~")]
    private static partial Regex Mark();

    [GeneratedRegex("\x1b\\[[0-9;]+m")]
    private static partial Regex Ansi();
}
