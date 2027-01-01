using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// The external agent owns its context. Only the submitted prefix of Foxwarm's transcript can
// leave active history. Keep its exact membership here; Clear and selective deletion leave the
// immutable Archive intact. A normal conversation has just one range regardless of its length.
internal sealed class AcpHistory
{
    internal const string Key = "acpHistory";
    internal const int Recent = 200;
    internal const int RollAt = Recent + 32;

    private sealed record Range(long First, long Last, int Count, bool Clean, bool Pruned);

    private readonly List<Range> ranges = [];
    internal int Count => ranges.Sum(range => range.Count);
    internal IEnumerable<(long First, long Last)> Ranges => ranges.Select(range => (range.First, range.Last));
    internal long? First => ranges.FirstOrDefault()?.First;

    internal static AcpHistory Read(JsonObject envelope, double? nextSeq = null)
    {
        var result = new AcpHistory();
        if (!envelope.ContainsKey(Key))
            return result;
        if (envelope[Key] is not JsonObject prefix || !ExternalRuntimeState.IsExternal(envelope))
            throw Invalid();
        // A pre-window Main preserves unknown envelope fields, even across Clear. Clear always
        // rotates this key. Discard the obsolete prefix before any reader can see it.
        if (
            SessionWait.Text(prefix["promptCacheKey"])
            != SessionWait.Text(envelope["promptCacheKey"])
        )
            return result;
        if (prefix["ranges"] is not JsonArray rows)
            throw Invalid();
        long previous = 0;
        foreach (var row in rows)
        {
            if (row is not JsonObject value)
                throw Invalid();
            var first = Integer(value["first"]);
            var last = Integer(value["last"]);
            var size = Integer(value["count"]);
            var clean = value["clean"]?.GetValue<bool>() ?? false;
            if (
                first <= previous
                || last < first
                || size > last - first + 1
                || !clean && size != last - first + 1
                || last >= nextSeq
            )
                throw Invalid();
            result.ranges.Add(
                new(
                    first,
                    last,
                    checked((int)size),
                    clean,
                    value["pruned"]?.GetValue<bool>() ?? false
                )
            );
            previous = last;
        }
        return result;
    }

    private static long Integer(JsonNode? node) =>
        SessionWait.Number(node) is double value
        && value is > 0 and <= 9007199254740991
        && value == Math.Truncate(value)
            ? (long)value
            : throw Invalid();

    private static InvalidDataException Invalid() =>
        SessionAuthorityErrors.Invalid("Invalid ACP history ranges.", Key);

    internal void Write(JsonObject envelope)
    {
        if (ranges.Count == 0)
        {
            envelope.Remove(Key);
            return;
        }
        var rows = new JsonArray();
        foreach (var range in ranges)
        {
            var row = new JsonObject
            {
                ["first"] = range.First,
                ["last"] = range.Last,
                ["count"] = range.Count,
            };
            if (range.Clean)
                row["clean"] = true;
            if (range.Pruned)
                row["pruned"] = true;
            rows.Add(row);
        }
        envelope[Key] = new JsonObject
        {
            ["promptCacheKey"] = envelope["promptCacheKey"]?.DeepClone(),
            ["ranges"] = rows,
        };
    }

    internal static void Publish(JsonObject envelope, SessionState state)
    {
        if (envelope[Key] is { } prefix)
            state.AuthorityEnvelope[Key] = prefix.DeepClone();
        else
            state.AuthorityEnvelope.Remove(Key);
    }

    // Native summaries have no message seq. Keep them and their preserved overrides in place;
    // only the raw suffix after them slides into the verified Archive ranges.
    internal static int Anchored(SessionHistory history)
    {
        for (var i = history.Count - 1; i >= 0; i--)
            if (history[i].Data.TryGetProperty("__meta", out var meta)
                && (meta.TryGetProperty("contextBlock", out _) || meta.TryGetProperty("preservedFromBlockId", out _)))
                return i + 1;
        return 0;
    }

    internal static IEnumerable<HistoryMessage> Transcript(SessionSnapshot snapshot, IArchiveSession archive)
    {
        var prefix = Read(snapshot.AuthorityEnvelope);
        if (prefix.Count == 0)
            return snapshot.History;
        var anchor = Anchored(snapshot.History);
        return snapshot.History.Take(anchor)
            .Concat(prefix.Page(archive, 1, snapshot.NextMessageSeq - 1, false)
                .Select(row => HistoryMessage.FromJson(row.Message)))
            .Concat(snapshot.History.Skip(anchor));
    }

