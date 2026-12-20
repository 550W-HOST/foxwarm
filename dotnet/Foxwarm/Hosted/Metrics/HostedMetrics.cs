using System.Diagnostics;
using System.Globalization;
using System.Text;

namespace Foxwarm.Hosted.Metrics;

/// <summary>Process totals. The only label is a histogram's fixed upper bound.</summary>
internal static partial class HostedMetrics
{
    private static long acquired, renewed, fenced, expired, forwardErrors, indexedRecords;
    private static readonly Duration takeovers = new();
    private static readonly Duration forwards = new();

    internal static void Acquired(bool takeover, bool expiredLease, long started)
    {
        Interlocked.Increment(ref acquired);
        if (expiredLease) Interlocked.Increment(ref expired);
        if (takeover) takeovers.Observe(started);
    }
    internal static void Renewed() => Interlocked.Increment(ref renewed);
    internal static void Fenced() => Interlocked.Increment(ref fenced);
    internal static void Forwarded(long started, bool failed)
    {
        forwards.Observe(started);
        if (failed) Interlocked.Increment(ref forwardErrors);
    }
    internal static void IndexedRecords(long count) => Interlocked.Add(ref indexedRecords, count);

    internal static string Render(int resident, int active, int runtimes, System.Text.Json.Nodes.JsonNode? transfers = null)
    {
        var text = new StringBuilder();
        void Sample(string name, string type, string help, long value)
        {
            text.Append($"# HELP {name} {help}\n# TYPE {name} {type}\n{name} ").Append(value.ToString(CultureInfo.InvariantCulture)).Append('\n');
        }
        Sample("foxwarm_lease_acquisitions_total", "counter", "Committed tenant lease acquisitions.", Interlocked.Read(ref acquired));
        Sample("foxwarm_lease_renewals_total", "counter", "Successful per-grant renewals.", Interlocked.Read(ref renewed));
        Sample("foxwarm_lease_fences_total", "counter", "Runtime grants declared lost.", Interlocked.Read(ref fenced));
        Sample("foxwarm_lease_expirations_total", "counter", "Previously active expired leases observed at acquisition.", Interlocked.Read(ref expired));
        var takeoverCount = takeovers.Write(text, "foxwarm_takeover_duration_seconds", "Time spent acquiring a previous replica's lease.");
        Sample("foxwarm_takeovers_total", "counter", "Committed cross-owner lease acquisitions.", takeoverCount);
        var forwardCount = forwards.Write(text, "foxwarm_forward_duration_seconds", "Elapsed time per completed outbound mesh dispatch attempt, including streaming.");
        Sample("foxwarm_forward_requests_total", "counter", "Completed outbound mesh dispatch attempts.", forwardCount);
        Sample("foxwarm_forward_errors_total", "counter", "Mesh dispatch transport errors and admission refusals.", Interlocked.Read(ref forwardErrors));
        Sample("foxwarm_log_records_dropped_total", "counter", "Tenant log records dropped or not confirmed persisted.", LogsDropped);
        Sample("foxwarm_indexed_records_total", "counter", "Committed Activity sources and Vector documents indexed.", Interlocked.Read(ref indexedRecords));
        Sample("foxwarm_resident_tenants", "gauge", "Tenant grants held on this replica.", resident);
        Sample("foxwarm_active_tenants", "gauge", "Published tenant generations.", active);
        Sample("foxwarm_runtimes", "gauge", "Built tenant runtimes not yet disposed.", runtimes);
        if (transfers != null)
        {
            Sample("foxwarm_transfer_reserved_bytes", "gauge", "Deployment-wide transfer staging bytes reserved.", (long)transfers["reservedBytes"]!);
            Sample("foxwarm_transfer_overdue_jobs", "gauge", "Deployment-wide transfer jobs past cleanup due time.", (long)transfers["overdueJobs"]!);
            Sample("foxwarm_transfer_oldest_overdue_seconds", "gauge", "Age of the oldest overdue transfer cleanup, zero if none.", (long)transfers["oldestOverdueSeconds"]!);
        }
        return text.ToString();
    }

    private sealed class Duration
    {
        private static readonly double[] Bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
        private readonly long[] counts = new long[Bounds.Length + 1];
        private double sum;

        internal void Observe(long started)
        {
            var seconds = Stopwatch.GetElapsedTime(started).TotalSeconds;
            var index = Array.BinarySearch(Bounds, seconds);
            lock (counts)
            {
                counts[index < 0 ? ~index : index]++;
                sum += seconds;
            }
        }

        internal long Write(StringBuilder text, string name, string help)
        {
            text.Append($"# HELP {name} {help}\n# TYPE {name} histogram\n");
            lock (counts)
            {
                long cumulative = 0;
                for (var i = 0; i < counts.Length; i++)
                {
                    cumulative += counts[i];
                    var bound = i < Bounds.Length ? Bounds[i].ToString("R", CultureInfo.InvariantCulture) : "+Inf";
                    text.Append(CultureInfo.InvariantCulture, $"{name}_bucket{{le=\"{bound}\"}} {cumulative}\n");
                }
                text.Append(CultureInfo.InvariantCulture, $"{name}_sum {sum:R}\n{name}_count {cumulative}\n");
                return cumulative;
            }
        }
    }
}
