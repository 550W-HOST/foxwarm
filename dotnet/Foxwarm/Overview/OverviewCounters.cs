using System.Text.Json.Nodes;

namespace Foxwarm.Overview;

internal enum OverviewMetric
{
    ModelRequests,
    ProviderErrors,
    ToolCalls,
    Asked,
    Denied,
    Inputs,
    Messages,
}

/// <summary>
/// Rolling 15-minute activity counts for System › Overview, in Main memory only: they start at
/// zero with each Main process. Counting runs whether or not anyone watches, so a newly opened
/// Overview shows the last 15 minutes; one count is an index computation and an interlocked
/// increment, without a lock. The first count in a new minute allocates that minute's bucket.
/// </summary>
internal sealed class OverviewCounters(Func<long>? clock = null)
{
    internal const int WindowMinutes = 15;
    private const int Slots = 16;

    internal static readonly string[] Names =
    [
        "modelRequests",
        "providerErrors",
        "toolCalls",
        "asked",
        "denied",
        "inputs",
        "messages",
    ];

    private sealed class Bucket(long minute)
    {
        internal readonly long Minute = minute;
        internal readonly long[] Values = new long[Names.Length];
    }

    private readonly Bucket[] buckets = Enumerable
        .Range(0, Slots)
        .Select(_ => new Bucket(-1))
        .ToArray();

    private long Minute => (clock?.Invoke() ?? Environment.TickCount64) / 60_000;

    internal void Add(OverviewMetric metric)
    {
        var minute = Minute;
        ref var slot = ref buckets[minute % Slots];
        var bucket = Volatile.Read(ref slot);
        // A new minute replaces the slot's bucket; whoever loses the exchange counts in the
        // winner's. A count delayed past a later replacement lands in the later minute.
        while (bucket.Minute < minute)
        {
            var prior = Interlocked.CompareExchange(ref slot, new Bucket(minute), bucket);
            bucket = ReferenceEquals(prior, bucket) ? Volatile.Read(ref slot) : prior;
        }
        Interlocked.Increment(ref bucket.Values[(int)metric]);
    }

    internal JsonObject Snapshot()
    {
        var minute = Minute;
        var totals = new long[Names.Length];
        for (var slot = 0; slot < Slots; slot++)
        {
            var bucket = Volatile.Read(ref buckets[slot]);
            var at = bucket.Minute;
            if (at < 0 || minute - at >= WindowMinutes || at > minute)
                continue;
            for (var index = 0; index < totals.Length; index++)
                totals[index] += Interlocked.Read(ref bucket.Values[index]);
        }
        var result = new JsonObject { ["windowMinutes"] = WindowMinutes };
        for (var index = 0; index < Names.Length; index++)
            result[Names[index]] = totals[index];
        return result;
    }
}
