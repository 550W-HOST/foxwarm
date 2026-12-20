namespace Foxwarm.Hosted.Metrics;

internal static partial class HostedMetrics
{
    private static long logsDropped;
    internal static void LogDropped(long count = 1) => Interlocked.Add(ref logsDropped, count);
    internal static long LogsDropped => Interlocked.Read(ref logsDropped);
}
