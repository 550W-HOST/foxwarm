using System.Text.Json;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

/// <summary>
/// The sequences deleted from this conversation, as ranges. A context block records a span, so a
/// block made after a deletion can bridge the gap it left; Conversation reads skip these instead
/// of showing the Archive's originals again. Only what nothing represented any more after the
/// deletion is here. It is display state: no request or compaction reads it, and Clear empties it.
/// </summary>
internal sealed class DeletedHistory
{
    internal const string Key = "deletedRanges";

    // Editor-bound Sessions kept a list of single sequences here before every Session had ranges.
    private const string LegacyBinding = "acpBinding", LegacyKey = "deletedSeqs";

    // Ordered and disjoint.
    private List<(long First, long Last)> ranges = [];

    internal bool Contains(long seq)
    {
        int low = 0, high = ranges.Count - 1;
        while (low <= high)
        {
            var middle = (low + high) / 2;
            if (seq < ranges[middle].First)
                high = middle - 1;
            else if (seq > ranges[middle].Last)
                low = middle + 1;
            else
                return true;
        }
        return false;
    }

    internal static DeletedHistory Read(JsonObject? envelope)
    {
        var rows = (envelope?[Key] as JsonArray ?? []).OfType<JsonArray>()
            .Select(row => (row[0]!.GetValue<long>(), row[1]!.GetValue<long>()));
        var legacy = (envelope?[LegacyBinding]?[LegacyKey] as JsonArray ?? [])
            .Select(seq => (seq!.GetValue<long>(), seq.GetValue<long>()));
        return new() { ranges = HistoryMembership.Union(rows.Concat(legacy)) };
    }

    internal void Write(JsonObject envelope)
    {
        (envelope[LegacyBinding] as JsonObject)?.Remove(LegacyKey);
        if (ranges.Count == 0)
            envelope.Remove(Key);
        else
            envelope[Key] = new JsonArray(ranges.Select(range => (JsonNode)new JsonArray(range.First, range.Last)).ToArray());
    }

    internal static void Clear(JsonObject envelope) => new DeletedHistory().Write(envelope);

    /// <summary>Adds what <paramref name="before"/> represented and <paramref name="after"/> doesn't.</summary>
    internal void Add(IArchiveSession archive, SessionSnapshot before, SessionSnapshot after)
    {
        var membership = new HistoryMembership(archive);
        var kept = membership.Represented(after);
        var all = HistoryMembership.Union(ranges.Concat(Without(membership.Represented(before), kept)));
        // Numbers between two deletions that nothing represents either need no gap in the record.
        var next = 0;
        ranges = [];
        foreach (var range in all)
        {
            while (ranges.Count > 0 && next < kept.Count && kept[next].Last <= ranges[^1].Last)
                next++;
            if (ranges.Count > 0 && (next == kept.Count || kept[next].First >= range.First))
                ranges[^1] = (ranges[^1].First, range.Last);
            else
                ranges.Add(range);
        }
    }

    private static IEnumerable<(long First, long Last)> Without(
        List<(long First, long Last)> source, List<(long First, long Last)> removed)
    {
        var next = 0;
        foreach (var (first, last) in source)
        {
            var from = first;
            while (next < removed.Count && removed[next].Last < from)
                next++;
            for (var index = next; index < removed.Count && removed[index].First <= last; index++)
            {
                if (removed[index].First > from)
                    yield return (from, removed[index].First - 1);
                from = Math.Max(from, removed[index].Last + 1);
            }
            if (from <= last)
                yield return (from, last);
        }
    }
}

/// <summary>Which sequences a Session's current history stands for, directly or through a summary.</summary>
internal sealed class HistoryMembership(IArchiveSession archive)
{
    private Dictionary<long, ArchiveBlockTopology>? blocks;

    /// <summary>Ordered, disjoint and joined where they touch.</summary>
    internal static List<(long First, long Last)> Union(IEnumerable<(long First, long Last)> source)
    {
        var merged = new List<(long First, long Last)>();
        foreach (var range in source.OrderBy(range => range.First))
            if (merged.Count > 0 && range.First <= merged[^1].Last + 1)
                merged[^1] = (merged[^1].First, Math.Max(merged[^1].Last, range.Last));
            else
                merged.Add(range);
        return merged;
    }

    internal static long? BlockId(HistoryMessage row) =>
        row.Data.TryGetProperty("__meta", out var meta)
        && meta.ValueKind == JsonValueKind.Object
        && meta.TryGetProperty("contextBlock", out var block)
        && block.ValueKind == JsonValueKind.Object
            ? HistoryMessage.Integer(block.GetProperty("id")) ?? 0
            : null;

    internal List<(long First, long Last)> Represented(SessionSnapshot snapshot)
    {
        IEnumerable<(long, long)> rows = snapshot.History
            .Where(row => row.Sequence is not null && BlockId(row) is null)
            .Select(row => (row.Sequence!.Value, row.Sequence.Value));
        if (ExternalRuntimeState.IsExternal(snapshot.AuthorityEnvelope))
            rows = rows.Concat(AcpHistory.Read(snapshot.AuthorityEnvelope).Ranges);
        return Union(rows.Concat(Covered(snapshot)));
    }

    // Only a block over messages proves membership: the span of a block over blocks can hold
    // gaps, so it resolves to the message blocks below it. Ordered and disjoint.
    internal List<(long First, long Last)> Covered(SessionSnapshot snapshot) => Union(Summaries(snapshot.History).Ranges);

    /// <summary>
    /// A message kept beside its summary is the only copy once no summary stands for it any more:
    /// without the mark, compaction treats it like any other message instead of a spare one.
    /// </summary>
    internal SessionHistory ReleasePreserved(SessionHistory history)
    {
        if (!history.Any(row => PreservedFrom(row) is not null))
            return history;
        var summaries = Summaries(history).Blocks;
        return SessionHistory.FromMessages(history.Select(row =>
        {
            if (PreservedFrom(row) is not long block || summaries.Contains(block))
                return row;
            var message = row.ToJson();
            ((JsonObject)message["__meta"]!).Remove("preservedFromBlockId");
            return HistoryMessage.FromJson(message);
        }));
    }

    private static long? PreservedFrom(HistoryMessage row) =>
        row.Data.TryGetProperty("__meta", out var meta)
        && meta.ValueKind == JsonValueKind.Object
        && meta.TryGetProperty("preservedFromBlockId", out var block)
            ? HistoryMessage.Integer(block)
            : null;

    // Every summary the history holds, directly or below another one, and the spans of those over messages.
    private (HashSet<long> Blocks, List<(long First, long Last)> Ranges) Summaries(SessionHistory history)
    {
        var pending = new Stack<long>(history.Select(BlockId).OfType<long>());
        if (pending.Count == 0)
            return ([], []);
        blocks ??= archive.EffectiveBlockTopology().DistinctBy(row => row.Id).ToDictionary(row => row.Id);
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
        return (seen, ranges);
    }
}
