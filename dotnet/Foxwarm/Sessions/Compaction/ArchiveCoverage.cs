using System.Globalization;
using System.Text.Json;

namespace Foxwarm.Sessions;

/// <summary>Whether an archived message is in the caller's active context.</summary>
internal enum ActivePresence
{
    None,

    /// <summary>The active copy has the archived content: the model can already see it.</summary>
    Same,

    /// <summary>The active copy was shortened (pruned or truncated) since it was archived.</summary>
    Changed,
}

/// <summary>
/// The caller's own active context, as Archive identities: model-visible raw rows
/// by sequence and CTX-BLOCK rows by block ID. Effective lineage caps decide which
/// physical Archive rows those identities name, so a fork's inherited rows count
/// and a parent's later rows with colliding numbers do not. A raw row counts as in
/// context only while its active content equals the archived content.
/// </summary>
internal sealed class RecallActiveContext
{
    private readonly Dictionary<long, JsonElement> messages;
    private readonly HashSet<long> blocks;
    private readonly Dictionary<string, (long? Messages, long? Blocks)> lineage;

    private RecallActiveContext(
        string callerId,
        Dictionary<long, JsonElement> messages,
        HashSet<long> blocks,
        Dictionary<string, (long?, long?)> lineage
    )
    {
        CallerId = callerId;
        this.messages = messages;
        this.blocks = blocks;
        this.lineage = lineage;
    }

    internal string CallerId { get; }

    internal static RecallActiveContext For(SessionOwner caller) =>
        From(caller.HistorySnapshot(), caller.Id, caller.Archive.VectorLineage());

    internal static RecallActiveContext From(
        IEnumerable<HistoryMessage> history,
        string sessionId,
        IReadOnlyList<ArchiveVectorScope> lineage
    )
    {
        var messages = new Dictionary<long, JsonElement>();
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
                messages[seq] = row.Data;
        }
        var parts = lineage.ToDictionary(
            part => part.SessionId,
            part => (part.MaxMessageSeq, part.MaxBlockId),
            StringComparer.Ordinal
        );
        parts.TryAdd(sessionId, (null, null));
        return new(sessionId, messages, blocks, parts);
    }

    /// <summary>Whether the physical row is part of the caller's own effective history.</summary>
    internal bool InLineage(string sourceSessionId, long seq) =>
        lineage.TryGetValue(sourceSessionId, out var caps)
        && (caps.Messages is null || seq <= caps.Messages);

    internal bool InBlockLineage(string sourceSessionId, long id) =>
        lineage.TryGetValue(sourceSessionId, out var caps)
        && (caps.Blocks is null || id <= caps.Blocks);

    internal ActivePresence Presence(ArchiveMessageRecord record)
    {
        if (
            !InLineage(record.SessionId, record.Seq)
            || !messages.TryGetValue(record.Seq, out var active)
        )
            return ActivePresence.None;
        return SameContent(active, record) ? ActivePresence.Same : ActivePresence.Changed;
    }

    internal bool HasMessage(ArchiveMessageRecord record) =>
        Presence(record) == ActivePresence.Same;

    internal bool HasBlock(string sourceSessionId, long id) =>
        InBlockLineage(sourceSessionId, id) && blocks.Contains(id);

    // Content is the message's role and parts; __meta bookkeeping at any depth is ignored.
    private static bool SameContent(JsonElement active, ArchiveMessageRecord record)
    {
        if (HistoryMessage.Text(active, "role") != record.Role)
            return false;
        var archived = record.Message["parts"];
        if (!active.TryGetProperty("parts", out var parts))
            return archived is null;
        return archived is not null && Same(parts, JsonData.SerializeToElement(archived));
    }

    private static bool Same(JsonElement left, JsonElement right)
    {
        if (left.ValueKind != right.ValueKind)
            return false;
        switch (left.ValueKind)
        {
            case JsonValueKind.Object:
                var rightCount = 0;
                foreach (var property in right.EnumerateObject())
                    if (property.Name != "__meta")
                        rightCount++;
                var leftCount = 0;
                foreach (var property in left.EnumerateObject())
                {
                    if (property.Name == "__meta")
                        continue;
                    leftCount++;
                    if (
                        !right.TryGetProperty(property.Name, out var other)
                        || !Same(property.Value, other)
                    )
                        return false;
                }
                return leftCount == rightCount;
            case JsonValueKind.Array:
                if (left.GetArrayLength() != right.GetArrayLength())
                    return false;
                using (var a = left.EnumerateArray())
                using (var b = right.EnumerateArray())
                    while (a.MoveNext() && b.MoveNext())
                        if (!Same(a.Current, b.Current))
                            return false;
                return true;
            default:
                return JsonElement.DeepEquals(left, right);
        }
    }
}

/// <summary>A navigation label in two lengths: complete, and with long chains elided.</summary>
internal sealed record CoverageLabel(string Full, string Compact)
{
    internal static CoverageLabel Same(string text) => new(text, text);
}

