using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

// A snapshot supplies current content; only message-backed leaves (or surviving ACP
// ranges) prove membership outside it. Find and Conversation must agree even across gaps.
internal sealed class WebUiHistorySource(IArchiveSession archive, SessionSnapshot snapshot)
{
    private readonly Dictionary<long, HistoryMessage> active = snapshot.History
        .Where(row => row.Sequence is not null && !IsBlock(row))
        .DistinctBy(row => row.Sequence)
        .ToDictionary(row => row.Sequence!.Value);
    private readonly AcpHistory? acp = ExternalRuntimeState.IsExternal(snapshot.AuthorityEnvelope)
        ? AcpHistory.Read(snapshot.AuthorityEnvelope) : null;
    private List<(long First, long Last)>? ranges;

    internal bool Active(long seq) => active.ContainsKey(seq);

    internal IEnumerable<(long Seq, Func<JsonObject> Read)> Rows(
        long first, long last, bool descending, CancellationToken token)
    {
        if (first > last) yield break;
        var keys = active.Keys.Where(seq => seq >= first && seq <= last);
        using var current = (descending ? keys.OrderDescending() : keys.Order()).GetEnumerator();
        var more = current.MoveNext();
        if (acp is null)
        {
            ranges ??= CoveredRanges(archive, snapshot);
            // Most reads stop in the active tail. Do not materialize an older Archive page
            // just to discover that its newest sequence precedes every requested message.
            while (more && (ranges.Count == 0 || (descending
                ? current.Current > ranges[0].Last : current.Current < ranges[^1].First)))
            {
                yield return (current.Current, active[current.Current].ToJson);
                more = current.MoveNext();
            }
        }
        // A switched Session's compacted native prefix precedes every rolling ACP range.
        var covered = Covered(first, last, descending, token);
        if (acp is not null)
        {
            var rolling = acp.Page(archive, first, last, descending);
            covered = descending ? rolling.Concat(covered) : covered.Concat(rolling);
        }
        foreach (var row in covered)
        {
            while (more && (descending ? current.Current >= row.Seq : current.Current <= row.Seq))
            {
                yield return (current.Current, active[current.Current].ToJson);
                more = current.MoveNext();
            }
            if (!active.ContainsKey(row.Seq)) yield return (row.Seq, () => Original(row));
        }
        while (more)
        {
            yield return (current.Current, active[current.Current].ToJson);
            more = current.MoveNext();
        }
    }

    private static JsonObject Original(ArchiveMessageRecord row)
    {
        var message = row.Message;
        message["__meta"] ??= new JsonObject();
        var meta = message["__meta"]!;
        meta["seq"] = row.Seq;
        if (SessionWait.Number(meta["timestamp"]) is null or 0) meta["timestamp"] = row.Timestamp;
        return message;
    }

    private IEnumerable<ArchiveMessageRecord> Covered(long first, long last, bool descending, CancellationToken token)
    {
        ranges ??= CoveredRanges(archive, snapshot);
        foreach (var range in descending ? ranges : ranges.AsEnumerable().Reverse())
        {
            var low = Math.Max(range.First, first);
            var high = Math.Min(range.Last, last);
            while (low <= high)
            {
                token.ThrowIfCancellationRequested();
                var start = descending ? Math.Max(low, high - 199) : low;
                var end = descending ? high : Math.Min(high, low + 199);
                var rows = archive.ReadEffectiveMessagesRange(start, end);
                foreach (var row in descending ? rows.Reverse() : rows) yield return row;
                if (descending) high = start - 1;
                else low = end + 1;
            }
        }
    }

    private static bool IsBlock(HistoryMessage row) => Block(row) is not null;

    private static JsonElement? Block(HistoryMessage row) =>
        row.Data.TryGetProperty("__meta", out var meta)
        && meta.ValueKind == JsonValueKind.Object
        && meta.TryGetProperty("contextBlock", out var block)
        && block.ValueKind == JsonValueKind.Object
            ? block
            : null;

    // Only a block over messages proves membership: the span of a block over blocks can hold
    // gaps, so it resolves to the message blocks below it. Disjoint, newest first.
    internal static List<(long First, long Last)> CoveredRanges(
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
}
