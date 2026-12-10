using System.Globalization;
using System.Text.Json;

namespace Foxwarm.Sessions;

/// <summary>
/// The caller's own active context, as Archive identities: model-visible raw rows
/// by sequence and CTX-BLOCK rows by block ID. Effective lineage caps decide which
/// physical Archive rows those identities name, so a fork's inherited rows count
/// and a parent's later rows with colliding numbers do not.
/// </summary>
internal sealed class RecallActiveContext
{
    private readonly HashSet<long> seqs;
    private readonly HashSet<long> blocks;
    private readonly Dictionary<string, (long? Messages, long? Blocks)> lineage;

    private RecallActiveContext(
        HashSet<long> seqs,
        HashSet<long> blocks,
        Dictionary<string, (long?, long?)> lineage
    )
    {
        this.seqs = seqs;
        this.blocks = blocks;
        this.lineage = lineage;
    }

    internal static RecallActiveContext For(SessionOwner caller) =>
        From(caller.HistorySnapshot(), caller.Id, caller.Archive.VectorLineage());

    internal static RecallActiveContext From(
        IEnumerable<HistoryMessage> history,
        string sessionId,
        IReadOnlyList<ArchiveVectorScope> lineage
    )
    {
        var seqs = new HashSet<long>();
        var blocks = new HashSet<long>();
        foreach (var row in history)
        {
            if (!row.IsModelVisible)
                continue;
            if (
                row.Data.TryGetProperty("__meta", out var meta)
                && meta.ValueKind == JsonValueKind.Object
                && meta.TryGetProperty("contextBlock", out var block)
                && block.ValueKind == JsonValueKind.Object
            )
            {
                if (
                    block.TryGetProperty("id", out var id)
                    && HistoryMessage.Integer(id) is long blockId
                )
                    blocks.Add(blockId);
                continue;
            }
            if (row.Sequence is long seq)
                seqs.Add(seq);
        }
        var parts = lineage.ToDictionary(
            part => part.SessionId,
            part => (part.MaxMessageSeq, part.MaxBlockId),
            StringComparer.Ordinal
        );
        parts.TryAdd(sessionId, (null, null));
        return new(seqs, blocks, parts);
    }

    internal bool HasMessage(string sourceSessionId, long seq) =>
        lineage.TryGetValue(sourceSessionId, out var caps)
        && (caps.Messages is null || seq <= caps.Messages)
        && seqs.Contains(seq);

    internal bool HasBlock(string sourceSessionId, long id) =>
        lineage.TryGetValue(sourceSessionId, out var caps)
        && (caps.Blocks is null || id <= caps.Blocks)
        && blocks.Contains(id);
}

/// <summary>
/// Per-call recall search helper: leaves out sources already in the caller's active
/// context, counts them, and names the blocks covering the sources it keeps.
/// </summary>
internal sealed class RecallNavigation(
    Func<string, SqliteArchiveMessageStore> archiveReader,
    RecallActiveContext? active
)
{
    private readonly Dictionary<string, ArchiveCoverage> coverage = new(StringComparer.Ordinal);

    internal bool Excludes => active is not null;
    internal int OmittedActive { get; private set; }

    internal ArchiveCoverage For(string readId)
    {
        if (!coverage.TryGetValue(readId, out var value))
            coverage[readId] = value = new(archiveReader(readId), active);
        return value;
    }

    internal bool SkipBlock(string sourceSessionId, long id)
    {
        if (active?.HasBlock(sourceSessionId, id) != true)
            return false;
        OmittedActive++;
        return true;
    }

    internal IReadOnlyList<ArchiveMessageRecord> Outside(
        IReadOnlyList<ArchiveMessageRecord> records
    ) =>
        active is null
            ? records
            : records.Where(record => !active.HasMessage(record.SessionId, record.Seq)).ToArray();

    internal bool SkipMessages(IReadOnlyList<ArchiveMessageRecord> records)
    {
        if (
            active is null
            || records.Count == 0
            || !records.All(record => active.HasMessage(record.SessionId, record.Seq))
        )
            return false;
        OmittedActive++;
        return true;
    }

    internal static string? Notice(int omitted) =>
        omitted == 0 ? null : $"[Left out {omitted} result(s) already in your active context.]";
}

