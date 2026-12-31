using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Sessions;

public sealed class SessionEntry
{
    private int processorClaim;
    private int historyMutation;
    private int processorClaimCount;
    private readonly object stateGate = new();
    private CancellationHandle? activeCancellation;
    private long busyClaimVersion;
    private int bestEffortFailures;
    private int postCommitNotificationFailures;
    private int backgroundProcessorFailures;
    private Exception? lastBackgroundProcessorFailure;

    private Exception? identityUnavailable;

    internal void RequireIdentityAuthority()
    {
        if (Volatile.Read(ref identityUnavailable) is { } error)
            throw error;
    }

    internal bool IdentityAvailable => Volatile.Read(ref identityUnavailable) is null;

    private readonly CancellationTokenSource identityLoss = new();
    internal CancellationToken IdentityLossToken => identityLoss.Token;

    internal void MarkIdentityUnavailable(Exception error)
    {
        Volatile.Write(ref identityUnavailable, error);
        identityLoss.Cancel();
    }

    private bool retired;
    internal bool Retired
    {
        get => Volatile.Read(ref retired);
        set
        {
            Volatile.Write(ref retired, value);
            if (value)
                identityLoss.Cancel();
        }
    }
    internal Func<
        LocalSessionTurnHost,
        CancellationToken,
        Task<ChatResult>
    >? ExternalTurn { get; set; }
    internal Action? RevokeExternalRun { get; set; }

    // Owned by the active turn; never part of a persisted snapshot.
    internal bool ProviderContinuationPending { get; set; }
    internal bool HasProcessor => Volatile.Read(ref processorClaim) != 0;
    internal Action<JsonObject, bool>? ToolProgress { get; set; }
    internal Action<Foxwarm.Channels.ChannelTurnProgress>? StructuredProgress { get; set; }

    /// <summary>Who started the current turn: the latest committed input that names a starter.</summary>
    internal ToolEffectInitiator? ActivityInitiator { get; set; }

    /// <summary>
    /// The sequence from which the running turn's tool rows count, set at its first one. Each
    /// row keeps it as display metadata, so a page can group them without reading back.
    /// </summary>
    internal long? TurnStart { get; set; }

    // Input rows the current turn has committed; one busy period can run several turns.
    internal List<JsonObject> TurnInputs { get; } = [];
    // Queue provenance for the same inputs, never copied to history or the model.
    internal List<(string? Session, string? Exec)> TurnReports { get; } = [];

    internal void ClearTurnInputs()
    {
        TurnInputs.Clear();
        TurnReports.Clear();
    }
    internal Func<Exception?, Task>? TurnEnded { get; set; }
    internal Func<Task>? TurnStopped { get; set; }

    /// <summary>Runs after a turn's release committed the <c>llm-failed</c> state.</summary>
    internal Func<Task>? TurnFailed { get; set; }
    internal Func<JsonObject, Task>? AssistantCommitted { get; set; }
    internal Func<Foxwarm.Models.ModelRetryEvent, bool, bool, Task>? RetryPresented { get; set; }
    internal Func<IDisposable>? MutationAdmission { get; set; }
    internal Func<IDisposable>? InputAdmission { get; set; }
    internal Func<bool>? PauseTurns { get; set; }
    internal bool TurnsPaused => PauseTurns?.Invoke() == true;

    internal IDisposable? AdmitMutation()
    {
        RequireIdentityAuthority();
        if (Retired)
            throw new InvalidOperationException("Session owner has retired.");
        return MutationAdmission?.Invoke();
    }

    private static readonly AsyncLocal<TurnScope?> currentTurn = new();

    internal sealed class TurnScope(SessionEntry entry, TurnScope? previous) : IDisposable
    {
        internal readonly SessionEntry Entry = entry;
        internal volatile bool Active = true;
        private IDisposable? slot;
        private int users;
        private bool ownerReleased;

