using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Sessions;

public sealed class LocalSessionTurnHostFactory
{
    private readonly ISessionAuthorityStore store;
    private readonly IChatService chat;
    private readonly ITurnToolExecutor tools;
    private readonly int maxToolIterations;
    private readonly Func<long> clock;
    private readonly Func<SessionEntry, Task>? safePoint;
    private readonly Func<SessionEntry, Task>? retrySafePoint;
    private readonly Func<SessionEntry, string?>? parentSessionResolver;
    private readonly Action? assertCanContinue;
    private readonly Func<bool>? closing;
    private readonly Func<SessionEntry, string, string, Task>? childReportMissing;
    private readonly Func<
        SessionEntry,
        ChatResult,
        Func<Func<Task>, Task>,
        CancellationToken,
        Task
    >? beforeContinuation;

    public LocalSessionTurnHostFactory(
        ISessionAuthorityStore store,
        IChatService chat,
        ITurnToolExecutor tools,
        int maxToolIterations,
        Func<long>? clock = null,
        Func<SessionEntry, Task>? safePoint = null,
        Func<SessionEntry, Task>? retrySafePoint = null,
        Func<SessionEntry, string?>? parentSessionResolver = null,
        Func<
            SessionEntry,
            ChatResult,
            Func<Func<Task>, Task>,
            CancellationToken,
            Task
        >? beforeContinuation = null,
        Action? assertCanContinue = null,
        Func<bool>? closing = null,
        Func<SessionEntry, string, string, Task>? childReportMissing = null
    )
    {
        this.store = store;
        this.chat = chat;
        this.tools = tools;
        this.maxToolIterations = maxToolIterations;
        this.clock = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        this.safePoint = safePoint;
        this.retrySafePoint = retrySafePoint;
        this.parentSessionResolver = parentSessionResolver;
        this.beforeContinuation = beforeContinuation;
        this.assertCanContinue = assertCanContinue;
        this.closing = closing;
        this.childReportMissing = childReportMissing;
    }

    public LocalSessionTurnHost For(SessionEntry entry) =>
        new(
            entry,
            store,
            chat,
            tools,
            maxToolIterations,
            clock,
            () => safePoint?.Invoke(entry) ?? Task.CompletedTask,
            () => retrySafePoint?.Invoke(entry) ?? safePoint?.Invoke(entry) ?? Task.CompletedTask,
            parentSessionResolver is null ? null : () => parentSessionResolver(entry),
            beforeContinuation is null
                ? null
                : (result, consume, token) => beforeContinuation(entry, result, consume, token),
            assertCanContinue,
            closing,
            childReportMissing is null
                ? null
                : (parent, reply) => childReportMissing(entry, parent, reply)
        );
}

public sealed class SessionRegistry
{
    private readonly ConcurrentDictionary<string, SessionEntry> entries = new();
    private readonly LocalSessionTurnHostFactory hosts;
    private readonly SessionTurnRunner runner;
    private readonly SessionIngress ingress;
    private readonly SessionControl control;
    private readonly Func<SessionSnapshot, Task<SessionSnapshot>>? migrateGoal;

    public SessionRegistry(
        ISessionAuthorityStore store,
        IChatService chat,
        ITurnToolExecutor? tools = null,
        int maxToolIterations = 5000,
        Func<long>? clock = null,
        Func<SessionSnapshot, Task<SessionSnapshot>>? migrateGoal = null,
        Func<SessionEntry, string?>? parentSessionResolver = null
    )
    {
        this.migrateGoal = migrateGoal;
        Store = store;
        hosts = new LocalSessionTurnHostFactory(
            store,
            chat,
            tools ?? new UnsupportedTurnToolExecutor(),
            maxToolIterations,
            clock,
            entry =>
                OnSafePoint?.Invoke(entry)
                ?? entry.SaveLane.RemoveCompactWakeAsync(staleOnly: true),
            entry =>
                OnRetrySafePoint?.Invoke(entry)
                ?? OnSafePoint?.Invoke(entry)
                ?? entry.SaveLane.RemoveCompactWakeAsync(staleOnly: true),
            parentSessionResolver,
            async (entry, result, consume, token) =>
            {
                if (OnBeforeContinuation is not null)
                    await OnBeforeContinuation(entry, result, consume, token);
                else
                {
                    await consume(() =>
                        OnSafePoint?.Invoke(entry)
                        ?? entry.SaveLane.RemoveCompactWakeAsync(staleOnly: true)
                    );
                    if (OnTurnCompleted is not null)
                        await OnTurnCompleted(entry, result);
                }
            },
            () => Runner.AssertCanContinue(),
            () => Runner.Closing,
            (entry, parent, reply) =>
                OnChildReportMissing?.Invoke(entry, parent, reply) ?? Task.CompletedTask
        );
        runner = new SessionTurnRunner(this, hosts);
        ingress = new SessionIngress(this);
        control = new SessionControl(this);
    }

    public SessionIngress Ingress => ingress;
    public SessionControl Control => control;
    public SessionTurnRunner Runner => runner;
    internal Foxwarm.Telemetry.FoxwarmTraces? Traces { get; init; }

