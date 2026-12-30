using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

internal enum CompactOutcome { Committed, Empty, Cancelled, Failed }

internal sealed record CompactAdmission(
    bool AlreadyPending,
    bool Started,
    bool Background,
    bool BackgroundUnavailable,
    Task<CompactOutcome>? Completion = null
);

internal sealed partial class SessionCompactor
{
    private readonly SessionOwner hosted;
    private readonly SessionManager? sessions;
    private readonly ISessionAuthority store;
    private readonly HostModels models;
    private readonly ResponsesClientOptions baseOptions;
    private readonly ModelRequestOwner requests;
    private readonly AgentMemory memory;
    private readonly Func<ConcreteHostModel, JsonArray>? definitions;
    private readonly object gate = new();
    private readonly ConcurrentDictionary<CompactRun, Task> lifetimes = new();
    private CompactRun? active;

    private sealed class CompactRun(
        SessionSnapshot snapshot,
        HostModels catalog,
        double keep,
        bool background,
        bool standalone,
        string trigger
    )
    {
        internal readonly SessionSnapshot Snapshot = snapshot;
        internal readonly HostModels Catalog = catalog;
        internal readonly double Keep = keep;
        internal readonly bool Background = background,
            Standalone = standalone;

        // Exclusive outside a turn, shared with the source inside a turn; returned at settlement.
        internal IDisposable? TurnSlot;
        internal readonly CancellationTokenSource Cancellation = new();
        internal readonly TaskCompletionSource PlanningSettled = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        internal readonly TaskCompletionSource PipelineDone = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        internal CancellationTokenRegistration StopRegistration;
        internal bool Empty;
        internal readonly TaskCompletionSource<CompactOutcome> Completion = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        internal readonly string OperationId = Guid.NewGuid().ToString("N");
        internal readonly string Trigger = trigger;
        internal string Phase = "planning";
        internal string PlanningStep = "preparing";
        internal int? Round;
        internal JsonObject? Retry;
        internal bool PruneTools;
        internal bool OmitTail;
        internal bool BypassBusyPrewarm;
        internal volatile bool DrainedFastThread;
        internal Prewarm? Warming;
        internal bool Committed,
            Applying,
            Ready,
            OwnsProcessor;
        internal int Finished;
        internal InContextSubmission? Submission;
        internal CompactCandidates? Candidates;
        internal CompactPlan? Plan;
        internal string? CacheKey;
        internal Exception? Failure;
        internal object? PhaseLease;
    }

    public SessionCompactor(
        SessionOwner hosted,
        SessionManager sessions,
        ISessionAuthority store,
        HostModels models,
        ResponsesClientOptions baseOptions,
        ModelRequestOwner requests,
        AgentMemory memory,
        Func<ConcreteHostModel, JsonArray>? definitions = null,
        TimeProvider? timeProvider = null
    )
    {
        this.hosted = hosted;
        this.sessions = sessions;
        this.store = store;
        this.models = models;
        this.baseOptions = baseOptions;
        this.requests = requests;
        this.memory = memory;
        this.definitions = definitions;
        idleClock = timeProvider ?? TimeProvider.System;
    }

    public bool Active
    {
        get
        {
            lock (gate)
                return active is not null;
        }
    }
    public bool Standalone
    {
        get
        {
            lock (gate)
                return active is { Standalone: true, OwnsProcessor: true };
        }
    }
    public bool HasCompletedJob
    {
        get
        {
            lock (gate)
                return active is { Ready: true, Applying: false } run
                    && (run.Background || run.Submission is not null)
                    && !run.Cancellation.IsCancellationRequested;
        }
    }

    public async Task DrainAsync()
    {
        await DrainIdleAsync();
        while (!lifetimes.IsEmpty)
            await Task.WhenAll(lifetimes.Values.ToArray());
        await DrainPrewarmAsync();
    }

