using System.Security.Cryptography;

namespace Foxwarm.Models;

/// <summary>
/// The backoff waits of one Session's model requests. Each wait has a transient ID that the
/// runtime projection shows; Retry now ends only the wait with that ID, so its request starts
/// the next attempt at once. The attempt count and limit are unchanged.
/// </summary>
internal sealed class RetryBackoffWake
{
    private readonly object gate = new();
    private readonly Dictionary<string, CancellationTokenSource> pending = [];

    /// <summary>
    /// Registers a backoff that is about to begin. Its token ends the wait on Retry now for its
    /// ID or on <paramref name="cancellationToken"/>; disposing the registration retires it.
    /// </summary>
    internal Backoff Arm(CancellationToken cancellationToken)
    {
        // Random rather than a counter, so an ID from before a restart never names a later wait.
        var id = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8));
        var source = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        lock (gate)
            pending.Add(id, source);
        return new Backoff(this, id, source);
    }

    /// <summary>Ends the pending backoff with this ID. False when it isn't pending.</summary>
    internal bool Wake(string id)
    {
        CancellationTokenSource? source;
        lock (gate)
            if (!pending.Remove(id, out source))
                return false;
        try
        {
            source.Cancel();
        }
        catch (ObjectDisposedException) { }
        return true;
    }

    internal sealed class Backoff(RetryBackoffWake owner, string id, CancellationTokenSource source)
        : IDisposable
    {
        internal string Id => id;

        internal CancellationToken Token => source.Token;

        public void Dispose()
        {
            lock (owner.gate)
                owner.pending.Remove(id);
            source.Dispose();
        }
    }
}
