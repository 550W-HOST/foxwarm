using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

// A snapshot supplies current content; only message-backed leaves (or surviving ACP
// ranges) prove membership outside it. Find and Conversation must agree even across gaps.
internal sealed class WebUiHistorySource(IArchiveSession archive, SessionSnapshot snapshot)
{
    private readonly Dictionary<long, HistoryMessage> active = snapshot.History
        .Where(row => row.Sequence is not null && HistoryMembership.BlockId(row) is null)
        .DistinctBy(row => row.Sequence)
        .ToDictionary(row => row.Sequence!.Value);
    private readonly AcpHistory? acp = ExternalRuntimeState.IsExternal(snapshot.AuthorityEnvelope)
        ? AcpHistory.Read(snapshot.AuthorityEnvelope) : null;
    private readonly DeletedHistory deleted = DeletedHistory.Read(snapshot.AuthorityEnvelope);
    // Ordered and disjoint.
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
            ranges ??= new HistoryMembership(archive).Covered(snapshot);
            // Most reads stop in the active tail. Do not materialize an older Archive page
            // just to discover that its newest sequence precedes every requested message.
            while (more && (ranges.Count == 0 || (descending
                ? current.Current > ranges[^1].Last : current.Current < ranges[0].First)))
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
        ranges ??= new HistoryMembership(archive).Covered(snapshot);
        foreach (var range in descending ? ranges.AsEnumerable().Reverse() : ranges)
        {
            var low = Math.Max(range.First, first);
            var high = Math.Min(range.Last, last);
            while (low <= high)
            {
                token.ThrowIfCancellationRequested();
                var start = descending ? Math.Max(low, high - 199) : low;
                var end = descending ? high : Math.Min(high, low + 199);
                var rows = archive.ReadEffectiveMessagesRange(start, end);
                foreach (var row in descending ? rows.Reverse() : rows)
                    if (!deleted.Contains(row.Seq)) yield return row;
                if (descending) high = start - 1;
                else low = end + 1;
            }
        }
    }
}