    private CompactRun? Begin(
        SessionSnapshot snapshot,
        HostModels catalog,
        double keep,
        bool background,
        bool standalone,
        string trigger
    )
    {
        lock (gate)
        {
            ExternalRuntimeState.RequireFoxwarm(hosted, "Foxwarm context compaction");
            if (hosted.Entry.HistoryMutation)
                return null;
            if (active is not null)
                return null;
            var run = new CompactRun(snapshot, catalog, keep, background, standalone, trigger);
            active = run;
            CancelIdleSchedule();
            lifetimes[run] = run.Completion.Task;
            try
            {
                PublishRuntime(run);
                return run;
            }
            catch
            {
                // No pipeline (or standalone processor/slot) has taken this run yet.
                active = null;
                try
                {
                    hosted.ClearCompactRuntime(run.OperationId);
                }
                catch (Exception cleanup)
                {
                    Report(cleanup);
                }
                run.Cancellation.Dispose();
                run.PipelineDone.TrySetResult();
                run.Completion.TrySetResult(CompactOutcome.Failed);
                lifetimes.TryRemove(run, out _);
                throw;
            }
        }
    }

    private void PublishRuntime(CompactRun run)
    {
        lock (gate)
        {
            if (!ReferenceEquals(active, run))
                return;
            var step = run.Phase switch
            {
                "planning" => run.PlanningStep,
                "awaiting-tool-response" => "waiting-for-tools",
                _ when run.Plan is null => "finishing",
                "committing" => "applying",
                _ => "waiting-to-apply",
            };
            hosted.SetCompactRuntime(
                run.OperationId, run.Phase, run.Background, run.Retry, run.Trigger, run.Round, step
            );
        }
    }

    private void Report(Exception error)
    {
        hosted.Entry.RecordBestEffortFailure(error);
    }

    private async Task FinishAsync(CompactRun run)
    {
        if (Interlocked.Exchange(ref run.Finished, 1) != 0)
        {
            await run.Completion.Task;
            return;
        }
        lock (gate)
        {
            if (ReferenceEquals(active, run))
                active = null;
        }
        try
        {
            await run.PipelineDone.Task;
            await hosted.Entry.SaveLane.RemoveCompactWakeAsync(run);
        }
        catch (Exception error)
        {
            Report(error);
        }
        finally
        {
            try
            {
                hosted.ClearCompactRuntime(run.OperationId);
            }
            catch (Exception error)
            {
                Report(error);
            }
            if (run.PhaseLease is not null)
                try
                {
                    hosted.EndCompactPhase(run.PhaseLease);
                }
                catch (Exception error)
                {
                    Report(error);
                }
            run.StopRegistration.Dispose();
            run.Cancellation.Dispose();
            run.Completion.TrySetResult(run.Committed ? CompactOutcome.Committed
                : run.Cancellation.IsCancellationRequested ? CompactOutcome.Cancelled
                : run.Empty ? CompactOutcome.Empty : CompactOutcome.Failed);
            lifetimes.TryRemove(run, out _);
        }
    }

    private static void RequestStop(CompactRun run)
    {
        try
        {
            run.Cancellation.Cancel();
            run.Warming?.Cancel();
        }
        catch (ObjectDisposedException) { }
    }

    public async Task<(bool Cancelled, bool TooLate)> StopAsync(Action? requested = null)
    {
        CancelPrewarm();
        CompactRun? run;
        lock (gate)
            run = active;
        if (run is null)
            return (false, false);
        RequestStop(run);
        if (!run.Committed)
            requested?.Invoke();
        await run.PipelineDone.Task;
        bool finish;
        lock (gate)
            finish = ReferenceEquals(active, run) && !run.Applying;
        if (finish)
            await FinishAsync(run);
        await run.Completion.Task;
        return run.Committed ? (false, true) : (true, false);
    }

    /// <param name="sourceTurn">
    /// Started from a tool call of a running turn: the compaction runs under that turn's
    /// busy-turn slot. Otherwise a standalone compaction takes its own slot before claiming busy.
    /// </param>
    public Task<CompactAdmission> StartManualAsync(
        string? guidance = null,
        double? keepPercent = null,
        SessionEntry? sourceTurn = null,
        CancellationToken stopStandalone = default
    ) => StartAsync(guidance, keepPercent, idle: false, sourceTurn, stopStandalone);

