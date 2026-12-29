using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Telemetry;

namespace Foxwarm.Sessions;

public sealed class SessionTurnRunner
{
    private readonly SessionRegistry registry;
    private readonly LocalSessionTurnHostFactory hosts;

    internal SessionTurnRunner(SessionRegistry registry, LocalSessionTurnHostFactory hosts)
    {
        this.registry = registry;
        this.hosts = hosts;
    }

    private readonly object lifecycle = new();
    private readonly Dictionary<SessionEntry, TaskCompletionSource> processors = new();
    private readonly CancellationTokenSource providerShutdown = new();
    private volatile bool closing;
    private Task? shutdown;

    internal bool Closing => closing;

    internal void CloseAdmission()
    {
        lock (lifecycle)
            closing = true;
    }

    internal void CancelPendingProvider() => providerShutdown.Cancel();

    internal void AssertCanContinue()
    {
        if (closing)
            throw new SessionTurnShutdownException();
    }

    internal static readonly TimeSpan ShutdownGrace = TimeSpan.FromSeconds(5);
    internal static readonly TimeSpan CancellationGrace = TimeSpan.FromSeconds(5);

    internal Task ShutdownAsync(
        TimeSpan? grace = null,
        TimeSpan? cancellation = null,
        Action<SessionEntry>? cancelForeground = null
    )
    {
        CloseAdmission();
        CancelPendingProvider();
        lock (lifecycle)
        {
            return shutdown ??= DrainAsync(
                processors.Values.Select(value => value.Task).ToArray(),
                grace ?? ShutdownGrace,
                cancellation ?? CancellationGrace,
                cancelForeground
            );
        }
    }

    private async Task DrainAsync(
        Task[] accepted,
        TimeSpan grace,
        TimeSpan cancellation,
        Action<SessionEntry>? cancelForeground
    )
    {
        var settled = Task.WhenAll(accepted);
        try
        {
            await settled.WaitAsync(grace).ConfigureAwait(false);
            return;
        }
        catch (TimeoutException) { }
        SessionEntry[] current;
        lock (lifecycle)
            current = processors.Keys.ToArray();
        foreach (var entry in current)
        {
            entry.CancelForShutdown();
            cancelForeground?.Invoke(entry);
        }
        try
        {
            await settled.WaitAsync(cancellation).ConfigureAwait(false);
        }
        catch (TimeoutException error)
        {
            throw new SessionTurnDrainException(error);
        }
    }

    public async Task ProcessQueueAsync(
        string sessionId,
        bool retry = false,
        Action? admitted = null
    )
    {
        var entry = registry.GetRequired(sessionId);
        if (closing)
        {
            if (retry)
                throw new SessionTurnShutdownException();
            return;
        }
        IDisposable? input;
        try
        {
            input = entry.InputAdmission?.Invoke();
        }
        catch (AgentFrozenException) when (!retry)
        {
            return;
        }
        using var admissionScope = input;
        var admission = entry.AdmitMutation();
        TaskCompletionSource? settled = null;
        try
        {
            var finishCompact = !retry && entry.TurnsPaused
                && registry.HasCompletedCompact?.Invoke(entry) == true;
            lock (lifecycle)
            {
                if (closing)
                {
                    if (retry)
                        throw new SessionTurnShutdownException();
                }
                else if (entry.TryClaimAdmittedProcessor(finishCompact, ordinary: !retry))
                {
                    settled = new(TaskCreationOptions.RunContinuationsAsynchronously);
                    processors.Add(entry, settled);
                }
                else if (retry)
                    throw new InvalidOperationException("Session is already running.");
            }
        }
        catch
        {
            admission?.Dispose();
            throw;
        }
        if (settled is null)
        {
            admission?.Dispose();
            return;
        }
        admission?.Dispose();
        await RunProcessorAsync(sessionId, entry, settled, retry, admitted).ConfigureAwait(false);
    }