    public LocalSessionTurnHost HostFor(string sessionId) => hosts.For(GetRequired(sessionId));

    internal bool MasterNode { get; init; } = true;
    internal RuntimeTimeZone Clock { get; init; } = new();

    public Func<string, Task>? TriggerOverride { get; set; }
    internal Func<Exception, bool, Task>? OnTurnFailure { get; set; }
    public Func<SessionEntry, Task>? OnTurnStarting { get; set; }
    public Func<SessionEntry, ChatResult, Task>? OnTurnCompleted { get; set; }

    /// <summary>Delivers the missing-report notice to the parent: entry, parent ID, last reply.</summary>
    internal Func<SessionEntry, string, string, Task>? OnChildReportMissing { get; set; }
    internal Func<SessionEntry, Exception?, bool, bool, Task>? OnProcessorFinalizing { get; set; }
    /// <summary>
    /// A busy-turn slot (the tenant's limit) a processor waits for before it claims busy; null
    /// admits at once.
    /// </summary>
    internal CancellationToken AdmissionClosed { get; set; }
    internal Action? TurnAdmissionWaiting { get; set; }
    internal Func<CancellationToken, ValueTask<IDisposable>>? TurnAdmission { get; set; }

    public Func<SessionEntry, Task>? OnSafePoint { get; set; }
    public Func<SessionEntry, Task>? OnRetrySafePoint { get; set; }
    public Func<
        SessionEntry,
        ChatResult,
        Func<Func<Task>, Task>,
        CancellationToken,
        Task
    >? OnBeforeContinuation { get; set; }
    public Func<SessionEntry, bool>? HasCompletedCompact { get; set; }

    internal bool HasRunnableWork(SessionEntry entry) =>
        HasCompletedCompact?.Invoke(entry) == true
        || entry.WithState(state =>
            state.Queue.Any(item =>
                item.Trigger
                && (item.Type != QueueItemType.CompactCommit || item.CompactOwner is null)
            )
        );

    internal ISessionAuthorityStore Store { get; }

    internal Func<string, JsonObject, string, JsonObject>? HistoryRedaction { get; set; }

    internal Action? SessionMcpActivated { get; set; }

    /// <summary>Completes when no channel is still restoring the Session's MCP mount (bounded).</summary>
    internal Func<Task>? MountGate { get; set; }

    public SessionEntry Add(string sessionId, SessionSnapshot? snapshot = null)
    {
        var state = new SessionState(sessionId)
        {
            HistoryRedaction = HistoryRedaction,
            MasterNode = MasterNode,
            Clock = Clock,
            SessionMcpActivated = SessionMcpActivated,
        };
        if (snapshot is not null)
            Restore(state, snapshot);
        var entry = new SessionEntry(state, Store, migrateGoal);
        if (!entries.TryAdd(sessionId, entry))
            throw new InvalidOperationException($"Session '{sessionId}' already exists.");
        return entry;
    }

    internal void BindIdentity(string id, SessionEntry entry)
    {
        if (!entries.TryAdd(id, entry) && !ReferenceEquals(entries[id], entry))
            throw new InvalidOperationException(
                "Session registry identity belongs to another lifetime."
            );
    }

    public async Task<SessionEntry> LoadOrAddAsync(
        string sessionId,
        CancellationToken cancellationToken = default
    )
    {
        if (entries.TryGetValue(sessionId, out var existing))
            return existing;
        var snapshot = await Store.LoadAsync(sessionId, cancellationToken).ConfigureAwait(false);
        return Add(sessionId, snapshot);
    }

    public SessionEntry GetRequired(string sessionId) =>
        entries.TryGetValue(sessionId, out var entry)
            ? entry
            : throw new KeyNotFoundException($"Session '{sessionId}' not found.");

    internal void Trigger(string sessionId) => _ = TriggerAsync(sessionId);

    internal Task TriggerAsync(string sessionId) =>
        TriggerOverride is not null
            ? TriggerOverride(sessionId)
            : ObserveTriggeredProcessorAsync(sessionId, Runner.ProcessQueueAsync(sessionId));

    public Task TriggerProcessingAsync(string sessionId) => Runner.ProcessQueueAsync(sessionId);

    private async Task ObserveTriggeredProcessorAsync(string sessionId, Task processing)
    {
        try
        {
            await processing.ConfigureAwait(false);
        }
        catch (Exception error)
        {
            GetRequired(sessionId).RecordBackgroundProcessorFailure(error);
        }
    }

    private static void Restore(SessionState state, SessionSnapshot snapshot)
    {
        state.History.Reset(snapshot.History);
        state.Queue.AddRange(snapshot.Queue.Select(i => i.CloneItem()));
        state.Busy = snapshot.Busy;
        state.BusyStartedAt = snapshot.BusyStartedAt;
        state.Stopping = snapshot.Stopping;
        state.NextMessageSeq = snapshot.NextMessageSeq;
        state.HistoryVersion = snapshot.HistoryVersion;
        foreach (var property in snapshot.Meta)
            state.Meta[property.Key] = property.Value?.DeepClone();
        foreach (var property in snapshot.AuthorityEnvelope)
            state.AuthorityEnvelope[property.Key] = property.Value?.DeepClone();
    }
}