    private async Task<CompactAdmission> StartAsync(
        string? guidance,
        double? keepPercent,
        bool idle,
        SessionEntry? sourceTurn = null,
        CancellationToken stopStandalone = default
    )
    {
        ExternalRuntimeState.RequireFoxwarm(hosted, "Foxwarm context compaction");
        if (hosted.Entry.HistoryMutation)
            throw new InvalidOperationException("Session history change is in progress.");
        using var admission = hosted.Entry.AdmitMutation();
        var catalog = models.Capture();
        var snapshot = hosted.Entry.Snapshot();
        var background = SupportsBackground(SessionWait.Text(snapshot.AuthorityEnvelope["model"]), catalog);
        lock (gate)
        {
            if (active is not null)
                return new(true, false, background, false);
        }
        if (!background && (snapshot.Busy || snapshot.Stopping || snapshot.Queue.Any(Ordinary)))
            return new(false, false, false, true);
        CompactRun? run;
        // Runtime publication reads Session state while holding the compact registry gate.
        // Admission takes those gates in the same order.
        lock (gate)
            run = hosted.Entry.WithState(state =>
            {
                if (hosted.Entry.TurnsPaused || hosted.Entry.HistoryMutation
                    || ExternalRuntimeState.IsExternal(state.AuthorityEnvelope))
                    return null;
                snapshot = state.Snapshot();
                var idleDue = idle ? IdleCandidate(snapshot, catalog, LastIdleRequest(snapshot)) : null;
                if (
                    idle
                    && (idleDue is null || idleDue.At > idleClock.GetUtcNow().ToUnixTimeMilliseconds())
                )
                    return null;
                var started = Begin(
                    snapshot,
                    catalog,
                    keepPercent ?? catalog.CompactKeepFraction,
                    background,
                    !background,
                    idle ? "idle" : "manual"
                );
                if (started is not null && sourceTurn == hosted.Entry)
                    started.DrainedFastThread = sourceTurn.FastThread?.TakeFastDrain() == true;
                if (started is not null && idleDue is not null)
                {
                    started.PruneTools = true;
                    lock (idleGate)
                        idleConsumedThrough = Math.Max(idleConsumedThrough, idleDue.Request.StartedAt);
                }
                return started;
            });
        if (run is null)
            return new(true, false, background, false);
        if (background)
        {
            _ = ProduceBackgroundAsync(run, guidance);
            return new(false, true, true, false, run.Completion.Task);
        }
        var entry = hosted.Entry;
        if (!entry.TryClaimProcessor())
        {
            run.PipelineDone.TrySetResult();
            await FinishAsync(run);
            return new(false, false, false, true);
        }
        run.OwnsProcessor = true;
        // A foreground caller owns only this run, including any wait for a tenant slot.
        run.StopRegistration = stopStandalone.Register(() => RequestStop(run));
        var claimed = false;
        var handedOff = false;
        try
        {
            // The tenant's busy-turn limit counts a standalone busy window like a turn: one
            // started outside a turn waits for its own slot, before the busy claim; one started
            // from a turn's tool call uses that turn's slot and never waits behind it.
            if (hosted.Registry.TurnAdmission is { } admit)
            {
                try
                {
                    run.TurnSlot = sourceTurn?.BorrowTurnSlot();
                    if (run.TurnSlot is null)
                    {
                        using var waiting = CancellationTokenSource.CreateLinkedTokenSource(
                            run.Cancellation.Token, hosted.Registry.AdmissionClosed);
                        run.TurnSlot = await admit(waiting.Token);
                    }
                }
                catch (OperationCanceledException) when (
                    run.Cancellation.IsCancellationRequested || hosted.Registry.AdmissionClosed.IsCancellationRequested
                )
                {
                    return new(false, false, false, true);
                }
            }
            try
            {
                claimed = await hosted.Registry.HostFor(hosted.Id).TryClaimBusyAsync();
            }
            catch (AuthorityCommittedException)
            {
                // Busy was durably claimed even though the post-commit step failed.
                claimed = true;
                throw;
            }
            if (!claimed)
                return new(false, false, false, true);
            run.PhaseLease = hosted.BeginCompactPhase();
            _ = RunStandaloneAsync(run, guidance);
            handedOff = true;
            return new(false, true, false, false, run.Completion.Task);
        }
        finally
        {
            if (!handedOff)
                await SettleStandaloneAsync(run, claimed);
        }
    }

    private async Task RunStandaloneAsync(CompactRun run, string? guidance)
    {
        await Task.Yield();
        try
        {
            await PlanAndApplyAwaitedAsync(run, guidance);
        }
        catch (OperationCanceledException) when (run.Cancellation.IsCancellationRequested) { }
        catch (CompactionSnapshotIncompatibleException) { }
        catch (Exception error)
        {
            Report(error);
        }
        finally
        {
            await SettleStandaloneAsync(run, claimed: true);
        }
    }

