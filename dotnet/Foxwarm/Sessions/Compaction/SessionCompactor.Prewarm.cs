using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

internal sealed partial class SessionCompactor
{
    // A stopped request can still be unwinding its transport and writing its journal. Only
    // retirement and shutdown drain that work; neither a commit nor a new turn has to wait.
    private sealed class Prewarm(TimeProvider clock)
    {
        internal readonly CancellationTokenSource Deadline = new(TimeSpan.FromSeconds(30), clock);
        internal readonly TaskCompletionSource Done = new(TaskCreationOptions.RunContinuationsAsynchronously);

        internal void Cancel()
        {
            try
            {
                _ = Deadline.CancelAsync();
            }
            catch (ObjectDisposedException) { }
        }
    }

    // Threshold maintenance may encounter an existing plan. Attach the drain to
    // that plan before stopping the worker; otherwise the caller hands it to the new one.
    internal bool MarkActiveFastDrain()
    {
        lock (gate)
        {
            if (active is null)
                return false;
            active.DrainedFastThread = true;
            return true;
        }
    }

    internal sealed record PrewarmPolicy(string Mode, bool Background, bool FastDefault);

    // The route decides whether planning can run in the background. Only its next
    // concrete leaf supplies the model default. Previewing it does not advance failover.
    internal PrewarmPolicy PrewarmSettings(HostModels catalog, SessionMetadata meta)
    {
        var cacheKey = hosted.Entry.WithState(state =>
            SessionWait.Text(state.AuthorityEnvelope["promptCacheKey"]) ?? meta.Id);
        var leaf = requests.ResolveConcrete(catalog, meta.Model, cacheKey);
        var fast = hosted.Entry.FastThread?.Running == true;
        return new(
            SessionModelSettings.EffectivePrewarm(meta.CompactPrewarm, leaf, fast),
            SupportsBackground(meta.Model, catalog),
            fast && meta.CompactPrewarm is null && leaf.CompactPrewarm == "off"
        );
    }

    private readonly ConcurrentDictionary<Prewarm, Task> prewarms = new();
    internal bool Prewarming => !prewarms.IsEmpty;

    internal void CancelPrewarm()
    {
        foreach (var warm in prewarms.Keys)
            warm.Cancel();
    }

    internal Task DrainPrewarmAsync() => Task.WhenAll(prewarms.Values);

    // Before commit, only the background producer waits for prefill. After commit, an idle
    // prewarm is detached, including when the rewrite was response-only pruning.
    private async Task PrewarmAsync(CompactRun? pending = null)
    {
        try
        {
            var entry = hosted.Entry;
            var snapshot = entry.Snapshot();
            var catalog = models.Capture();
            if (catalog.All.Count == 0)
                return;
            var leaf = requests.ResolveConcrete(catalog, snapshot);
            var mode = SessionModelSettings.EffectivePrewarm(
                SessionWait.Text(snapshot.AuthorityEnvelope["compactPrewarm"]), leaf,
                entry.FastThread?.Running == true || pending?.DrainedFastThread == true
            );
            if (mode != "always" && !(pending is not null && mode == "busy"))
                return;
            Prewarm? warm;
            lock (gate)
            {
                if (pending is { BypassBusyPrewarm: true } || pending?.Cancellation.IsCancellationRequested == true)
                    return;
                warm = entry.WithState(state =>
                {
                    if (hosted.Registry.Runner.Closing || entry.Retired || state.Stopping
                        || entry.Foreground.Running != (pending is not null))
                        return null;
                    var started = new Prewarm(baseOptions.Clock ?? idleClock);
                    prewarms[started] = started.Done.Task;
                    return started;
                });
                if (warm is null)
                    return;
                if (pending is not null)
                    pending.Warming = warm;
            }
            var token = warm.Deadline.Token;
            var sending = SendPrewarmAsync(warm, pending, snapshot, catalog, leaf, token);
            if (pending is not null)
                await sending.WaitAsync(token);
        }
        catch (OperationCanceledException) { }
        catch (Exception error)
        {
            Report(error);
        }
    }