        internal void AttachSlot(IDisposable admitted)
        {
            lock (this)
            {
                slot = admitted;
                users = 1;
            }
        }

        internal IDisposable? BorrowSlot()
        {
            lock (this)
            {
                if (ownerReleased || slot is null)
                    return null;
                users++;
                return new Borrow(this);
            }
        }

        internal void ReleaseOwnerSlot()
        {
            lock (this)
            {
                if (ownerReleased || slot is null)
                    return;
                ownerReleased = true;
                ReleaseSlot();
            }
        }

        private void ReleaseSlot()
        {
            if (--users == 0)
            {
                slot!.Dispose();
                slot = null;
            }
        }

        private sealed class Borrow(TurnScope scope) : IDisposable
        {
            private TurnScope? held = scope;

            public void Dispose()
            {
                if (Interlocked.Exchange(ref held, null) is { } owner)
                    lock (owner)
                        owner.ReleaseSlot();
            }
        }

        public void Dispose()
        {
            Active = false;
            currentTurn.Value = previous;
        }
    }

    internal TurnScope EnterTurnScope()
    {
        var scope = new TurnScope(this, currentTurn.Value);
        currentTurn.Value = scope;
        return scope;
    }

    internal IDisposable? BorrowTurnSlot() =>
        currentTurn.Value is { Active: true } scope && ReferenceEquals(scope.Entry, this)
            ? scope.BorrowSlot() : null;

    internal bool CanSettleDuringShutdown =>
        currentTurn.Value is { Active: true } scope && ReferenceEquals(scope.Entry, this);


    public SessionState State { get; }
    public SessionSaveLane SaveLane { get; }
    internal SessionForeground Foreground { get; }
    public int BestEffortFailureCount => Volatile.Read(ref bestEffortFailures);
    public int ProcessorClaimCount => Volatile.Read(ref processorClaimCount);
    public int PostCommitNotificationFailureCount =>
        Volatile.Read(ref postCommitNotificationFailures);
    public int BackgroundProcessorFailureCount => Volatile.Read(ref backgroundProcessorFailures);
    public Exception? LastBackgroundProcessorFailure =>
        Volatile.Read(ref lastBackgroundProcessorFailure);
    public Action<SessionSnapshot>? Committed { get; set; }
    internal Action<IReadOnlyList<JsonObject>>? HistoryAppended { get; set; }
    internal Action<SessionSnapshot, IReadOnlyList<JsonObject>>? QueueHistoryAppended { get; set; }

    /// <summary>Queued input rows committed to history, by a turn or by a stop.</summary>
    internal Action<IReadOnlyList<JsonObject>>? QueuedInputsAppended { get; set; }

    /// <summary>After an append that recorded message copies to deliver, inside the save lane: it must not wait.</summary>
    internal Action? NotifiesCommitted { get; set; }
    internal Func<Action>? CaptureForegroundRelease { get; set; }

    public SessionEntry(
        SessionState state,
        ISessionAuthorityStore store,
        Func<SessionSnapshot, Task<SessionSnapshot>>? migrateGoal = null
    )
    {
        State = state;
        Foreground = new(this);
        SaveLane = new SessionSaveLane(this, store, migrateGoal);
    }

    public SessionSnapshot Snapshot()
    {
        lock (stateGate)
            return State.Snapshot();
    }

    internal SessionSnapshot SnapshotForPersistence() => Snapshot();

    internal void RecordBestEffortFailure(Exception error) =>
        Interlocked.Increment(ref bestEffortFailures);

    internal void RecordPostCommitNotificationFailure()
    {
        Interlocked.Increment(ref postCommitNotificationFailures);
    }

    public void RecordBackgroundProcessorFailure(Exception error)
    {
        Volatile.Write(ref lastBackgroundProcessorFailure, error);
        Interlocked.Increment(ref backgroundProcessorFailures);
    }

    internal bool HistoryMutation => Volatile.Read(ref historyMutation) != 0;