    private async Task SettleStandaloneAsync(CompactRun run, bool claimed)
    {
        if (claimed)
            try
            {
                await hosted.Entry.SaveLane.ReleaseStandaloneCompactAsync();
            }
            catch (Exception error)
            {
                Report(error);
            }
        hosted.Entry.ReleaseProcessor();
        hosted.Entry.NotifyProcessorReleased();
        run.TurnSlot?.Dispose();
        run.PipelineDone.TrySetResult();
        await FinishAsync(run);
        try
        {
            hosted.PublishStateChanged();
        }
        catch (Exception error)
        {
            Report(error);
        }
        if (!hosted.Registry.Runner.Closing && !hosted.Entry.Retired &&
            (hosted.Entry.HasUnobservedStop || (!hosted.Entry.WithState(state => state.Busy || state.Stopping)
                && hosted.Registry.HasRunnableWork(hosted.Entry))))
            hosted.Registry.Trigger(hosted.Id);
    }

    public async Task<bool> AutoAfterTurnAsync(ChatResult result, bool required = false)
    {
        if (result.ContextCompacted)
            return true;
        var catalog = models.Capture();
        if (!NeedsThresholdMaintenance(result, catalog))
            return false;
        return await StartThresholdAsync(catalog, required);
    }

    private async Task<bool> StartThresholdAsync(HostModels catalog, bool required)
    {
        var snapshot = hosted.Entry.Snapshot();
        var background = SupportsBackground(SessionWait.Text(snapshot.AuthorityEnvelope["model"]), catalog);
        var run = Begin(snapshot, catalog, catalog.CompactKeepFraction, background, false, "threshold");
        if (run is null)
            return false;
        run.BypassBusyPrewarm = required;
        run.DrainedFastThread = hosted.Entry.FastThread?.TakeFastDrain() == true;
        var handedOff = false;
        try
        {
            if (await TryPruneToolsAsync(snapshot, run.Cancellation.Token, run.Keep, catalog))
            {
                run.Committed = true;
                run.PipelineDone.TrySetResult();
                await FinishAsync(run);
                return true;
            }
            if (background)
            {
                handedOff = true;
                _ = ProduceBackgroundAsync(run, null);
                return false;
            }
            run.PhaseLease = hosted.BeginCompactPhase();
            await PlanAndApplyAwaitedAsync(run, null);
        }
        catch (OperationCanceledException) when (run.Cancellation.IsCancellationRequested) { }
        catch (CompactionSnapshotIncompatibleException) { }
        catch (AuthorityCommittedException error)
        {
            run.Committed = true;
            Report(error);
        }
        catch (Exception error)
        {
            Report(error);
        }
        finally
        {
            if (!handedOff)
            {
                run.PipelineDone.TrySetResult();
                await FinishAsync(run);
            }
        }
        return run.Committed;
    }

    internal bool NeedsThresholdMaintenance(ChatResult result) =>
        NeedsThresholdMaintenance(result, models.Capture());

    private bool NeedsThresholdMaintenance(ChatResult result, HostModels catalog)
    {
        var total = UsageTotal(result);
        if (total <= 0 || result.ContextCompacted)
            return false;
        var (threshold, model, history) = hosted.Entry.WithState(state => (
            SessionModelSettings.EffectiveThreshold(state.AuthorityEnvelope, catalog),
            SessionWait.Text(state.AuthorityEnvelope["model"]),
            state.History.Snapshot()
        ));
        if (total > threshold)
            return true;
        // Estimates can start background work, but never introduce a synchronous wait.
        if (result.UnmeasuredFrom is not long from || !SupportsBackground(model, catalog))
            return false;
        var rate = ProviderAudioParts.TokensPerSecondForModel(catalog, catalog.Resolve(model));
        for (var i = history.Count - 1; i >= 0 && history[i].Sequence >= from; i--)
        {
            total += CompactPlannerHistory.EstimatedTokens(history[i].ToJson(), rate);
            if (total > threshold)
                return true;
        }
        return false;
    }

