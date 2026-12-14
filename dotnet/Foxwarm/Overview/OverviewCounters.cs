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
/// increment, without allocation or a shared lock.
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

    private sealed class Bucket
    {
        internal long Minute = -1;
        internal readonly long[] Values = new long[Names.Length];
    }

    private readonly Bucket[] buckets = Enumerable
        .Range(0, Slots)
        .Select(_ => new Bucket())
        .ToArray();
    private readonly object rollGate = new();

    private long Minute => (clock?.Invoke() ?? Environment.TickCount64) / 60_000;

    internal void Add(OverviewMetric metric)
    {
        var minute = Minute;
        var bucket = buckets[minute % Slots];
        if (Volatile.Read(ref bucket.Minute) != minute)
            Roll(bucket, minute);
        Interlocked.Increment(ref bucket.Values[(int)metric]);
    }

    // A count racing a roll at a minute boundary can land in the old or the new minute; these
    // are presentation counts.
    private void Roll(Bucket bucket, long minute)
    {
        lock (rollGate)
        {
            if (bucket.Minute == minute)
                return;
            for (var index = 0; index < bucket.Values.Length; index++)
                Interlocked.Exchange(ref bucket.Values[index], 0);
            Volatile.Write(ref bucket.Minute, minute);
        }
    }

    internal JsonObject Snapshot()
    {
        var minute = Minute;
        var totals = new long[Names.Length];
        foreach (var bucket in buckets)
        {
            var at = Volatile.Read(ref bucket.Minute);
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
