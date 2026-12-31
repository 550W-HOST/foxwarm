using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Sessions;

internal sealed partial class SessionOwner
{
    private readonly ConcurrentDictionary<long, Task> running = new();
    private readonly ConcurrentDictionary<long, SseSubscription> listeners = new();
    internal event Action<SessionRuntimeEvent>? Changed;
    internal Action<SessionRuntimeEvent, JsonObject?>? ChangedProjection { get; set; }
    private long nextListener;
    private long nextRun;
    private int lastReportedFailureCount;
    private readonly HostModels models;
    internal Func<string, SessionMetadata?>? ResolveAncestry { get; set; }
    internal string? SnapshotRefreshWarning { get; set; }

    internal sealed record ToolModelSelection(
        HostModels Catalog,
        ConcreteHostModel Model,
        string? RawModel
    );

    internal ToolModelSelection? ToolModel { get; set; }
    // Flows only through the fast batch's authorization, nested calls and dispatch.
    internal AsyncLocal<ToolModelSelection?> FastToolModel { get; } = new();

    private sealed record OwnerIdentity(string Id, string Agent);

    private long mcpGeneration;
    internal long McpGeneration => Interlocked.Read(ref mcpGeneration);

    internal void AdvanceMcpGeneration() => Interlocked.Increment(ref mcpGeneration);

    private OwnerIdentity identity;
    private SessionEntry? entry;
    public string Id => Volatile.Read(ref identity).Id;
    public string Agent => Volatile.Read(ref identity).Agent;

    internal void RebindIdentity(string id, string agent)
    {
        var current = Entry;
        Registry.BindIdentity(id, current);
        current.WithState(state =>
        {
            state.Id = id;
            state.AuthorityEnvelope["agent"] = agent;
            if (state.AuthorityEnvelope.ContainsKey("id"))
                state.AuthorityEnvelope["id"] = id;
        });
        Volatile.Write(ref identity, new(id, agent));
    }

    public SessionRegistry Registry { get; set; } = null!;
    public SessionCompactor Compactor { get; set; } = null!;
    internal SessionAutoTitle.OwnerState AutoTitle { get; } = new();
    internal RecallWindowStore RecallWindows { get; } = new();
    internal PreviousToolCalls PreviousCalls { get; } = new();
    internal Foxwarm.Tools.ToolApprovalWaiters ApprovalWaiters { get; } = new();
    internal IArchiveSession Archive { get; set; } = null!;
    public LocalExecManager Executor { get; set; } = null!;
    internal ISessionAuthority AuthorityStore { get; set; } = null!;
    internal bool Processing => !running.IsEmpty;

    /// <summary>One delivery pass of this Session's message copies at a time.</summary>
    internal SemaphoreSlim NotifyGate { get; } = new(1, 1);
    internal Func<Task>? ProcessingEnded { get; set; }

    internal void NotifyDeleted()
    {
        var value = new SessionRuntimeEvent(Id, SessionEventKind.Deleted, null);
        PublishToSubscribers(value);
        CloseSubscribers();
    }

    public SessionEntry Entry => entry ??= Registry.GetRequired(Id);

    public SessionOwner(string id, string agent, HostModels models, TimeProvider? draftClock = null)
    {
        identity = new(id, agent);
        this.models = models;
        this.draftClock = draftClock ?? TimeProvider.System;
    }

    public object State()
    {
        var state = Metadata();
        return new JsonObject
        {
            ["id"] = Id,
            ["agent"] = Agent,
            ["parentSessionId"] = state.ParentSessionId,
            ["displayName"] = state.DisplayName,
            ["busy"] = state.Busy,
            ["stopping"] = state.Stopping,
            ["queueCount"] = state.QueueLength,
            ["messageCount"] = state.MessageCount,
            ["nextMessageSeq"] = state.NextMessageSeq,
            ["failureCount"] = Entry.BackgroundProcessorFailureCount,
            ["bestEffortFailureCount"] = Entry.BestEffortFailureCount,
            ["snapshotRefreshWarning"] = SnapshotRefreshWarning,
            ["lastError"] = Entry.LastBackgroundProcessorFailure?.Message,
        };
    }

    public IReadOnlyList<JsonObject> History() =>
        Entry.WithState(state => state.History.Snapshot()).Materialize();

    internal SessionHistory HistorySnapshot() => Entry.WithState(state => state.History.Snapshot());

    public void EnableCommittedNotifications()
    {
        Compactor?.AttachIdleScheduling();
        Entry.CaptureForegroundRelease = CaptureForegroundRelease;
        Entry.HistoryAppended = messages =>
        {
            foreach (var message in messages)
            {
                lock (draftGate)
                {
                    if (
                        draft is not null
                        && SessionWait.Text(message["__meta"]?["llmRequestId"])
                            == SessionWait.Text(draft["llmRequestId"])
                    )
                        FlushDraftLocked();
                    Emit(SessionEventKind.MessageCommitted, message);
                    ClearCommittedDraft(message);
                }
            }
            // Committed reasoning, calls and inputs change the live activity without a runtime transition.
            if (messages.Count > 0)
                PublishActivityIfChanged();
        };
        Entry.QueueHistoryAppended = (snapshot, messages) =>
        {
            Compactor?.RefreshIdleSchedule();
            Emit(SessionEventKind.StateChanged);
            if (messages.Count > 0)
            {
                Emit(
                    SessionEventKind.QueueHistoryAppended,
                    new JsonArray(
                        messages.Select(message => (JsonNode?)message.DeepClone()).ToArray()
                    ),
                    snapshot
                );
                foreach (var message in messages)
                    ClearCommittedDraft(message);
                PublishActivityIfChanged();
            }
        };
        Entry.Committed = _ =>
        {
            Compactor?.RefreshIdleSchedule();
            Emit(SessionEventKind.StateChanged);
        };
    }