    private static double UsageTotal(ChatResult result)
    {
        var usage = result.Usage ?? result.AssistantMessage?["__meta"]?["usage"] as JsonObject;
        if (CompactCandidateBuilder.Finite(usage?["contextTokens"]) is double context)
            return context;
        return (CompactCandidateBuilder.Finite(usage?["cachedTokens"]) ?? 0)
            + (CompactCandidateBuilder.Finite(usage?["inputTokens"]) ?? 0)
            + (CompactCandidateBuilder.Finite(usage?["outputTokens"]) ?? 0);
    }

    internal async Task BeforeContinuationAsync(
        ChatResult result,
        Func<Func<Task>, Task> consumeQueuedInputs,
        CancellationToken token
    )
    {
        var catalog = models.Capture();
        var limit = hosted.Entry.WithState(state =>
            catalog.Resolve(SessionWait.Text(state.AuthorityEnvelope["model"])).ContextLimit
        );
        var overLimit = UsageTotal(result) > limit;
        try
        {
            var committed = false;
            await consumeQueuedInputs(async () =>
            {
                var outcome = await SafePointAsync(propagateFailure: overLimit);
                committed |= outcome == true;
                if (overLimit && outcome == false)
                {
                    AssertCanContinue();
                    throw new ModelPreparationException(
                        "A completed context compaction did not commit before turn continuation."
                    );
                }
            });
            if (committed)
                return;
            if (!NeedsThresholdMaintenance(result, catalog))
                return;
            var required = overLimit && UsageTotal(result) > hosted.Entry.WithState(state =>
                SessionModelSettings.EffectiveThreshold(state.AuthorityEnvelope, catalog));
            var applied = await StartThresholdAsync(catalog, required);
            if (!required)
                return;
            AssertCanContinue();
            if (applied || await WaitForPendingAsync(token) == CompactOutcome.Committed)
                return;
            throw new ModelPreparationException(
                $"Context compaction did not complete, so this turn stopped before another provider request (previous usage {UsageTotal(result)}, limit {limit})."
            );
        }
        catch (SessionTurnShutdownException)
        {
            throw;
        }
        catch (OperationCanceledException)
            when (token.IsCancellationRequested || hosted.Entry.WithState(state => state.Stopping))
        {
            throw;
        }
        catch (Exception error) when (overLimit && error is not ModelPreparationException)
        {
            throw new ModelPreparationException(
                "Context compaction failed before turn continuation.",
                error
            );
        }

        void AssertCanContinue()
        {
            token.ThrowIfCancellationRequested();
            if (
                hosted.Entry.WithState(state =>
                    state.Stopping || state.Meta["runQueuedAfterStop"]?.GetValue<bool>() == true
                )
            )
                throw new OperationCanceledException(token);
        }
    }

    private async Task<CompactOutcome> WaitForPendingAsync(CancellationToken token)
    {
        CompactRun? pending;
        lock (gate)
        {
            pending = active;
            if (pending is { Background: true, Ready: false })
            {
                pending.BypassBusyPrewarm = true;
                pending.Warming?.Cancel();
            }
        }
        if (pending is null)
            return CompactOutcome.Failed;
        // Stop interrupts this wait, not the planner. The foreground owner must
        // apply a ready plan itself, so never wait for its commit signal here.
        var phaseLease = hosted.BeginCompactPhase();
        try
        {
            await pending.PlanningSettled.Task.WaitAsync(token);
            token.ThrowIfCancellationRequested();
            if (hosted.Entry.WithState(state => state.Stopping || state.Meta["runQueuedAfterStop"]?.GetValue<bool>() == true))
                throw new OperationCanceledException(token);
            if (await SafePointAsync(propagateFailure: true) == true)
                return CompactOutcome.Committed;
            return pending.Empty ? CompactOutcome.Empty : CompactOutcome.Failed;
        }
        finally
        {
            hosted.EndCompactPhase(phaseLease);
        }
    }

    // One instance per ordinary request, including its immediate retries. A fresh
    // Continue or user input starts a new request with its own two opportunities.
    internal sealed class ContextRecovery(SessionCompactor owner)
    {
        private bool attempted;
        private bool exhausted;

