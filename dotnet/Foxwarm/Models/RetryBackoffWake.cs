namespace Foxwarm.Models;

/// <summary>
/// The backoff waits of one Session's model requests. Retry now ends the pending waits early,
/// so each request starts its next attempt at once; the attempt count and limit are unchanged.
/// </summary>
internal sealed class RetryBackoffWake
{
    private readonly object gate = new();
    private readonly List<CancellationTokenSource> pending = [];

    /// <summary>
    /// Registers a backoff that is about to begin. Its token ends the wait on Retry now or on
    /// <paramref name="cancellationToken"/>; disposing the registration retires it.
    /// </summary>
    internal Backoff Arm(CancellationToken cancellationToken)
    {
        var source = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        lock (gate)
            pending.Add(source);
        return new Backoff(this, source);
    }

    /// <summary>Ends every pending backoff. False when none was pending.</summary>
    internal bool Wake()
    {
        CancellationTokenSource[] woken;
        lock (gate)
        {
            woken = [.. pending];
            pending.Clear();
        }
        foreach (var source in woken)
        {
            try
            {
                source.Cancel();
            }
            catch (ObjectDisposedException) { }
        }
        return woken.Length > 0;
    }

    internal sealed class Backoff(RetryBackoffWake owner, CancellationTokenSource source)
        : IDisposable
    {
        internal CancellationToken Token => source.Token;

        public void Dispose()
        {
            lock (owner.gate)
                owner.pending.Remove(source);
            source.Dispose();
        }
    }
}