    public Task StartProcessing(bool retry = false, Action? admitted = null)
    {
        if (Registry.Runner.Closing)
        {
            if (retry)
                throw new SessionTurnShutdownException();
            return Task.CompletedTask;
        }
        // Leave queued arrivals unregistered during a reversible drain. A
        // finishing compact or Stop still needs the ordinary processor cleanup.
        if (!retry && Entry.TurnsPaused && !Entry.HasUnobservedStop
            && Registry.HasCompletedCompact?.Invoke(Entry) != true)
            return Task.CompletedTask;
        using var admission = Entry.AdmitMutation();
        var index = Interlocked.Increment(ref nextRun);
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async Task ExecuteAsync()
        {
            await ready.Task;
            try
            {
                await Registry.Runner.ProcessQueueAsync(Id, retry, admitted);
            }
            catch (Exception error)
            {
                if (
                    error is not SessionContinuationUnavailableException
                    && !(
                        retry
                        && error is InvalidOperationException
                        && error.Message == "Session is already running."
                    )
                )
                    Entry.RecordBackgroundProcessorFailure(error);
                if (retry)
                    throw;
            }
            finally
            {
                try
                {
                    var failures = Entry.BackgroundProcessorFailureCount;
                    if (failures != lastReportedFailureCount)
                    {
                        lastReportedFailureCount = failures;
                        if (Entry.LastBackgroundProcessorFailure is { } failure)
                            await PresentFailureAsync(failure, durable: false);
                    }
                }
                finally
                {
                    running.TryRemove(index, out _);
                    if (running.IsEmpty)
                    {
                        EndLiveActivity();
                        if (ProcessingEnded is { } ended)
                            await ended();
                    }
                    Emit(SessionEventKind.StateChanged);
                }
            }
        }
        // A new foreground processor must not inherit the triggering tool's scopes.
        Task task = null!;
        MainLog.Detached(() => task = ExecuteAsync());
        running.TryAdd(index, task);
        ready.TrySetResult();
        return task;
    }

    public async Task DrainForegroundAsync()
    {
        while (running.Count > 0)
            await Task.WhenAll(running.Values.ToArray());
    }

    public async Task DrainAsync()
    {
        await DrainForegroundAsync();
        await Compactor.DrainAsync();
    }

    public (long Id, ChannelReader<SessionRuntimeEvent> Reader) Subscribe(int backlogBytes = 64 * 1024 * 1024, Action? dropped = null)
    {
        var listener = new SseSubscription(backlogBytes, dropped);
        var id = Interlocked.Increment(ref nextListener);
        listeners[id] = listener;
        return (id, listener);
    }

    public void Unsubscribe(long id)
    {
        if (listeners.TryRemove(id, out var channel))
            channel.Close();
    }

    public void CloseSubscribers()
    {
        foreach (var id in listeners.Keys)
            Unsubscribe(id);
    }

    internal bool HasSubscribers => !listeners.IsEmpty;

    public void Emit(SessionEventKind kind, JsonNode? data = null, SessionSnapshot? snapshot = null)
    {
        if (Entry.Retired)
            return;
        var value = new SessionRuntimeEvent(Id, kind, data?.DeepClone(), snapshot);
        Publish(value, null);
    }

    private void Publish(SessionRuntimeEvent value, JsonObject? catalogRow)
    {
        Entry.Foreground.Update(value);
        ChangedProjection?.Invoke(value, catalogRow);
        Changed?.Invoke(value);
        PublishToSubscribers(value);
    }

    private void PublishToSubscribers(SessionRuntimeEvent value)
    {
        if (listeners.IsEmpty || value.Kind == SessionEventKind.RequestProgress) return;
        // The SSE queue-append path sends individual messages. It never uses the
        // history snapshot that the revisioned WebSocket projection needs inline.
        var item = value with { Snapshot = null };
        var bytes = 96 + System.Text.Encoding.UTF8.GetByteCount(item.SessionId)
            + (item.Data is null ? 0 : System.Text.Encoding.UTF8.GetByteCount(item.Data.ToJsonText()));
        foreach (var (id, listener) in listeners)
            if (!listener.Offer(item, bytes)) Unsubscribe(id);
    }

    internal void PublishStateChanged(JsonObject row)
    {
        if (!Entry.Retired)
            Publish(new(Id, SessionEventKind.StateChanged, null), row);
    }

    public void PublishStateChanged() => Emit(SessionEventKind.StateChanged);
}