        internal async Task<bool> TryRecoverAsync(int? available, CancellationToken token)
        {
            if (exhausted)
                return false;
            var entry = owner.hosted.Entry;
            if (entry.FastThread is { Parallel: true } fast)
                await fast.DrainForCompactionAsync(owner);
            token.ThrowIfCancellationRequested();
            var compacted = false;
            if (!attempted)
            {
                attempted = true;
                try
                {
                    var outcome = await owner.CompactRejectedAsync(token);
                    if (outcome is not (CompactOutcome.Committed or CompactOutcome.Empty))
                        return false;
                    compacted = outcome == CompactOutcome.Committed;
                }
                catch (ModelRequestException error) when (error.ContextRejected)
                {
                    // Even the shortened plan did not fit. The last batch can still
                    // be reduced without a provider or a successful summary.
                }
                token.ThrowIfCancellationRequested();
                if (compacted && (available is null || owner.FitsAfterCompaction(available.Value)))
                    return true;
            }
            exhausted = true;
            var result = await owner.PruneToolsAsync(entry.Snapshot(), token, 0, automatic: false, lastBatch: true);
            return result.Committed || compacted;
        }
    }

    private bool FitsAfterCompaction(int available)
    {
        var snapshot = hosted.Entry.Snapshot();
        var catalog = models.Capture();
        var rate = ProviderAudioParts.TokensPerSecondForModel(catalog,
            catalog.Resolve(SessionWait.Text(snapshot.AuthorityEnvelope["model"])));
        return snapshot.History.Sum(row => CompactPlannerHistory.EstimatedTokens(row.ToJson(), rate)) <= available;
    }

    private async Task<CompactOutcome> CompactRejectedAsync(CancellationToken token)
    {
        var catalog = models.Capture();
        var run = Begin(hosted.Entry.Snapshot(), catalog, catalog.CompactKeepFraction, false, false, "threshold");
        try
        {
            if (run is null)
                return await WaitForPendingAsync(token);
            run.OmitTail = true;
            run.DrainedFastThread = hosted.Entry.FastThread?.TakeFastDrain() == true;
            run.PhaseLease = hosted.BeginCompactPhase();
            await PlanAndApplyAwaitedAsync(run, null);
        }
        catch (OperationCanceledException) when (run?.Cancellation.IsCancellationRequested == true) { }
        catch (CompactionSnapshotIncompatibleException) { }
        catch (Exception error) when (error is not (OperationCanceledException or ModelRequestException { ContextRejected: true }))
        {
            Report(error);
        }
        finally
        {
            if (run is not null)
            {
                run.PipelineDone.TrySetResult();
                await FinishAsync(run);
            }
        }
        return run is null ? CompactOutcome.Failed : await run.Completion.Task;
    }

    private static double KeepTokens(
        SessionSnapshot snapshot,
        IReadOnlyList<JsonObject> history,
        HostModels catalog,
        double keepFraction
    ) =>
        CompactCandidateBuilder.KeepTokens(
            keepFraction,
            SessionModelSettings.EffectiveThreshold(snapshot.AuthorityEnvelope, catalog),
            history
        );

    private static bool SupportsBackground(string? model, HostModels catalog) =>
        !ModelRoutingFingerprint.False(catalog.Resolve(model).Configuration["asyncCompact"]);

    internal static bool Ordinary(QueueItem item) => item.Type != QueueItemType.CompactCommit && item.ScriptRunId is null;

    private async Task PreparePlanAsync(CompactRun run, string? guidance)
    {
        var token = run.Cancellation.Token;
        token.ThrowIfCancellationRequested();
        run.CacheKey = await hosted.Entry.SaveLane.EnsurePromptCacheKeyAsync();
        token.ThrowIfCancellationRequested();
        if (run.PruneTools)
        {
            try
            {
                if (await TryPruneToolsAsync(run.Snapshot, token, run.Keep, run.Catalog))
                {
                    run.Committed = true;
                    return;
                }
            }
            catch (AuthorityCommittedException)
            {
                run.Committed = true;
                throw;
            }
        }
        var rows = run.Snapshot.History.Materialize();
        var candidates = CompactCandidateBuilder.Build(
            rows,
            KeepTokens(run.Snapshot, rows, run.Catalog, run.Keep)
        );
        run.Candidates = candidates;
        if (
            candidates.Split <= 0
            || !candidates.HasWork
                && candidates.Preserved.Count == 0
                && !candidates
                    .History.Take(candidates.Split)
                    .Any(row =>
                        CompactCandidateBuilder.Number(CompactCandidateBuilder.Meta(row)?["seq"])
                            is > 0
                        && !CompactCandidateBuilder.Visible(row)
                    )
        )
        {
            run.Empty = true;
            return;
        }
        run.Plan =
            !candidates.HasWork && candidates.Preserved.Count == 0
                ? new CompactPlan([], new HashSet<long>(), new HashSet<long>())
                : await PlanAsync(
                    run.Snapshot,
                    candidates,
                    guidance,
                    token,
                    run.CacheKey,
                    run.Background
                        ? ModelRequestScope.BackgroundCompactPlan
                        : ModelRequestScope.CompactPlan,
                    run.Catalog.DefaultKey,
                    run
                );
    }