/// <summary>
/// Names where Archive rows sit in a Session's CTX-BLOCK tree: the L1 block covering a
/// message and each parent up to the frontier. Uses one bounded lookup per block,
/// memoized for the call.
/// </summary>
internal sealed class ArchiveCoverage(
    SqliteArchiveMessageStore archive,
    RecallActiveContext? active
)
{
    // A range wider than this many L1 blocks labels only the first ones; the preview
    // budget shows far fewer messages than that anyway.
    internal const int LeafLimit = 64;
    private const int DepthLimit = 32;
    private readonly Dictionary<long, ArchiveBlockTopology?> parents = [];

    internal const string InContext = "in your active context";

    private ArchiveBlockTopology? Parent(ArchiveBlockTopology block)
    {
        if (!parents.TryGetValue(block.Id, out var parent))
            parents[block.Id] = parent = archive.EffectiveParentBlock(block.Id);
        return parent;
    }

    /// <summary>The parents of <paramref name="block"/>, nearest first, up to the frontier.</summary>
    internal IReadOnlyList<ArchiveBlockTopology> Ancestors(ArchiveBlockTopology block)
    {
        var chain = new List<ArchiveBlockTopology>();
        var seen = new HashSet<long> { block.Id };
        var current = block;
        while (chain.Count < DepthLimit && Parent(current) is { } parent && seen.Add(parent.Id))
        {
            chain.Add(parent);
            current = parent;
        }
        return chain;
    }

    internal bool Active(ArchiveBlockTopology block) =>
        active is not null && active.HasBlock(block.SourceSessionId ?? "", block.Id);

    internal string Name(ArchiveBlockTopology block) =>
        $"B#{block.Id} (L{block.Level}{(Active(block) ? ", in context" : "")})";

    internal string Chain(IEnumerable<ArchiveBlockTopology> blocks) =>
        string.Join(" < ", blocks.Select(Name));

    /// <summary>Short placement label for a block search hit.</summary>
    internal string ParentLabel(ArchiveBlockRecord block)
    {
        var row = Topology(block);
        var ancestors = Ancestors(row);
        return ancestors.Count > 0 ? "parent " + Chain(ancestors) : "frontier";
    }

    /// <summary>Header line for an opened block: its parent chain, or that it is a frontier block.</summary>
    internal string Placement(ArchiveBlockRecord block)
    {
        var row = Topology(block);
        var ancestors = Ancestors(row);
        if (ancestors.Count > 0)
            return "Parent: " + Chain(ancestors);
        return Active(row) ? "Frontier block, " + InContext + "." : "Frontier block.";
    }

    internal static ArchiveBlockTopology Topology(ArchiveBlockRecord block) =>
        new(
            block.Id,
            block.Level,
            block.SourceKind,
            block.SourceStart,
            block.SourceEnd,
            block.SourceBlockIds?.Select(value => value!.GetValue<long>()).ToArray() ?? [],
            block.RawStartSeq,
            block.RawEndSeq,
            block.RawStartTimestamp,
            block.SessionId
        );

    /// <summary>
    /// One label per message sequence: the covering chain, whether the message is
    /// still in the caller's active context, or neither. Sequences in a range wider
    /// than <see cref="LeafLimit"/> L1 blocks past the last listed block get no label.
    /// </summary>
    internal Dictionary<long, string> MessageLabels(IReadOnlyList<ArchiveMessageRecord> records)
    {
        var labels = new Dictionary<long, string>();
        if (records.Count == 0)
            return labels;
        var first = records.Min(record => record.Seq);
        var last = records.Max(record => record.Seq);
        var leaves = archive.EffectiveLeafBlocksCovering(first, last, LeafLimit);
        var limitEnd =
            leaves.Count == LeafLimit ? leaves.Max(leaf => Math.Max(leaf.First, leaf.Last)) : last;
        var chains = new Dictionary<long, string>();
        foreach (var record in records)
        {
            if (record.Seq > limitEnd)
                continue;
            var leaf = leaves.FirstOrDefault(row =>
                record.Seq >= Math.Min(row.First, row.Last)
                && record.Seq <= Math.Max(row.First, row.Last)
            );
            var inContext = active?.HasMessage(record.SessionId, record.Seq) == true;
            string label;
            if (leaf is null)
                label = inContext ? InContext : "in no block";
            else
            {
                if (!chains.TryGetValue(leaf.Id, out var chain))
                    chains[leaf.Id] = chain = Chain(new[] { leaf }.Concat(Ancestors(leaf)));
                label = "covered by " + chain + (inContext ? "; message " + InContext : "");
            }
            labels[record.Seq] = label;
        }
        return labels;
    }

    /// <summary>Compact coverage lines for a contiguous selection, one per run of equal labels.</summary>
    internal string? Summary(IReadOnlyList<ArchiveMessageRecord> records)
    {
        var labels = MessageLabels(records);
        var lines = new List<string>();
        string? label = null;
        long start = 0,
            end = 0;
        void Flush()
        {
            if (label is not null)
                lines.Add($"[{ContextPreviewRenderer.SeqRange(start, end)} {label}]");
        }
        foreach (var record in records.OrderBy(record => record.Seq))
        {
            var current = labels.GetValueOrDefault(record.Seq);
            if (current == label && label is not null)
            {
                end = record.Seq;
                continue;
            }
            Flush();
            (label, start, end) = (current, record.Seq, record.Seq);
        }
        Flush();
        return lines.Count == 0 ? null : string.Join('\n', lines);
    }

    /// <summary>
    /// The topmost blocks whose raw span lies inside or reaches into <paramref name="block"/>'s
    /// raw span and that are neither its descendants nor its ancestors, computed from one
    /// topology read. Their presence means the raw span is not contiguous coverage. A
    /// block whose span encloses the whole span does not count; its descendants inside may.
    /// </summary>
    internal static IReadOnlyList<ArchiveBlockTopology> Interleaved(
        ArchiveBlockTopology block,
        IReadOnlyList<ArchiveBlockTopology> topology,
        IReadOnlyDictionary<long, long> parentOf
    )
    {
        var children = parentOf.ToLookup(pair => pair.Value, pair => pair.Key);
        var excluded = new HashSet<long> { block.Id };
        var pending = new Stack<long>([block.Id]);
        while (pending.Count > 0)
            foreach (var child in children[pending.Pop()])
                if (excluded.Add(child))
                    pending.Push(child);
        for (
            var id = block.Id;
            parentOf.TryGetValue(id, out var parent) && excluded.Add(parent);
            id = parent
        ) { }
        var overlapping = topology
            .Where(row =>
                !excluded.Contains(row.Id)
                && row.RawFirst <= block.RawLast
                && row.RawLast >= block.RawFirst
                && !(row.RawFirst <= block.RawFirst && row.RawLast >= block.RawLast)
            )
            .ToDictionary(row => row.Id);
        return overlapping
            .Values.Where(row =>
                !parentOf.TryGetValue(row.Id, out var parent) || !overlapping.ContainsKey(parent)
            )
            .OrderBy(row => row.RawFirst)
            .ThenBy(row => row.Id)
            .ToArray();
    }

    /// <summary>
    /// The parent of each claimed block ID in <paramref name="topology"/>: a JSON
    /// source list, or the ID range of a block without one. The lowest-ID claimer wins.
    /// </summary>
    internal static Dictionary<long, long> Parents(IReadOnlyList<ArchiveBlockTopology> topology)
    {
        var parents = new Dictionary<long, long>();
        void Claim(long child, long parent)
        {
            if (child != parent && (!parents.TryGetValue(child, out var known) || parent < known))
                parents[child] = parent;
        }
        var ranges = new List<ArchiveBlockTopology>();
        foreach (var row in topology.Where(row => row.Kind == "block"))
        {
            if (row.Children.Length > 0)
                foreach (var child in row.Children)
                    Claim(child, row.Id);
            else
                ranges.Add(row);
        }
        if (ranges.Count > 0)
            foreach (var row in topology)
            foreach (var range in ranges)
                if (
                    row.Id >= Math.Min(range.First, range.Last)
                    && row.Id <= Math.Max(range.First, range.Last)
                )
                    Claim(row.Id, range.Id);
        return parents;
    }

    /// <summary>The raw span of a block, labelled as a span when other blocks interleave.</summary>
    internal static string Span(
        ArchiveBlockTopology block,
        IReadOnlyList<ArchiveBlockTopology>? interleaved
    )
    {
        var raw =
            "raw#"
            + (
                block.RawFirst == block.RawLast
                    ? $"{block.RawFirst}"
                    : $"{block.RawFirst}-{block.RawLast}"
            );
        if (interleaved is not { Count: > 0 })
            return raw;
        const int shown = 3;
        return raw
            + " (span; interleaved: "
            + string.Join(", ", interleaved.Take(shown).Select(row => $"B#{row.Id}"))
            + (interleaved.Count > shown ? $" +{interleaved.Count - shown} more" : "")
            + ")";
    }

    internal static string TimeSpan(ArchiveBlockRecord block)
    {
        if (block.RawStartTimestamp is null && block.RawEndTimestamp is null)
            return "";
        static DateTimeOffset Local(double stamp) =>
            DateTimeOffset.FromUnixTimeMilliseconds(checked((long)stamp)).ToLocalTime();
        var first = Local(block.RawStartTimestamp ?? block.RawEndTimestamp!.Value);
        var last = Local(block.RawEndTimestamp ?? block.RawStartTimestamp!.Value);
        var start = first.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture);
        var range =
            start == last.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture) ? start
            : first.Date == last.Date
                ? start + "→" + last.ToString("HH:mm", CultureInfo.InvariantCulture)
            : start + "→" + last.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture);
        var zone = last.ToString("zzz", CultureInfo.InvariantCulture)
            .Replace(":", "", StringComparison.Ordinal);
        return " " + range + " " + zone;
    }

    /// <summary>
    /// One compact line naming a block for navigation: ID, level, raw span and time
    /// span, followed by its summary as the item body.
    /// </summary>
    internal static PreviewItem ListItem(
        ArchiveBlockRecord block,
        IReadOnlyList<ArchiveBlockTopology>? interleaved,
        string? marker = null
    ) =>
        new(
            $"B#{block.Id} L{block.Level} {Span(Topology(block), interleaved)}{TimeSpan(block)}{marker}:",
            block.Summary,
            block.Summary,
            null,
            QuietTruncation: true
        );
}
