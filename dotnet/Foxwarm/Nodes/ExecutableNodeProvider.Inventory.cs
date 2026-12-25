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
    private (JsonArray Nodes, long At)? inventory;
    private Flight? flight;
    private int changing;

    private sealed class Flight
    {
        internal readonly CancellationTokenSource Stop = new();
        internal Task<JsonArray> Nodes = null!;
        internal int Waiters;
    }

    /// <summary>
    /// The cached inventory when it is recent and <paramref name="suffices"/> accepts it, else the
    /// one being listed now or a new listing. Callers own the returned copy.
    /// </summary>
    internal async Task<(JsonArray Nodes, bool Cached)> InventoryAsync(
        Func<JsonArray, bool> suffices,
        CancellationToken token
    )
    {
        token.ThrowIfCancellationRequested();
        (JsonArray Nodes, long At)? known;
        lock (inventoryGate)
            known = inventory;
        if (known is { } recent && Stopwatch.GetElapsedTime(recent.At) < InventoryLifetime)
        {
            // Judged on the copy: a parsed JSON tree isn't safe to read concurrently.
            var copy = Copy(recent.Nodes);
            if (suffices(copy))
                return (copy, true);
        }

        Flight shared;
        lock (inventoryGate)
        {
            if (flight is null)
            {
                var started = flight = new Flight();
                started.Nodes = ListSharedAsync(started);
            }
            shared = flight;
            shared.Waiters++;
        }
        try
        {
            return (Copy(await shared.Nodes.WaitAsync(token)), false);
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
                if (flight == own)
                {
                    flight = null;
                    // Failures are not remembered, nor is a listing taken while Nodes change.
                    if (nodes is not null && changing == 0)
                        inventory = (nodes, Stopwatch.GetTimestamp());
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

    private sealed class NodeChange(ExecutableNodeProvider provider) : IDisposable
    {
        public void Dispose()
        {
            provider.InvalidateInventory();
            lock (provider.inventoryGate)
                provider.changing--;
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