    private async Task ProduceBackgroundAsync(CompactRun run, string? guidance)
    {
        await Task.Yield();
        try
        {
            try
            {
                await PreparePlanAsync(run, guidance);
                if (run.Committed)
                    return;
                if (run.Plan is not null)
                    await PrewarmAsync(run);
            }
            catch (AuthorityCommittedException error) when (run.Committed)
            {
                Report(error);
                return;
            }
            catch (OperationCanceledException) when (run.Cancellation.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception error)
            {
                run.Failure = error;
            }
            run.Cancellation.Token.ThrowIfCancellationRequested();
            lock (gate)
            {
                if (!ReferenceEquals(active, run))
                    return;
                run.Ready = true;
                run.Phase = "enqueueing";
            }
            PublishRuntime(run);
            run.PlanningSettled.TrySetResult();
            await hosted.Entry.SaveLane.PublishCompactWakeAsync(
                run,
                run.Cancellation.Token,
                run.Snapshot.Id
            );
            lock (gate)
                if (ReferenceEquals(active, run) && !run.Applying)
                    run.Phase = "ready";
            PublishRuntime(run);
        }
        catch (OperationCanceledException) when (run.Cancellation.IsCancellationRequested) { }
        catch (CompactionSnapshotIncompatibleException)
        {
            run.Ready = false;
        }
        catch (Exception error)
        {
            Report(error);
            run.Ready = false;
        }
        finally
        {
            run.PlanningSettled.TrySetResult();
            run.PipelineDone.TrySetResult();
            bool finish,
                wake;
            lock (gate)
            {
                var cancelled = run.Cancellation.IsCancellationRequested;
                finish = !run.Applying && (cancelled || !run.Ready);
                wake = ReferenceEquals(active, run) && !run.Applying && !cancelled && run.Ready;
            }
            if (finish)
                await FinishAsync(run);
            else if (
                wake
                && !hosted.Entry.WithState(state => state.Busy || state.Stopping)
                && hosted.Registry.HasRunnableWork(hosted.Entry)
            )
                _ = hosted.StartProcessing();
        }
    }

    // null means no completed job; false means an unapplied job; true means a commit.
    public async Task<bool?> ApplyCompletedAsync(bool propagateFailure = false)
    {
        // The ordinary owner drains the second writer before required maintenance.
        // Leave an optional ready plan in place until both writers have settled.
        if (hosted.Entry.FastThread?.Parallel == true)
            return null;
        CompactRun? run;
        lock (gate)
        {
            run = active;
            if (
                run is not { Ready: true, Applying: false }
                || !(run.Background || run.Submission is not null)
                || run.Cancellation.IsCancellationRequested
            )
                return null;
            run.Applying = true;
            run.Phase = "committing";
        }
        PublishRuntime(run);
        run.PhaseLease = hosted.BeginCompactPhase();
        try
        {
            if (run.Failure is not null)
                throw run.Failure;
            if (run.Plan is not null)
                await ApplyAsync(run);
        }
        catch (OperationCanceledException) when (run.Cancellation.IsCancellationRequested) { }
        catch (CompactionSnapshotIncompatibleException) { }
        catch (Exception error)
        {
            Report(error);
            await hosted.PresentFailureAsync(
                error,
                durable: ReferenceEquals(run.Failure, error),
                source: "compaction",
                operationId: run.OperationId,
                applying: run.Failure is null
            );
            if (propagateFailure)
                throw;
        }
        finally
        {
            await FinishAsync(run);
        }
        return run.Committed;
    }