    // Called in the save lane, outside the short state gate. Check only outgoing rows, in
    // batches: a legacy authority may have been edited or have no matching Archive row. Never
    // retire a row unless paging will reproduce its current content. New rows of this operation
    // have no Archive receipt yet and cannot be part of this cut.
    internal static SessionSnapshot Roll(
        SessionSnapshot snapshot,
        IArchiveSession archive,
        int committed,
        double submitted
    )
    {
        var history = snapshot.History;
        // A checkpoint save can still fail after publication, before the driver submits the
        // prompt and adopts the new frontier. That save cannot retire its own input.
        var frontier = Math.Min(
            submitted,
            SessionWait.Number(
                snapshot.AuthorityEnvelope["externalRuntime"]?["submittedThroughSeq"]
            ) ?? 0
        );
        var stop = Math.Min(history.Count - Recent, committed);
        var prefix = Read(snapshot.AuthorityEnvelope);
        var anchor = Anchored(history);
        if (history.Count - anchor < RollAt)
            return snapshot;
        var index = anchor;
        while (index < stop && history[index].Sequence is long first)
        {
            if (history[index].Role == "user" && first > frontier)
                break;
            // Inspect at most a page, including small gaps left by clear-reasoning. A gap may
            // join a clean range only when its actual original projects to no content.
            var previous = prefix.ranges.LastOrDefault();
            var start =
                previous is { Clean: true } && first - previous.Last is > 1 and <= 100
                    ? previous.Last + 1
                    : first;
            var last = Math.Min(start + 99, history[stop - 1].Sequence ?? first);
            var rows = archive.ReadEffectiveMessagesPage(start, last, 100);
            var before = index;
            foreach (var row in rows)
            {
                if (index == stop || history[index].Sequence is not long seq)
                    break;
                if (row.Seq < seq)
                {
                    if (
                        prefix.ranges.LastOrDefault() is { Clean: true } range
                        && range.Last + 1 == row.Seq
                        && SessionReasoningCleaner.Clear(row.Message, out _)
                        && SessionReasoningCleaner.IsEmptyAfterClear(row.Message)
                    )
                        prefix.ranges[^1] = range with { Last = row.Seq };
                    continue;
                }
                if (
                    row.Seq != seq
                    || history[index].Role == "user" && seq > frontier
                    || !prefix.Add(row, history[index])
                )
                    break;
                index++;
            }
            if (index == before || index < stop && history[index].Sequence <= last)
                break;
        }
        // ACP commits a call and its result in separate saves. The window can never start
        // between them, even at the first unverifiable legacy row.
        if (index > anchor && history[index].Role == "tool")
        {
            prefix.Delete(archive, 1, newest: true);
            index--;
        }
        if (index == anchor)
            return snapshot;
        var tail = SessionHistory.FromMessages(history.Take(anchor).Concat(history.Skip(index)));
        prefix.Write(snapshot.AuthorityEnvelope);
        if (
            SessionWait.Number(snapshot.AuthorityEnvelope["vectorIndexPosition"]) is double position
        )
            snapshot.AuthorityEnvelope["vectorIndexPosition"] = Math.Max(0, position - (index - anchor));
        snapshot.Meta["messageCount"] = tail.Count;
        return snapshot with { History = tail };
    }

    private bool Add(ArchiveMessageRecord record, HistoryMessage active)
    {
        var last = ranges.LastOrDefault();
        if (last is not null && last.Last >= record.Seq)
            return false;
        var original = record.Message;
        var message = active.ToJson();
        // A legacy clear can leave alternating plain and absent reasoning-only rows. A plain
        // row after a gap can start a clean range; later empty projections then coalesce.
        var clean =
            last is not null
            && (last.Clean || last.Last + 1 < record.Seq)
            && !SessionReasoningCleaner.Clear(active.ToJson(), out _);
        var pruned = last?.Pruned == true && active.Role != "tool";
        if (!JsonNode.DeepEquals(original, message))
        {
            // Audio budget markers are request-only. The clip and its display do not change.
            if (message["parts"] is JsonArray parts && original["parts"] is JsonArray raw)
                for (var i = 0; i < Math.Min(parts.Count, raw.Count); i++)
                    if (
                        parts[i]?["audioRef"] is JsonObject audio
                        && SessionWait.Text(audio["omitted"]) == Images.AudioBudget.Marker
                        && raw[i]?["audioRef"]?["omitted"] is null
                    )
                        audio.Remove("omitted");
            if (!JsonNode.DeepEquals(original, message))
            {
                clean = SessionReasoningCleaner.Clear(original, out _);
                pruned = active.Role == "tool" && Prune(original, record.Seq);
                if (!JsonNode.DeepEquals(original, message))
                    return false;
            }
        }
        if (
            last is not null
            && last.Last + 1 == record.Seq
            && last.Clean == clean
            && last.Pruned == pruned
        )
            ranges[^1] = last with { Last = record.Seq, Count = last.Count + 1 };
        else
            ranges.Add(new(record.Seq, record.Seq, 1, clean, pruned));
        return true;
    }