    internal bool TryBeginHistoryMutation(out bool busy, out QueueItem[] captured)
    {
        lock (stateGate)
        {
            captured = State.Queue.ToArray();
            busy = State.Busy || processorClaim != 0;
            if (historyMutation != 0)
                return false;
            historyMutation = 1;
            if (!busy)
                processorClaim = 1;
            return true;
        }
    }

    internal void EndHistoryMutation(bool ownedProcessor)
    {
        lock (stateGate)
        {
            historyMutation = 0;
            if (ownedProcessor)
                processorClaim = 0;
        }
    }

    public bool TryClaimProcessor()
    {
        using var input = InputAdmission?.Invoke();
        using var admission = AdmitMutation();
        return TryClaimAdmittedProcessor();
    }

    internal bool TryClaimAdmittedProcessor(bool finishCompact = false, bool ordinary = false)
    {
        lock (stateGate)
        {
            if (historyMutation != 0 || !Foreground.CanClaim(ordinary)
                || Interlocked.CompareExchange(ref processorClaim, 1, 0) != 0)
                return false;
            // Publish the claim before checking the pause. A concurrent drain then
            // sees this processor or we leave the input for recovery. Stop still
            // needs a processor to finalize its previously accepted cancellation.
            if (TurnsPaused && !State.Stopping && !finishCompact)
            {
                ReleaseProcessor();
                return false;
            }
            Interlocked.Increment(ref processorClaimCount);
            Foreground.Claimed();
            return true;
        }
    }

    /// <summary>Runs after a processor has been fully released; see <see cref="NotifyProcessorReleased"/>.</summary>
    internal Action? ProcessorReleased { get; set; }
    internal Action? CancelPrewarm { get; set; }

    public void ReleaseProcessor() => Volatile.Write(ref processorClaim, 0);

    /// <summary>
    /// A Stop that its turn or processor did not observe before releasing the claim. Read after
    /// the release: <see cref="BeginStop(bool, out bool)"/> decides under the same gate, so a Stop
    /// either sees the claim released and leaves no mark, or its mark is visible here.
    /// </summary>
    internal bool HasUnobservedStop
    {
        get
        {
            lock (stateGate)
                return State.Stopping && !State.Busy && Volatile.Read(ref processorClaim) == 0;
        }
    }

    /// <summary>
    /// Runs the release observer once the releasing owner has finished its own bookkeeping, so the
    /// observer never widens the window in which a new processor could claim this entry while the
    /// previous one is still registered. Observer failures are recorded, not propagated.
    /// </summary>
    internal void NotifyProcessorReleased()
    {
        try
        {
            ProcessorReleased?.Invoke();
        }
        catch (Exception error)
        {
            RecordBestEffortFailure(error);
        }
    }

    internal T WithState<T>(Func<SessionState, T> action)
    {
        lock (stateGate)
            return action(State);
    }

    internal void WithState(Action<SessionState> action)
    {
        lock (stateGate)
            action(State);
    }

    internal long MarkBusy(bool continuing, out bool llmFailed)
    {
        lock (stateGate)
        {
            llmFailed = State.Meta["llmFailed"]?.GetValue<bool>() == true;
            if (State.Busy || State.Stopping)
                return 0;
            if (continuing || State.Queue.Any(SessionTurnRunner.Deliverable))
                State.Meta.Remove("llmFailed");
            State.Busy = true;
            State.RequestToken = new object();
            State.BusyStartedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            return ++busyClaimVersion;
        }
    }

    internal bool RollbackBusy(long version, bool llmFailed)
    {
        lock (stateGate)
        {
            if (version == 0 || version != busyClaimVersion || !State.Busy)
                return false;
            State.Busy = false;
            State.BusyStartedAt = null;
            if (llmFailed)
                State.Meta["llmFailed"] = true;
            return true;
        }
    }