    public async Task<bool?> SafePointAsync(bool propagateFailure = false)
    {
        var committed = await ApplyCompletedAsync(propagateFailure);
        try
        {
            await hosted.Entry.SaveLane.RemoveCompactWakeAsync(staleOnly: true);
        }
        catch (Exception error)
        {
            Report(error);
            if (propagateFailure)
                throw;
        }
        return committed;
    }

    internal static long[] OrdinaryVisibleSequences(SessionSnapshot snapshot) =>
        TaskProgress.Sequences(snapshot);

    private void CheckpointTaskProgress(SessionSnapshot snapshot)
    {
        if (sessions is null)
            return;
        var sequences = OrdinaryVisibleSequences(snapshot);
        sessions.Tasks.TaskContext(snapshot.Id, sequences, false);
    }

    private async Task PlanAndApplyAwaitedAsync(CompactRun run, string? guidance)
    {
        try
        {
            await PreparePlanAsync(run, guidance);
        }
        catch (ModelRequestException error) when (run.OmitTail && error.ContextRejected)
        {
            throw;
        }
        catch (AuthorityCommittedException) when (run.Committed)
        {
            throw;
        }
        catch (Exception error)
            when (error
                    is not OperationCanceledException
                        and not CompactionSnapshotIncompatibleException
                        and not SessionTurnShutdownException
            )
        {
            await hosted.PresentFailureAsync(error, true, "compaction", run.OperationId);
            throw;
        }
        if (run.Plan is not null)
            try
            {
                await ApplyAsync(run);
            }
            catch (Exception error)
                when (error
                        is not OperationCanceledException
                            and not CompactionSnapshotIncompatibleException
                            and not SessionTurnShutdownException
                )
            {
                await hosted.PresentFailureAsync(
                    error,
                    false,
                    "compaction",
                    run.OperationId,
                    applying: true
                );
                throw;
            }
    }

    private async Task ApplyAsync(CompactRun run)
    {
        run.Cancellation.Token.ThrowIfCancellationRequested();
        lock (gate)
            run.Phase = "committing";
        PublishRuntime(run);
        try
        {
            long archiveMaximum = 0;
            CheckpointTaskProgress(run.Snapshot);
            await hosted.Entry.SaveLane.CommitCompactionAsync(
                state =>
                {
                    if (state.Id != run.Snapshot.Id)
                        throw new CompactionSnapshotIncompatibleException(
                            "Compaction was planned for a previous Session identity."
                        );
                    return PrepareCompact(
                        state,
                        run.Snapshot,
                        run.Candidates!,
                        run.Plan!,
                        archiveMaximum,
                        run.Trigger
                    );
                },
                run.Cancellation.Token,
                async (snapshot, token) =>
                {
                    archiveMaximum = store.Archive.EffectiveBlockHighWater();
                    return await RefreshCommitMemoryAsync(snapshot, token);
                }
            );
            run.Committed = true;
            IdleCompactionCommitted();
            if (run.Submission is null && run.Warming is null)
                _ = PrewarmAsync();
            hosted.PublishStateChanged();
        }
        catch (AuthorityCommittedException)
        {
            run.Committed = true;
            IdleCompactionCommitted();
            hosted.PublishStateChanged();
            throw;
        }
    }

    private async Task<(string Snapshot, bool WebSearch)?> RefreshCommitMemoryAsync(
        SessionSnapshot live,
        CancellationToken token
    )
    {
        var modelId = ConditionalMemory.ReadCurrentModelSnapshotId(
            SessionWait.Text(live.AuthorityEnvelope["persistentMemorySnapshot"]) ?? ""
        );
        if (modelId is null)
        {
            var model = models.Capture().Resolve(SessionWait.Text(live.AuthorityEnvelope["model"]));
            if (model.IsVirtual)
                return null;
            modelId = model.Key;
        }
        var webSearch = memory.WebSearchFor(modelId);
        var snapshot = await memory.BuildAsync(
            hosted.Agent,
            hosted.Id,
            modelId,
            token,
            AgentMemory.Selection(live.AuthorityEnvelope),
            topLevel: AgentMemory.TopLevel(live.AuthorityEnvelope),
            webSearch: webSearch
        );
        return (snapshot, webSearch);
    }
}
