using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Sessions;

public sealed class SessionControl
{
    private readonly SessionRegistry registry;

    public SessionControl(SessionRegistry registry) => this.registry = registry;

    public async Task<StopResult> StopAsync(string sessionId)
    {
        var entry = registry.GetRequired(sessionId);
        entry.RevokeExternalRun?.Invoke();
        var handle = entry.BeginStop();
        entry.WaitingViewers = [];
        var aborted = handle is not null;
        if (handle is not null)
        {
            handle.Cancel();
            handle.Dispose();
        }
        await entry.SaveLane.ClearWaitAsync();
        await entry.SaveLane.SaveBestEffortAsync().ConfigureAwait(false);
        return new StopResult(aborted, true);
    }

    public async Task<DequeueResult> DequeueAsync(string sessionId)
    {
        var entry = registry.GetRequired(sessionId);
        var snapshot = entry.Snapshot();
        var count = snapshot.Queue.Count(SessionCompactor.Ordinary);
        if (count == 0)
            return new(0, false, false);
        if (!snapshot.Busy)
        {
            await entry.SaveLane.ClearWaitAsync().ConfigureAwait(false);
            await entry.SaveLane.ReleaseHeldAsync().ConfigureAwait(false);
            registry.Trigger(sessionId);
            return new(count, false, false);
        }
        entry.RevokeExternalRun?.Invoke();
        var handle = entry.BeginStop(runQueued: true, out var idle);
        if (idle)
        {
            // The turn ended after the snapshot above; run the queue as for an idle Session.
            await entry.SaveLane.ClearWaitAsync().ConfigureAwait(false);
            await entry.SaveLane.ReleaseHeldAsync().ConfigureAwait(false);
            registry.Trigger(sessionId);
            return new(count, false, false);
        }
        if (handle is not null)
        {
            handle.Cancel();
            handle.Dispose();
        }
        await entry.SaveLane.SaveBestEffortAsync().ConfigureAwait(false);
        return new(count, true, handle is not null);
    }

    /// <summary>
    /// Changes the delivery of, or removes (null), a user's queued WebUI message identified by its
    /// client message ID, then starts the Session if the change made input runnable.
    /// </summary>
    public async Task<QueuedInputChange> ChangeQueuedInputAsync(
        string sessionId,
        string clientMessageId,
        QueueDelivery? delivery,
        Func<System.Text.Json.Nodes.JsonObject, bool>? owns = null
    )
    {
        var entry = registry.GetRequired(sessionId);
        var result = await entry
            .SaveLane.ChangeQueuedInputAsync(clientMessageId, delivery, owns)
            .ConfigureAwait(false);
        if (
            result == QueuedInputChange.Changed
            && !entry.WithState(state => state.Busy || state.Stopping)
            && registry.HasRunnableWork(entry)
        )
            registry.Trigger(sessionId);
        return result;
    }
}

public enum QueuedInputChange
{
    Missing,
    Dispatched,
    Unchanged,
    Changed,
}

public sealed record StopResult(bool AbortedInFlight, bool StoppedCurrent);

public sealed record DequeueResult(int QueuedItems, bool StoppedCurrent, bool AbortedInFlight);