/// <summary>
/// Per-call recall search helper: decides which sources are already in the caller's
/// active context, counts the ones left out, and names the blocks around the sources
/// it keeps using the tree the caller can navigate.
/// </summary>
internal sealed class RecallNavigation(
    Func<string, IArchiveSession> archiveReader,
    RecallActiveContext? active
)
{
    private readonly Dictionary<string, ArchiveCoverage> coverage = new(StringComparer.Ordinal);

    internal bool Excludes => active is not null;
    internal int OmittedActive { get; private set; }

    internal ArchiveCoverage For(string sessionId)
    {
        if (!coverage.TryGetValue(sessionId, out var value))
            coverage[sessionId] = value = new(archiveReader(sessionId), active);
        return value;
    }

    // The tree of the searched Session when the scope names one; otherwise the caller's
    // own tree for rows the caller inherits (a fork's parent rows), else the source's tree.
    internal ArchiveCoverage ForMessages(
        string? resolvedSessionId,
        string sourceId,
        IReadOnlyList<ArchiveMessageRecord> records
    ) =>
        For(
            resolvedSessionId
                ?? (
                    active is not null
                    && records.Count > 0
                    && records.All(record => active.InLineage(record.SessionId, record.Seq))
                        ? active.CallerId
                        : sourceId
                )
        );

    internal ArchiveCoverage ForBlock(
        string? resolvedSessionId,
        string sourceId,
        ArchiveBlockRecord block
    ) =>
        For(
            resolvedSessionId
                ?? (
                    active?.InBlockLineage(block.SessionId, block.Id) == true
                        ? active.CallerId
                        : sourceId
                )
        );

    internal bool IsActive(ArchiveMessageRecord record) => active?.HasMessage(record) == true;

    internal bool IsActiveBlock(string sourceSessionId, long id) =>
        active?.HasBlock(sourceSessionId, id) == true;

    internal void CountOmitted() => OmittedActive++;

    internal static string? Notice(int omitted) =>
        omitted == 0 ? null : $"[Left out {omitted} result(s) already in your active context.]";
}