    private async Task SendPrewarmAsync(
        Prewarm warm,
        CompactRun? pending,
        SessionSnapshot snapshot,
        HostModels catalog,
        ConcreteHostModel leaf,
        CancellationToken token
    )
    {
        try
        {
            await Task.Yield();
            token.ThrowIfCancellationRequested();
            var selected = catalog.Select(snapshot);
            var cacheKey = pending?.CacheKey ?? await hosted.Entry.SaveLane.EnsurePromptCacheKeyAsync();
            var prefix = pending is null ? snapshot.History : PrewarmPrefix(pending, snapshot);
            var history = CompletePrefix(prefix, leaf);
            if (history.Count == 0)
                return;
            // A prospective effort change is not part of the prefix. Its previous level
            // still sets the top-level effort when it will be the first retained update.
            var effortHistory = prefix;
            if (MessageEffort.Records(leaf))
            {
                var next = new EffectiveRequestSelection(
                    leaf.Key, hosted.ExecutionNode(snapshot.AuthorityEnvelope),
                    catalog.EffectiveEffort(leaf, selected.RequestedEffort)!
                );
                var previous = EffectiveRequestSelection.Read(snapshot.Meta["lastEffectiveRequest"]);
                if (MessageEffort.Change(effortHistory, next, previous) is { } change)
                    effortHistory = effortHistory.AppendJson([change.ToRow()]);
            }
            var result = await requests.RequestAsync(
                new(
                    snapshot.Id,
                    requests.Capture(catalog, selected.RawModel ?? catalog.DefaultKey, selected.RequestedEffort),
                    cacheKey,
                    pending is null ? Guid.NewGuid().ToString() : hosted.LogicalTurnId,
                    RequestHistory.FromSnapshot(history),
                    async (target, cancellation) =>
                    {
                        // A concurrent failover may have changed the destination since admission.
                        if (target.Key != leaf.Key)
                            throw new OperationCanceledException();
                        var envelope = snapshot.AuthorityEnvelope;
                        var value = pending is null && memory.SnapshotCurrent(envelope, target)
                            ? SessionWait.Text(envelope["persistentMemorySnapshot"]) ?? ""
                            : await memory.BuildAsync(
                                hosted.Agent, snapshot.Id, target.Key, cancellation,
                                AgentMemory.Selection(envelope), topLevel: AgentMemory.TopLevel(envelope),
                                webSearch: AgentMemory.WebSearch(target)
                            );
                        return baseOptions.Instructions.Length == 0
                            ? value : baseOptions.Instructions + "\n\n" + value;
                    },
                    ModelRequestScope.CompactPrewarm,
                    "compact-prewarm"
                )
                {
                    Definitions = definitions,
                    MaxAttempts = 1,
                    FullActiveHistory = effortHistory,
                },
                new()
                {
                    Warning = Report,
                },
                token
            );
            result.FinalizeHistory(null, Report);
        }
        catch (OperationCanceledException) { }
        catch (Exception error)
        {
            Report(error);
        }
        finally
        {
            warm.Deadline.Dispose();
            warm.Done.TrySetResult();
            prewarms.TryRemove(warm, out _);
        }
    }

    private SessionHistory PrewarmPrefix(CompactRun run, SessionSnapshot live)
    {
        if (live.Id != run.Snapshot.Id || live.HistoryVersion != run.Snapshot.HistoryVersion)
            throw new CompactionSnapshotIncompatibleException("Compaction prefix changed before prewarm.");
        var (history, _) = ReplaceSnapshot(
            run.Snapshot, live.History, run.Candidates!, run.Plan!,
            SessionBlockCounter.Resolve(live, store.Archive.EffectiveBlockHighWater()),
            DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), hosted.Entry.State.Clock.Zone
        );
        return SessionHistory.FromMessages(history);
    }

    private static SessionHistory CompletePrefix(SessionHistory history, ConcreteHostModel leaf)
    {
        // A call awaiting its result would acquire synthetic interruption text during repair.
        // Messages also needs a user-ending request on models that reject assistant prefills.
        var end = history.Count;
        for (var index = history.Count - 1; index >= 0; index--)
        {
            var row = history[index].ToJson();
            if (!CanonicalMessage.IsVisible(row))
                continue;
            if (SessionWait.Text(row["role"]) == "model" && (leaf.ProviderType == "anthropic"
                || (row["parts"] as JsonArray ?? []).Any(part => part?["functionCall"] is not null)))
                end = index;
            else
                break;
        }
        return end == history.Count ? history : SessionHistory.FromMessages(history.Take(end).ToArray());
    }
}
