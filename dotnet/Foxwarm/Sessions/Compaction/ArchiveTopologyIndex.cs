namespace Foxwarm.Sessions;

/// <summary>
/// One block-topology read indexed once per recall call: the parent of each block,
/// each block's children, and the frontier, with children and roots sorted by raw
/// start for overlap lookups. Interleaving queries descend only into blocks whose raw
/// span overlaps the queried span, so disjoint sorted blocks are not scanned.
/// </summary>
/// <remarks>
/// A parent's raw span is the min/max of its sources' spans, so it encloses each child's
/// span; a subtree whose root does not overlap a span has no block that overlaps it.
/// </remarks>
internal sealed class ArchiveTopologyIndex
{
    private sealed class Level(ArchiveBlockTopology[] rows)
    {
        internal readonly ArchiveBlockTopology[] Rows = rows;

        // Running maximum of RawLast in raw-start order: the first index that can reach
        // a given sequence is found by binary search.
        internal readonly long[] Reach = Running(rows);

        private static long[] Running(ArchiveBlockTopology[] rows)
        {
            var reach = new long[rows.Length];
            var max = long.MinValue;
            for (var index = 0; index < rows.Length; index++)
                reach[index] = max = Math.Max(max, rows[index].RawLast);
            return reach;
        }

        internal int FirstReaching(long seq)
        {
            int low = 0,
                high = Reach.Length;
            while (low < high)
            {
                var middle = (low + high) / 2;
                if (Reach[middle] >= seq)
                    high = middle;
                else
                    low = middle + 1;
            }
            return low;
        }
    }

    private static readonly Level Empty = new([]);
    private readonly Dictionary<long, ArchiveBlockTopology> byId;
    private readonly Dictionary<long, Level> children;
    private readonly Level roots;

    internal ArchiveTopologyIndex(IReadOnlyList<ArchiveBlockTopology> topology)
    {
        Rows = topology;
        byId = new Dictionary<long, ArchiveBlockTopology>(topology.Count);
        foreach (var row in topology)
            byId.TryAdd(row.Id, row);
        ParentOf = ArchiveCoverage.Parents(topology);
        static ArchiveBlockTopology[] Sorted(IEnumerable<ArchiveBlockTopology> rows) =>
            rows.OrderBy(row => row.RawFirst).ThenBy(row => row.Id).ToArray();
        children = ParentOf
            .Where(pair => byId.ContainsKey(pair.Key))
            .GroupBy(pair => pair.Value, pair => byId[pair.Key])
            .ToDictionary(group => group.Key, group => new Level(Sorted(group)));
        Frontier = topology.Where(row => !ParentOf.ContainsKey(row.Id)).ToArray();
        roots = new Level(Sorted(Frontier));
    }

    internal IReadOnlyList<ArchiveBlockTopology> Rows { get; }
    internal IReadOnlyDictionary<long, long> ParentOf { get; }

    /// <summary>Blocks no other block claims, in topology order.</summary>
    internal IReadOnlyList<ArchiveBlockTopology> Frontier { get; }

    internal ArchiveBlockTopology? Row(long id) => byId.GetValueOrDefault(id);

    /// <summary>
    /// The topmost blocks whose raw span lies inside or reaches into <paramref name="block"/>'s
    /// raw span and that are neither its descendants nor its ancestors. Their presence
    /// means the raw span is not contiguous coverage. A block whose span encloses the
    /// whole span does not count; its descendants inside may.
    /// </summary>
    internal IReadOnlyList<ArchiveBlockTopology> Interleaved(ArchiveBlockTopology block)
    {
        var ancestors = new HashSet<long>();
        for (
            var id = block.Id;
            ParentOf.TryGetValue(id, out var parent) && ancestors.Add(parent);
            id = parent
        ) { }
        var found = new List<ArchiveBlockTopology>();
        var visited = new HashSet<long>();
        var pending = new Stack<Level>([roots]);
        while (pending.Count > 0)
        {
            var level = pending.Pop();
            for (
                var index = level.FirstReaching(block.RawFirst);
                index < level.Rows.Length && level.Rows[index].RawFirst <= block.RawLast;
                index++
            )
            {
                var row = level.Rows[index];
                if (row.RawLast < block.RawFirst || row.Id == block.Id || !visited.Add(row.Id))
                    continue;
                var encloses = row.RawFirst <= block.RawFirst && row.RawLast >= block.RawLast;
                if (ancestors.Contains(row.Id) || encloses)
                    pending.Push(children.GetValueOrDefault(row.Id) ?? Empty);
                else
                    found.Add(row);
            }
        }
        return found.OrderBy(row => row.RawFirst).ThenBy(row => row.Id).ToArray();
    }
}