/// <summary>
/// Names where Archive rows sit in a Session's CTX-BLOCK tree: the L1 block whose raw
/// span contains a message and each parent up to the frontier. Uses one bounded lookup
/// per block, memoized for the call.
/// </summary>
/// <remarks>
/// A block stores only the endpoints of its source range, and rows inside it can be
/// rows the block never summarized (deleted before compaction, lifecycle boundaries).
/// Labels therefore say a message is in a block's raw span, not that the block covers it.
/// </remarks>
internal sealed class ArchiveCoverage(
    IArchiveSession archive,
    RecallActiveContext? active
)
{
    // A range wider than this many L1 blocks labels only the first ones; the preview
    // budget shows far fewer messages than that anyway.
    internal const int LeafLimit = 64;
    internal const int DepthLimit = 32;
    private readonly Dictionary<long, ArchiveBlockTopology?> parents = [];

    internal const string InContext = "in your active context";
    internal const string ShortenedInContext = "shortened copy in your active context";

    private ArchiveBlockTopology? Parent(ArchiveBlockTopology block)
    {
        if (!parents.TryGetValue(block.Id, out var parent))
            parents[block.Id] = parent = archive.EffectiveParentBlock(block.Id);
        return parent;
    }

    /// <summary>The parents of <paramref name="block"/>, nearest first, up to the frontier
    /// or <see cref="DepthLimit"/>; <c>Truncated</c> when the last one has a parent too.</summary>
    internal (IReadOnlyList<ArchiveBlockTopology> Chain, bool Truncated) Ancestors(
        ArchiveBlockTopology block
    )
    {
        var chain = new List<ArchiveBlockTopology>();
        var seen = new HashSet<long> { block.Id };
        var current = block;
        while (Parent(current) is { } parent && seen.Add(parent.Id))
        {
            if (chain.Count == DepthLimit)
                return (chain, true);
            chain.Add(parent);
            current = parent;
        }
        return (chain, false);
    }

    internal bool Active(ArchiveBlockTopology block) =>
        active is not null && active.HasBlock(block.SourceSessionId ?? "", block.Id);

    internal string Name(ArchiveBlockTopology block) =>
        $"B#{block.Id} (L{block.Level}{(Active(block) ? ", in context" : "")})";

    /// <summary>A chain of blocks, lowest first. The compact form keeps the first and the
    /// last block; a truncated chain ends with a marker naming where to continue.</summary>
    internal CoverageLabel Chain(IReadOnlyList<ArchiveBlockTopology> blocks, bool truncated)
    {
        var names = blocks.Select(Name).ToArray();
        var tail = truncated ? $" < … (more parents; open B#{blocks[^1].Id})" : "";
        var full = string.Join(" < ", names) + tail;
        var compact = names.Length > 2 ? names[0] + " < … < " + names[^1] + tail : full;
        return new(full, compact);
    }

    /// <summary>Placement of a block search hit: its parent chain, or that it is a frontier block.</summary>
    internal CoverageLabel ParentLabel(ArchiveBlockRecord block)
    {
        var (ancestors, truncated) = Ancestors(Topology(block));
        if (ancestors.Count == 0)
            return CoverageLabel.Same("frontier");
        var chain = Chain(ancestors, truncated);
        return new("parent " + chain.Full, "parent " + chain.Compact);
    }

    /// <summary>Header line for an opened block: its parent chain, or that it is a frontier block.</summary>
    internal string Placement(ArchiveBlockRecord block)
    {
        var row = Topology(block);
        var (ancestors, truncated) = Ancestors(row);
        if (ancestors.Count > 0)
            return "Parent: " + Chain(ancestors, truncated).Full;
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
    /// One label per message sequence: the L1 raw span containing it and that block's
    /// parents, whether the message is still in the caller's active context, or
    /// neither. Sequences in a range wider than <see cref="LeafLimit"/> L1 blocks past
    /// the last listed block get no label.
    /// </summary>
    internal Dictionary<long, CoverageLabel> MessageLabels(
        IReadOnlyList<ArchiveMessageRecord> records
    )
    {
        var labels = new Dictionary<long, CoverageLabel>();
        if (records.Count == 0)
            return labels;
        var first = records.Min(record => record.Seq);
        var last = records.Max(record => record.Seq);
        var leaves = archive.EffectiveLeafBlocksCovering(first, last, LeafLimit);
        var limitEnd =
            leaves.Count == LeafLimit ? leaves.Max(leaf => Math.Max(leaf.First, leaf.Last)) : last;
        var chains = new Dictionary<long, CoverageLabel>();
        foreach (var record in records)
        {
            if (record.Seq > limitEnd)
                continue;
            var leaf = leaves.FirstOrDefault(row =>
                record.Seq >= Math.Min(row.First, row.Last)
                && record.Seq <= Math.Max(row.First, row.Last)
            );
            var presence = active?.Presence(record) ?? ActivePresence.None;
            var state = presence switch
            {
                ActivePresence.Same => InContext,
                ActivePresence.Changed => ShortenedInContext,
                _ => null,
            };
            CoverageLabel label;
            if (leaf is null)
                label = CoverageLabel.Same(state ?? "in no block");
            else
            {
                if (!chains.TryGetValue(leaf.Id, out var chain))
                {
                    var (ancestors, truncated) = Ancestors(leaf);
                    chains[leaf.Id] = chain = Chain([leaf, .. ancestors], truncated);
                }
                var suffix = state is null ? "" : "; message " + state;
                label = new(
                    "in raw span of " + chain.Full + suffix,
                    "in raw span of " + chain.Compact + suffix
                );
            }
            labels[record.Seq] = label;
        }
        return labels;
    }

    /// <summary>Navigation lines for a selection, one per run of equal labels.</summary>
    internal CoverageLabel? Summary(
        IReadOnlyList<ArchiveMessageRecord> records,
        IReadOnlyDictionary<long, CoverageLabel>? labels = null
    )
    {
        labels ??= MessageLabels(records);
        var full = new List<string>();
        var compact = new List<string>();
        CoverageLabel? label = null;
        long start = 0,
            end = 0;
        void Flush()
        {
            if (label is null)
                return;
            var range = ContextPreviewRenderer.SeqRange(start, end);
            full.Add($"[{range} {label.Full}]");
            compact.Add($"[{range} {label.Compact}]");
        }
        foreach (var record in records.OrderBy(record => record.Seq))
        {
            var current = labels.GetValueOrDefault(record.Seq);
            // A run needs consecutive sequence numbers: a gap may hold a row with another label.
            if (current == label && label is not null && record.Seq == end + 1)
            {
                end = record.Seq;
                continue;
            }
            Flush();
            (label, start, end) = (current, record.Seq, record.Seq);
        }
        Flush();
        if (full.Count == 0)
            return null;
        // The compact form is one line: the first run, elided, and how many follow.
        return new(
            string.Join('\n', full),
            compact[0] + (compact.Count > 1 ? $" (+{compact.Count - 1} more)" : "")
        );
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

    internal static string TimeSpan(ArchiveBlockRecord block, TimeZoneInfo? timeZone = null)
    {
        if (block.RawStartTimestamp is null && block.RawEndTimestamp is null)
            return "";
        DateTimeOffset Local(double stamp) =>
            RuntimeTimeZone.Local(DateTimeOffset.FromUnixTimeMilliseconds(checked((long)stamp)), timeZone);
        var first = Local(block.RawStartTimestamp ?? block.RawEndTimestamp!.Value);
        var last = Local(block.RawEndTimestamp ?? block.RawStartTimestamp!.Value);
        var start = first.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture);
        if (timeZone is not null && first.Offset != last.Offset)
            return " " + RuntimeTimeZone.Timestamp(timeZone, first) + "→" + RuntimeTimeZone.Timestamp(timeZone, last);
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
        string? marker = null,
        TimeZoneInfo? zone = null
    ) =>
        new(
            $"B#{block.Id} L{block.Level} {Span(Topology(block), interleaved)}{TimeSpan(block, zone)}{marker}:",
            block.Summary,
            block.Summary,
            null,
            QuietTruncation: true
        );
}