    internal CancellationHandle? RegisterCancellation(CancellationTokenSource source)
    {
        lock (stateGate)
        {
            if (State.Stopping)
                throw new OperationCanceledException("Session is stopping.");
            if (activeCancellation is not null)
                throw new InvalidOperationException(
                    "An active cancellation handle is already registered."
                );
            var handle = new CancellationHandle(source);
            activeCancellation = handle;
            return handle;
        }
    }

    internal bool ShutdownCancellationRequested { get; private set; }

    internal string ToolCancellationSource =>
        WithState(state =>
            ShutdownCancellationRequested && !state.Stopping
                ? "process shutdown"
                : "Stop or Run queued"
        );

    internal void CancelForShutdown()
    {
        CancellationHandle? handle;
        lock (stateGate)
        {
            if (State.Stopping || activeCancellation is null)
                return;
            ShutdownCancellationRequested = true;
            handle = activeCancellation;
            activeCancellation = null;
            handle.TakenByStop = true;
        }
        try
        {
            handle.Cancel();
        }
        finally
        {
            handle.Dispose();
        }
    }

    internal void ClearCancellation(CancellationHandle handle)
    {
        bool dispose;
        lock (stateGate)
        {
            if (ReferenceEquals(activeCancellation, handle))
            {
                activeCancellation = null;
                dispose = !handle.TakenByStop;
            }
            else
            {
                dispose = false;
            }
        }
        if (dispose)
            handle.Dispose();
    }

    internal CancellationHandle? BeginStop(bool runQueued = false) => BeginStop(runQueued, out _);

    /// <summary>
    /// Marks the Session stopping for its running turn or the admitted processor about to claim it.
    /// With neither (<paramref name="idle"/>), nothing would observe the mark, so none is left:
    /// stopping without busy is not a valid persisted state and would block later input.
    /// </summary>
    internal CancellationHandle? BeginStop(bool runQueued, out bool idle)
    {
        lock (stateGate)
        {
            CancelPrewarm?.Invoke();
            if (!runQueued) State.Meta.Remove(SessionTurnResult.Recipients);
            // A history mutation holds the processor claim without running a turn.
            idle =
                !State.Busy
                && activeCancellation is null
                && (Volatile.Read(ref processorClaim) == 0 || historyMutation != 0);
            if (idle)
                return null;
            State.Stopping = true;
            Foreground.Stopping();
            if (runQueued)
                State.Meta["runQueuedAfterStop"] = true;
            else
                State.Meta.Remove("runQueuedAfterStop");
            var handle = activeCancellation;
            if (handle is not null)
            {
                activeCancellation = null;
                handle.TakenByStop = true;
            }
            return handle;
        }
    }

    // Scheduling seam after the successful canonical save and before its append-owned notification.
    internal Func<Task>? BeforeCanonicalNotification { get; set; }

    internal void InvokeHistoryAppended(IReadOnlyList<JsonObject> messages) =>
        HistoryAppended?.Invoke(messages);

    internal void InvokeCommitted(SessionSnapshot snapshot) => Committed?.Invoke(snapshot);

    /// <summary>Notifies observers of an already durable change; an observer failure is recorded, never rolled back.</summary>
    internal void InvokePostCommitNotification(SessionSnapshot snapshot)
    {
        try
        {
            Committed?.Invoke(snapshot);
        }
        catch (Exception)
        {
            RecordPostCommitNotificationFailure();
        }
    }

    internal volatile SessionSteering? Steering;
    internal FastThreadTurn? FastThread { get; set; }

    internal void InvokeQueuedCommitted(
        SessionSnapshot snapshot,
        IReadOnlyList<JsonObject>? appendedMessages = null
    )
    {
        try
        {
            Steering?.Notify();
            if (appendedMessages is not null && QueueHistoryAppended is { } batch)
                batch(snapshot, appendedMessages);
            else
                Committed?.Invoke(snapshot);
        }
        catch (Exception)
        {
            RecordPostCommitNotificationFailure();
        }
    }
}