    private static bool Prune(JsonObject message, long seq)
    {
        if (message["parts"] is not JsonArray parts)
            return false;
        var changed = false;
        for (var i = 0; i < parts.Count; i++)
            if (parts[i] is JsonObject part && SessionCompactor.PrunePart(part, seq) is { } pruned)
            {
                parts[i] = pruned;
                changed = true;
            }
        return changed;
    }

    internal bool Contains(long seq) =>
        ranges.Any(range => range.First <= seq && seq <= range.Last);

    internal IEnumerable<ArchiveMessageRecord> Page(
        IArchiveSession archive,
        long first,
        long last,
        bool descending
    )
    {
        foreach (var range in descending ? ranges.AsEnumerable().Reverse() : ranges)
        foreach (var row in Rows(archive, range, first, last, descending))
            yield return row;
    }

    private static IEnumerable<ArchiveMessageRecord> Rows(
        IArchiveSession archive,
        Range range,
        long first = 1,
        long last = long.MaxValue,
        bool descending = false
    )
    {
        first = Math.Max(first, range.First);
        last = Math.Min(last, range.Last);
        while (first <= last)
        {
            var rows = archive.ReadEffectiveMessagesPage(first, last, 100, descending);
            if (rows.Count != Math.Min(100, last - first + 1))
                throw new InvalidDataException("Missing ACP history in Archive.");
            foreach (var row in rows)
            {
                if (
                    range.Clean
                    && SessionReasoningCleaner.Clear(row.Message, out _)
                    && SessionReasoningCleaner.IsEmptyAfterClear(row.Message)
                )
                    continue;
                if (range.Pruned && row.Role == "tool")
                    Prune(row.Message, row.Seq);
                yield return row;
            }
            if (descending)
                last = rows[^1].Seq - 1;
            else
                first = rows[^1].Seq + 1;
        }
    }

    // Whole ranges cost no reads. Only a partial deletion in a range with dropped reasoning-only
    // rows needs to locate its new edge by visible rank.
    internal void Delete(IArchiveSession archive, int count, bool newest)
    {
        while (count > 0)
        {
            var index = newest ? ranges.Count - 1 : 0;
            var range = ranges[index];
            if (count >= range.Count)
            {
                count -= range.Count;
                ranges.RemoveAt(index);
                continue;
            }
            var edge =
                range.Count == range.Last - range.First + 1
                    ? newest
                        ? range.Last - count
                        : range.First + count
                    : Rows(archive, range, descending: newest).Skip(count).First().Seq;
            ranges[index] = range with
            {
                First = newest ? range.First : edge,
                Last = newest ? edge : range.Last,
                Count = range.Count - count,
            };
            break;
        }
    }

    internal void ClearReasoning(
        IArchiveSession archive,
        ref int messages,
        ref int items,
        ref int dropped
    )
    {
        for (var index = ranges.Count - 1; index >= 0; index--)
        {
            var range = ranges[index];
            if (range.Clean)
                continue;
            var remaining = range.Count;
            foreach (var row in Rows(archive, range))
            {
                if (!SessionReasoningCleaner.Clear(row.Message, out var removed))
                    continue;
                messages++;
                items += removed;
                if (SessionReasoningCleaner.IsEmptyAfterClear(row.Message))
                {
                    remaining--;
                    dropped++;
                }
            }
            if (remaining == 0)
                ranges.RemoveAt(index);
            else
                ranges[index] = range with { Clean = true, Count = remaining };
        }
    }
}
