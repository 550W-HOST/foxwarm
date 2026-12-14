using System.Diagnostics;
using System.Globalization;
using System.Text;

namespace Foxwarm;

/// <summary>
/// Consecutive phases of one Main startup or shutdown with their elapsed milliseconds,
/// reported as a single summary line in the Main log. Each <see cref="Mark"/> closes the
/// phase that began at the previous mark (or at the origin); a repeated name adds to its
/// first entry, so the entries add up to the total (within rounding).
/// </summary>
internal sealed class MainPhaseTimeline
{
    private readonly object gate = new();
    private readonly long origin;
    private long last;
    private readonly List<(string Name, long Ticks)> phases = [];

    private MainPhaseTimeline(long origin)
    {
        this.origin = origin;
        last = origin;
    }

    internal static MainPhaseTimeline StartNow() => new(Stopwatch.GetTimestamp());

    /// <summary>
    /// Starts at the creation of this process, so runtime startup before managed entry is
    /// included. Where the start time is unavailable, starts now.
    /// </summary>
    internal static MainPhaseTimeline FromProcessStart()
    {
        var now = Stopwatch.GetTimestamp();
        TimeSpan age;
        try
        {
            using var process = Process.GetCurrentProcess();
            age = DateTime.Now - process.StartTime;
        }
        catch (Exception error)
            when (error
                    is InvalidOperationException
                        or NotSupportedException
                        or System.ComponentModel.Win32Exception
            )
        {
            age = TimeSpan.Zero;
        }
        if (age < TimeSpan.Zero || age > TimeSpan.FromHours(1))
            age = TimeSpan.Zero;
        return new(now - (long)(age.TotalSeconds * Stopwatch.Frequency));
    }

    /// <summary>Ends the current phase under <paramref name="name"/>.</summary>
    internal void Mark(string name)
    {
        var now = Stopwatch.GetTimestamp();
        lock (gate)
        {
            var elapsed = now - last;
            last = now;
            var index = phases.FindIndex(phase => phase.Name == name);
            if (index < 0)
                phases.Add((name, elapsed));
            else
                phases[index] = (name, phases[index].Ticks + elapsed);
        }
    }

    /// <summary><c>total=…, phase=…, …</c> in whole milliseconds, up to the last mark.</summary>
    internal string Format()
    {
        lock (gate)
        {
            var text = new StringBuilder("total=").Append(Milliseconds(last - origin));
            foreach (var (name, ticks) in phases)
                text.Append(", ").Append(name).Append('=').Append(Milliseconds(ticks));
            return text.ToString();
        }
    }

    internal static string Milliseconds(long ticks) =>
        Math.Round(ticks * 1000.0 / Stopwatch.Frequency)
            .ToString("0", CultureInfo.InvariantCulture);

    internal static string ElapsedMilliseconds(long start) =>
        Milliseconds(Stopwatch.GetTimestamp() - start);
}