    // Waits for a busy-turn slot under the Session's cancellation registration, so Stop and
    // shutdown cancel the wait as they cancel a running turn; null when either ended it.
    private async Task<IDisposable?> AdmitTurnAsync(
        SessionEntry entry,
        Func<CancellationToken, ValueTask<IDisposable>> admit
    )
    {
        var waiting = new CancellationTokenSource();
        CancellationHandle handle;
        try
        {
            handle = entry.RegisterCancellation(waiting)!;
        }
        catch (OperationCanceledException)
        {
            waiting.Dispose();
            return null;
        }
        try
        {
            var slot = admit(handle.Token);
            if (!slot.IsCompleted)
                try
                {
                    registry.TurnAdmissionWaiting?.Invoke();
                }
                catch (Exception error)
                {
                    entry.RecordBestEffortFailure(error);
                }
            return await slot.ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (handle.Token.IsCancellationRequested)
        {
            return null;
        }
        finally
        {
            entry.ClearCancellation(handle);
        }
    }

    private async Task RunProcessorAsync(
        string sessionId,
        SessionEntry entry,
        TaskCompletionSource settled,
        bool retry,
        Action? admitted
    )
    {
        var turnScope = entry.EnterTurnScope();
        var foreground = entry.Foreground;
        IDisposable? turnSlot = null;
        var claimed = false;
        var ranTurn = false;
        var failed = false;
        var interrupted = false;
        var turnSelected = retry;
        var suspended = false;
        var llmFailed = false;
        // The last model turn ended without a wait or failure, so held when-idle input may follow.
        var completed = false;
        Exception? escapingError = null;
        Exception? turnError = null;
        try
        {
            // A previous processor can have lost its settlement save while the owner stayed hot.
            await entry.SaveLane.RecoverThreadToolsAsync().ConfigureAwait(false);
            if (retry)
                entry.WithState(state =>
                {
                    if (state.Busy || state.Stopping)
                        throw new InvalidOperationException("Session is already running.");
                    if (SessionRuntimeState.WaitProjection(state.Meta) is not null)
                        throw new SessionContinuationUnavailableException(
                            "Session is waiting and cannot be continued manually."
                        );
                    if (
                        ExternalRuntimeState.IsExternal(state.AuthorityEnvelope)
                            ? !ExternalRuntimeState.CanContinue(
                                state.AuthorityEnvelope,
                                state.Queue.Any(Deliverable)
                            )
                            : !SessionContinuation.IsIncomplete(state.History)
                    )
                        throw new SessionContinuationUnavailableException();
                });
            var host = hosts.For(entry);
            // The tenant's busy-turn limit, before the busy claim: a waiting Session stays not
            // busy and keeps its queued input; Stop and shutdown end the wait.
            var entered = registry.TurnAdmission is not { } admitTurn
                || (turnSlot = await AdmitTurnAsync(entry, admitTurn).ConfigureAwait(false)) is not null;
            if (turnSlot is not null)
                turnScope.AttachSlot(turnSlot);
            claimed = entered && await host.TryClaimBusyAsync(continuing: retry).ConfigureAwait(false);
            if (!claimed)
            {
                // A Stop that no running turn observed: it arrived after this processor was
                // admitted but before it claimed busy, or after a previous turn last checked for
                // it. This processor holds the only claim, so it finalizes the Stop as a turn
                // would; otherwise Stopping refuses every later claim while runnable input
                // retriggers processors without end.
                if (
                    entry.WithState(state => state.Stopping && !state.Busy)
                    && !await ResumeQueuedOverrideAsync(entry).ConfigureAwait(false)
                )
                    await host.FinalizeStoppedAsync().ConfigureAwait(false);
                return;
            }
            ranTurn = true;
            admitted?.Invoke();
            var retryPending =
                retry
                && !entry.WithState(state =>
                    ExternalRuntimeState.IsExternal(state.AuthorityEnvelope)
                    && state.Queue.Any(Deliverable)
                );
            while (true)
            {
                if (entry.WithState(state => state.Stopping))
                {
                    if (await ResumeQueuedOverrideAsync(entry).ConfigureAwait(false))
                    {
                        AssertCanContinue();
                        continue;
                    }
                    await host.FinalizeStoppedAsync().ConfigureAwait(false);
                    claimed = false;
                    break;
                }
                AssertCanContinue();
                await host.SafePointAsync().ConfigureAwait(false);
                if (entry.TurnsPaused && !retryPending)
                    break;
                IReadOnlyList<QueueItem>? batch = null;
                if (retryPending)
                {
                    foreground.EndPrevious();
                    retryPending = false;
                    await entry.SaveLane.ClearWaitAsync().ConfigureAwait(false);
                    if (registry.OnTurnStarting is not null)
                        await registry.OnTurnStarting(entry).ConfigureAwait(false);
                }
                else
                {
                    if (
                        entry.WithState(state => SessionWait.Current(state.Meta) is not null)
                        && !registry.HasRunnableWork(entry)
                    )
                        break;
                    // About to go idle: held when-idle input becomes ordinary input and runs now.
                    if (
                        !entry.WithState(state => state.Queue.Any(Deliverable))
                        && !(
                            completed
                            && entry.WithState(state => state.Queue.Any(item => item.Held))
                            && await entry.SaveLane.ReleaseHeldAsync().ConfigureAwait(false)
                        )
                    )
                        break;
                    foreground.EndPrevious();
                    if (registry.OnTurnStarting is not null)
                        await registry.OnTurnStarting(entry).ConfigureAwait(false);
                    await entry.SaveLane.SaveBestEffortAsync().ConfigureAwait(false);
                    await host.SafePointAsync().ConfigureAwait(false);
                    AssertCanContinue();
                    batch = DrainLeading(entry);
                    if (batch.Count == 0)
                        break;
                    turnSelected = true;
                }
                var turnId = Guid.NewGuid().ToString();
                foreground.Start(turnId, ordinary: batch is not null);
                // A continued turn keeps the inputs it had.
                if (batch is not null)
                    entry.TurnInputs.Clear();
                using var span = registry.Traces?.StartRun(sessionId, turnId);
                try
                {
                    if (
                        batch is not null
                        && !await host.AppendQueuedInputsAsync(batch).ConfigureAwait(false)
                    )
                    {
                        turnSelected = false;
                        foreground.Seal(ForegroundEnding.NotStarted);
                        FoxwarmTraces.End(span, "cancelled");
                        continue;
                    }
                    AssertCanContinue();
                }
                catch (Exception error)
                {
                    FoxwarmTraces.End(
                        span,
                        error is SessionTurnShutdownException ? "cancelled" : "failed",
                        error.GetType().Name
                    );
                    throw;
                }
                try
                {
                    completed = false;
                    var result = await host.ChatAsync(turnId, providerShutdown.Token)
                        .ConfigureAwait(false);
                    foreground.Seal(SessionForeground.Outcome(result));
                    completed = !result.Suspended;
                    if (completed)
                        await NotifyResultAsync(entry, host.RecordResult());
                    if (
                        (result.AssistantMessage is not null || result.Usage is not null)
                        && !closing
                        && registry.OnTurnCompleted is not null
                    )
                        await registry.OnTurnCompleted(entry, result).ConfigureAwait(false);
                    turnSelected = false;
                    suspended = result.Suspended;
                    if (span is not null)
                    {
                        var stopped = entry.WithState(state =>
                            state.Stopping || entry.ShutdownCancellationRequested
                        );
                        FoxwarmTraces.End(
                            span,
                            stopped ? "cancelled"
                                : suspended ? "suspended"
                                : "completed",
                            stopped ? nameof(OperationCanceledException) : null
                        );
                    }
                    if (result.Terminal || closing)
                        break;
                }
                catch (OperationCanceledException) when (entry.WithState(state => state.Stopping))
                {
                    FoxwarmTraces.End(span, "cancelled", nameof(OperationCanceledException));
                    if (await ResumeQueuedOverrideAsync(entry).ConfigureAwait(false))
                    {
                        AssertCanContinue();
                        // Retry preparation may have committed the selected inputs before Run queued canceled it.
                        retryPending = entry.WithState(state =>
                            !state.Queue.Any(Deliverable)
                            && SessionContinuation.IsIncomplete(state.History)
                        );
                        continue;
                    }
                    await host.FinalizeStoppedAsync().ConfigureAwait(false);
                    claimed = false;
                    break;
                }
                catch (SessionTurnShutdownException)
                {
                    FoxwarmTraces.End(span, "cancelled", nameof(SessionTurnShutdownException));
                    interrupted = true;
                    break;
                }
                catch (OperationCanceledException)
                    when (closing && entry.ShutdownCancellationRequested)
                {
                    FoxwarmTraces.End(span, "cancelled", nameof(OperationCanceledException));
                    interrupted = true;
                    break;
                }
                catch (Foxwarm.Tools.ToolAuthorizationUnavailableException error)
                {
                    foreground.Seal(ForegroundEnding.Failed);
                    FoxwarmTraces.End(span, "failed", error.GetType().Name);
                    failed = true; // This terminal outcome must not immediately consume/retrigger queued work.
                    turnError = error;
                    entry.RecordBackgroundProcessorFailure(error);
                    if (registry.OnTurnFailure is not null)
                        await registry.OnTurnFailure(error, true).ConfigureAwait(false);
                    break;
                }
                catch (AuthorityCommittedException error)
                {
                    FoxwarmTraces.End(span, "failed", error.GetType().Name);
                    throw;
                }
                catch (Exception error)
                {
                    if (
                        closing
                        && entry.WithState(state =>
                            ExternalRuntimeState.IsExternal(state.AuthorityEnvelope)
                        )
                    )
                    {
                        FoxwarmTraces.End(span, "cancelled", error.GetType().Name);
                        interrupted = true;
                        break;
                    }
                    FoxwarmTraces.End(span, "failed", error.GetType().Name);
                    // The current turn does not auto-retry a chat failure, but an HTTP host
                    // must be able to report its terminal outcome rather than imply success.
                    failed =
                        error is Foxwarm.Models.ModelPreparationException
                        || entry.WithState(state =>
                            ExternalRuntimeState.IsExternal(state.AuthorityEnvelope)
                        );
                    llmFailed =
                        error
                            is Foxwarm.Models.ModelRequestException
                            {
                                Scope: Foxwarm.Models.ModelRequestScope.Canonical,
                                Final.Final: true,
                            };
                    foreground.Seal(error switch
                    {
                        ToolLoopLimitException => ForegroundEnding.MaxTurnRequests,
                        Foxwarm.Models.ModelRequestException { Stop: ModelStop.MaxTokens } when llmFailed =>
                            ForegroundEnding.MaxTokens,
                        Foxwarm.Models.ModelRequestException { Stop: ModelStop.Refusal } when llmFailed =>
                            ForegroundEnding.Refusal,
                        _ => ForegroundEnding.Failed,
                    }, llmFailed);
                    turnError = error;
                    entry.RecordBackgroundProcessorFailure(error);
                    // Retry-notice persistence is best-effort; an unrepresented model failure uses temporary presentation.
                    if (registry.OnTurnFailure is not null)
                        await registry
                            .OnTurnFailure(error, error is not Foxwarm.Models.ModelRequestException)
                            .ConfigureAwait(false);
                    if (llmFailed && entry.WithState(state => state.Stopping))
                    {
                        FoxwarmTraces.End(span, "cancelled", error.GetType().Name);
                        llmFailed = false;
                        turnError = null;
                        if (await ResumeQueuedOverrideAsync(entry).ConfigureAwait(false))
                        {
                            AssertCanContinue();
                            retryPending = entry.WithState(state =>
                                !state.Queue.Any(Deliverable)
                                && SessionContinuation.IsIncomplete(state.History)
                            );
                            continue;
                        }
                        await host.FinalizeStoppedAsync().ConfigureAwait(false);
                        claimed = false;
                    }
                    break;
                }
            }
        }
        catch (SessionTurnShutdownException)
        {
            if (
                claimed
                && entry.WithState(state => state.Stopping)
                && !await ResumeQueuedOverrideAsync(entry).ConfigureAwait(false)
            )
            {
                await hosts.For(entry).FinalizeStoppedAsync().ConfigureAwait(false);
                claimed = false;
            }
            else
                interrupted = claimed && turnSelected;
        }
        catch (Exception error)
        {
            failed = true;
            escapingError = error;
            throw;
        }
        finally
        {
            try
            {
                try
                {
                    if (claimed && !interrupted)
                    {
                        var host = hosts.For(entry);
                        // A Stop accepted after the loop last checked for it (for example at the
                        // final safe point) is finished as the loop would have finished it.
                        if (
                            !failed
                            && entry.WithState(state => state.Stopping)
                            && !await ResumeQueuedOverrideAsync(entry).ConfigureAwait(false)
                        )
                            await host.FinalizeStoppedAsync().ConfigureAwait(false);
                        else
                            await host.ReleaseBusyAsync(
                                    llmFailed,
                                    releaseHeld: completed && !failed && !llmFailed,
                                    turnError: escapingError ?? turnError
                                )
                                .ConfigureAwait(false);
                    }
                }
                catch (Exception error)
                {
                    escapingError = error;
                    throw;
                }
                finally
                {
                    if (registry.OnProcessorFinalizing is { } finalizing)
                        await finalizing(entry, escapingError, interrupted, suspended)
                            .ConfigureAwait(false);
                }
            }
            catch (Exception error)
            {
                failed = true;
                escapingError = error;
                throw;
            }
            finally
            {
                // Claims are taken under the lifecycle lock, so releasing the claim together with the
                // registration keeps a concurrent start from claiming an entry that is still registered.
                lock (lifecycle)
                {
                    processors.Remove(entry);
                    entry.ReleaseProcessor();
                    // A follow-up submitted on observing the end can reserve immediately. The
                    // next processor still cannot publish a start ahead of this local marker.
                    foreground.End(
                        interrupted || closing ? ForegroundEnding.Shutdown : ForegroundEnding.NotStarted,
                        escapingError is not null
                    );
                }
                // The busy-turn slot goes after the claim, so its waiters find this Session idle.
                if (turnSlot is not null)
                    turnScope.ReleaseOwnerSlot();
                try
                {
                    // A Stop that arrived after the checks above, while the claim was still held,
                    // goes to a new processor, which finalizes it. A processor that only tried to
                    // finalize a Stop and failed does not retrigger itself.
                    if (
                        !closing
                        && entry.WithState(state => !state.Busy)
                        && (
                            (!failed && registry.HasRunnableWork(entry))
                            || ((!failed || ranTurn) && entry.HasUnobservedStop)
                        )
                    )
                        registry.Trigger(sessionId);
                }
                finally
                {
                    entry.NotifyProcessorReleased();
                    turnScope.Dispose();
                    settled.TrySetResult();
                }
            }
        }
    }

    private async Task NotifyResultAsync(SessionEntry entry, long? time)
    {
        var viewers = SessionTurnResult.Viewers(entry.TurnInputs);
        if (viewers.Length == 0 && entry.WithState(s => s.Meta[SessionTurnResult.Recipients] is null)) return;
        bool moreWork;
        try { moreWork = registry.HasActiveChildren is { } active && await active(); }
        catch (Exception) { return; } // A catalog failure must not fail the turn.
        var alert = entry.WithState(state =>
        {
            if (state.Stopping || SessionWait.Current(state.Meta) is not null) return null;
            SessionTurnResult.Remember(state.Meta, viewers);
            if (time.HasValue) return SessionTurnResult.Finish(state.Meta, time.Value, moreWork);
            if (!moreWork) state.Meta.Remove(SessionTurnResult.Recipients);
            return null;
        });
        if (alert is not null) registry.OnResult?.Invoke(alert);
    }

    /// <summary>Queued input a drain may take now: everything but compact wakes and held when-idle input.</summary>
    internal static bool Deliverable(QueueItem item) =>
        SessionCompactor.Ordinary(item) && !item.Held;

    internal static IReadOnlyList<QueueItem> DrainLeading(SessionEntry entry)
    {
        return entry.WithState(state =>
        {
            // Applies to steering, retries and tool continuations as well as
            // the next ordinary turn of an already-admitted processor.
            if (entry.TurnsPaused)
                return Array.Empty<QueueItem>();
            return (IReadOnlyList<QueueItem>)
                (
                    ExternalRuntimeState.IsExternal(state.AuthorityEnvelope)
                        ? state.Queue.Where(Deliverable).Take(1)
                        : state.Queue.Where(Deliverable)
                ).ToArray();
        });
    }

    private static async Task<bool> ResumeQueuedOverrideAsync(SessionEntry entry)
    {
        entry.WithState(state => DeferredQueueInput.Mark(state.Queue));
        var resume = entry.WithState(state =>
        {
            if (state.Meta["runQueuedAfterStop"]?.GetValue<bool>() != true)
                return false;
            state.Meta.Remove("runQueuedAfterStop");
            state.Stopping = false;
            return true;
        });
        if (resume)
        {
            await entry.SaveLane.ClearWaitAsync().ConfigureAwait(false);
            // Run queued runs everything queued, including held when-idle input.
            await entry.SaveLane.ReleaseHeldAsync().ConfigureAwait(false);
            await entry.SaveLane.SaveBestEffortAsync().ConfigureAwait(false);
            entry.Foreground.End(ForegroundEnding.Cancelled);
        }
        return resume;
    }
}
