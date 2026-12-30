using System.Diagnostics;
using System.Text.Json.Nodes;

namespace Foxwarm.Nodes;

// Every `list` starts an adapter process, so one successful inventory serves the next few seconds
// and concurrent readers share one process. The inventory only projects availability and
// capabilities; authorization ancestry stays with the registry that observes it.
internal sealed partial class ExecutableNodeProvider
{
    private static readonly TimeSpan InventoryLifetime = TimeSpan.FromSeconds(5);
    private readonly Lock inventoryGate = new();
    private (JsonArray Nodes, long At, long Listing)? inventory;
    private Flight? flight;
    private long listings;
    private long invalidThrough;
    private int changing;

    private sealed class Flight
    {
        internal readonly CancellationTokenSource Stop = new();
        internal Task<JsonArray> Nodes = null!;
        internal long Listing;
        internal int Waiters;
    }

    /// <summary>
    /// The cached inventory when it is recent and <paramref name="suffices"/> accepts it, else the
    /// one being listed now or a new listing. A <paramref name="fresh"/> caller takes only a listing
    /// started for this call or later. Callers own the returned copy; a later listing has a higher
    /// <c>Listing</c> number.
    /// </summary>
    internal async Task<(JsonArray Nodes, bool Cached, long Listing)> InventoryAsync(
        Func<JsonArray, bool> suffices,
        bool fresh,
        CancellationToken token
    )
    {
        token.ThrowIfCancellationRequested();
        (JsonArray Nodes, long At, long Listing)? known;
        lock (inventoryGate)
            known = inventory;
        if (
            !fresh
            && known is { } recent
            && Stopwatch.GetElapsedTime(recent.At) < InventoryLifetime
        )
        {
            // Judged on the copy: a parsed JSON tree isn't safe to read concurrently.
            var copy = Copy(recent.Nodes);
            if (suffices(copy))
                return (copy, true, recent.Listing);
        }

        Flight shared;
        lock (inventoryGate)
        {
            if (fresh || flight is null)
            {
                var started = flight = new Flight { Listing = ++listings };
                started.Nodes = ListSharedAsync(started);
            }
            shared = flight;
            shared.Waiters++;
        }
        try
        {
            return (Copy(await shared.Nodes.WaitAsync(token)), false, shared.Listing);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw new NodeProviderException(
                "NODE_PROVIDER_CANCELLED",
                "Provider request was cancelled.",
                true
            );
        }
        finally
        {
            bool abandoned;
            lock (inventoryGate)
            {
                abandoned = --shared.Waiters == 0 && !shared.Nodes.IsCompleted;
                if (abandoned && flight == shared)
                    flight = null;
            }
            // Only the last reader's departure ends the process, and it waits for the exit.
            if (abandoned)
            {
                shared.Stop.Cancel();
                await ((Task)shared.Nodes).ConfigureAwait(
                    ConfigureAwaitOptions.SuppressThrowing
                );
            }
        }
    }

    private async Task<JsonArray> ListSharedAsync(Flight own)
    {
        // The caller holds the gate; the process starts after it is released.
        await Task.Yield();
        JsonArray? nodes = null;
        try
        {
            return nodes = await ListAsync(own.Stop.Token);
        }
        finally
        {
            lock (inventoryGate)
            {
                // A failed listing, including an invalid answer, also drops the earlier success.
                // Ending a listing nobody waits for is not a failure.
                if (nodes is null && !own.Stop.IsCancellationRequested)
                    inventory = null;
                if (flight == own)
                {
                    flight = null;
                    // Nor is a listing taken while Nodes change.
                    if (nodes is not null && changing == 0)
                        inventory = (nodes, Stopwatch.GetTimestamp(), own.Listing);
                }
            }
        }
    }

    private static JsonArray Copy(JsonArray nodes)
    {
        lock (nodes)
            return (JsonArray)nodes.DeepClone();
    }

    /// <summary>Forgets the inventory; a listing already running serves only its current readers.</summary>
    internal void InvalidateInventory()
    {
        lock (inventoryGate)
        {
            inventory = null;
            flight = null;
        }
    }

    /// <summary>Covers a lifecycle effect: nothing listed before or during it is reused.</summary>
    internal IDisposable ChangingNodes()
    {
        lock (inventoryGate)
            changing++;
        InvalidateInventory();
        return new NodeChange(this);
    }

    // An earlier list can finish after a lifecycle request. It must not prune the durable
    // parent reservation before the first post-effect inventory can reconcile it.
    internal bool CanObserve(long listing)
    {
        lock (inventoryGate)
            return listing > invalidThrough;
    }

    private sealed class NodeChange(ExecutableNodeProvider provider) : IDisposable
    {
        public void Dispose()
        {
            lock (provider.inventoryGate)
            {
                provider.inventory = null;
                provider.flight = null;
                provider.invalidThrough = provider.listings;
                provider.changing--;
            }
        }
    }

    // A failed request may mean the Node is gone or changed. A file operation's ordinary POSIX
    // answer and a caller's own cancellation say nothing about that.
    private static bool SuggestsNodeChange(string operation, string code) =>
        code != "NODE_PROVIDER_CANCELLED"
        && !(
            operation == "filesystem"
            && code is "ENOENT" or "EEXIST" or "ENOTDIR" or "EISDIR" or "ENOTEMPTY" or "EACCES" or "EPERM"
        );
}
