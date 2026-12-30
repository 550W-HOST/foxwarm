using System.Diagnostics;
using System.Text.Json.Nodes;
using System.Threading.Channels;

namespace Foxwarm.Overview;

/// <summary>What the feed reads from Main. Every source is Main-owned presentation data.</summary>
/// <param name="Topology">Installation topology: counts, models, policy, Nodes, MCP, channels.</param>
/// <param name="ActiveRows">Local overlays and catalog rows needing attention, without loading owners.</param>
/// <param name="Row">One overlay row, or null when the Session has none.</param>
/// <param name="Cooldowns">Failover targets cooling now.</param>
internal sealed record OverviewSources(
    Func<CancellationToken, Task<JsonObject>> Topology,
    Func<IReadOnlyList<JsonObject>> ActiveRows,
    Func<string, JsonObject?> Row,
    Func<JsonArray> Cooldowns
);

/// <summary>
/// The Main-owned live feed behind System › Overview: one snapshot per subscriber, then deltas
/// at most every flush interval (4 per second), and a gap followed by a fresh snapshot when a
/// subscriber or the feed fell behind. Callers on owner, tool and request paths report through
/// the hook methods; without a subscriber each hook reads one flag (and bumps a rolling
/// counter) and returns. With one, it writes one small record into a bounded queue. Everything
/// else (row projection, topology, JSON) happens on the feed's own pump.
/// </summary>
internal sealed class OverviewFeed : IAsyncDisposable
{
    internal static readonly TimeSpan DefaultFlushInterval = TimeSpan.FromMilliseconds(250);
    internal const int QueueCapacity = 8192;
    internal const int MaxEventsPerDelta = 400;
    internal const int MaxRows = 1000;
    internal const int RecentLimit = 40;
    private static readonly TimeSpan TopologyInterval = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan TopologyMinimumInterval = TimeSpan.FromSeconds(2);

    private readonly OverviewSources sources;
    private readonly TimeSpan flushInterval;
    private readonly Func<long> now;
    private readonly Channel<Signal> signals = Channel.CreateBounded<Signal>(
        new BoundedChannelOptions(QueueCapacity)
        {
            SingleReader = true,
            FullMode = BoundedChannelFullMode.Wait,
        }
    );
    private readonly CancellationTokenSource stopping = new();
    private readonly object subscriberGate = new();
    private readonly List<Subscriber> subscribers = [];
    private readonly object wakeGate = new();
    private TaskCompletionSource wake = NewWake();
    private int subscriberCount;
    private long nextId;
    private int overflowed;
    private int topologyDirty;

    // Each watching period, from a first subscriber to the last one leaving, is a generation.
    // Records carry theirs. Hooks stop recording between periods, so the pump's view of an
    // earlier period is stale: it starts again from the overlay for each new one and drops
    // records of earlier periods.
    private long watchGeneration;
    private long stateGeneration;
    private Task? pump;

    internal OverviewFeed(
        OverviewSources sources,
        TimeSpan? flushInterval = null,
        Func<long>? clock = null,
        Func<long>? monotonicClock = null
    )
    {
        this.sources = sources;
        this.flushInterval = flushInterval ?? DefaultFlushInterval;
        now = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        Counters = new(monotonicClock);
    }

    internal OverviewCounters Counters { get; }

    /// <summary>Whether anyone watches. Every hook checks this first.</summary>
    internal bool Active => Volatile.Read(ref subscriberCount) > 0;

    /// <summary>Records dropped because the queue was full, since the feed started.</summary>
    internal long Dropped => Interlocked.Read(ref dropped);
    private long dropped;

    // Diagnostics for tests: records waiting for the pump, and deltas and snapshots sent.
    internal int QueuedSignals => signals.Reader.Count;
    internal long DeltasSent => Interlocked.Read(ref deltasSent);
    internal long SnapshotsSent => Interlocked.Read(ref snapshotsSent);
    private long deltasSent;
    private long snapshotsSent;

    // ---------------------------------------------------------------- hooks

    /// <summary>A model attempt is about to be sent. Returns its feed ID, or 0 when unwatched.</summary>
    internal long ModelAttemptStarted(
        string? sessionId,
        string purpose,
        string routeKey,
        string? virtualKey,
        string model,
        string provider,
        int attempt
    )
    {
        Counters.Add(OverviewMetric.ModelRequests);
        if (!Active)
            return 0;
        var id = Interlocked.Increment(ref nextId);
        Write(
            new AttemptStart(
                id,
                sessionId is { Length: > 0 } ? sessionId : null,
                purpose,
                routeKey,
                virtualKey,
                model,
                provider,
                attempt,
                now()
            )
        );
        return id;
    }

    /// <summary>The first streamed output of an attempt arrived.</summary>
    internal void ModelFirstToken(long id)
    {
        if (id == 0 || !Active)
            return;
        Write(new FirstToken(id, now()));
    }

    /// <summary>An attempt ended: ok, error or abort.</summary>
    internal void ModelAttemptEnded(
        long id,
        string outcome,
        string? status = null,
        string? errorKind = null,
        bool retry = false,
        bool cooldown = false
    )
    {
        if (outcome == "error")
            Counters.Add(OverviewMetric.ProviderErrors);
        if (id == 0 || !Active)
            return;
        Write(new AttemptEnd(id, outcome, status, errorKind, retry, cooldown, now()));
    }

    // The tool-path hooks below take what their call sites already hold and derive the rest
    // only while someone watches.

    /// <summary>A tool call passed authorization and is dispatched. Returns its feed ID.</summary>
    internal long ToolStarted(Sessions.SessionOwner owner, Tools.ResolvedTool resolved, bool script)
    {
        Counters.Add(OverviewMetric.ToolCalls);
        if (!Active)
            return 0;
        var approved =
            Tools.ToolApprovalScope.Current is { } scope
            && ReferenceEquals(scope.Owner, owner)
            && scope.Grants.Count > 0;
        return RecordToolStart(
            owner.Id,
            new(resolved.Source, resolved.Name, resolved.Server, resolved.ExecutionNode),
            approved,
            script
        );
    }

    internal long ToolStarted(
        string sessionId,
        string source,
        string name,
        string? server,
        string node,
        bool approved,
        bool script
    )
    {
        Counters.Add(OverviewMetric.ToolCalls);
        return Active
            ? RecordToolStart(sessionId, new(source, name, server, node), approved, script)
            : 0;
    }

    private long RecordToolStart(string sessionId, ToolRef tool, bool approved, bool script)
    {
        var id = Interlocked.Increment(ref nextId);
        Write(new ToolStart(id, sessionId, tool, approved, script, now()));
        return id;
    }

    /// <summary>A dispatched call returned <paramref name="result"/>, or threw (null).</summary>
    internal void ToolEnded(long id, JsonNode? result)
    {
        if (id == 0 || !Active)
            return;
        Write(
            new ToolEnd(
                id,
                result is not null && Sessions.ToolFailure.Message(result) is null,
                now()
            )
        );
    }

    internal void ToolEnded(long id, bool ok)
    {
        if (id == 0 || !Active)
            return;
        Write(new ToolEnd(id, ok, now()));
    }

    /// <summary>
    /// A rule denied a call at its dispatch gate; <paramref name="assessment"/> is the call's
    /// last assessment, which names the denying rule when the call's own check denied.
    /// </summary>
    internal void ToolDenied(
        string sessionId,
        Tools.ResolvedTool resolved,
        Tools.AuthorizationAssessment? assessment
    )
    {
        Counters.Add(OverviewMetric.Denied);
        if (!Active)
            return;
        var layer = assessment?.Denied;
        Write(
            new Denied(
                sessionId,
                new(resolved.Source, resolved.Name, resolved.Server, resolved.ExecutionNode),
                layer is null
                    ? null
                    : new(
                        layer.Layer is null ? "global" : "agent:" + layer.Layer,
                        Sessions.SessionWait.Text(layer.Decision.Rule?["id"]) ?? "defaultAction"
                    ),
                now()
            )
        );
    }

    /// <summary>A rule denied a call at its dispatch gate.</summary>
    internal void ToolDenied(
        string sessionId,
        string source,
        string name,
        string? server,
        string node,
        string? layer,
        string? rule
    )
    {
        Counters.Add(OverviewMetric.Denied);
        if (!Active)
            return;
        Write(new Denied(sessionId, new(source, name, server, node), Rule(layer, rule), now()));
    }

    /// <summary>A call waits for approval; the first of <paramref name="rules"/> asked.</summary>
    internal void ApprovalRequested(
        string sessionId,
        string approvalId,
        Tools.ResolvedTool resolved,
        JsonArray rules
    )
    {
        Counters.Add(OverviewMetric.Asked);
        if (!Active)
            return;
        var asking = rules.OfType<JsonObject>().FirstOrDefault();
        Write(
            new Asked(
                sessionId,
                approvalId,
                new(resolved.Source, resolved.Name, resolved.Server, resolved.ExecutionNode),
                Rule(
                    Sessions.SessionWait.Text(asking?["layer"]),
                    Sessions.SessionWait.Text(asking?["id"])
                ),
                now()
            )
        );
    }

    /// <summary>A call waits for approval.</summary>
    internal void ApprovalRequested(
        string sessionId,
        string approvalId,
        string source,
        string name,
        string? server,
        string node,
        string? layer,
        string? rule
    )
    {
        Counters.Add(OverviewMetric.Asked);
        if (!Active)
            return;
        Write(
            new Asked(
                sessionId,
                approvalId,
                new(source, name, server, node),
                Rule(layer, rule),
                now()
            )
        );
    }

    /// <summary>An approval ended: approved, rejected, expired or cancelled.</summary>
    internal void ApprovalSettled(string sessionId, string approvalId, string status)
    {
        if (!Active)
            return;
        Write(new AskEnded(sessionId, approvalId, status, now()));
    }

    /// <summary>
    /// Input was admitted to a Session from <paramref name="source"/> (webui, channel, webhook,
    /// timer, mcp or mcp-server), with the channel, webhook, timer, client or server it came
    /// through as <paramref name="reference"/>.
    /// </summary>
    internal void InputAdmitted(string sessionId, string source, string? reference = null)
    {
        Counters.Add(OverviewMetric.Inputs);
        if (!Active)
            return;
        Write(new Input(sessionId, new(source, reference), now()));
    }

    /// <summary>A Session delivered a message or a Task notification to another.</summary>
    internal void MessageDelivered(
        string targetSessionId,
        string sourceSessionId,
        string? taskId,
        string? taskEvent
    )
    {
        Counters.Add(OverviewMetric.Messages);
        if (!Active)
            return;
        Write(new Message(targetSessionId, sourceSessionId, taskId, taskEvent, now()));
    }

    /// <summary>A Session's presentation may have changed; its row is read at the next flush.</summary>
    internal void SessionChanged(string sessionId)
    {
        if (!Active)
            return;
        Write(new Dirty(sessionId));
    }

    /// <summary>Catalog, Node or configuration topology may have changed.</summary>
    internal void TopologyChanged()
    {
        if (!Active)
            return;
        Volatile.Write(ref topologyDirty, 1);
    }

    private static RuleRef? Rule(string? layer, string? rule) =>
        layer is null && rule is null ? null : new(layer, rule);

    private void Write(Signal signal)
    {
        signal.Generation = Volatile.Read(ref watchGeneration);
        if (signals.Writer.TryWrite(signal))
            return;
        Interlocked.Increment(ref dropped);
        Volatile.Write(ref overflowed, 1);
    }

    // ---------------------------------------------------------------- subscribers

    /// <summary>
    /// Adds a subscriber. <paramref name="send"/> must not block; <paramref name="canSend"/>
    /// reports whether its outbound backlog has room. A subscriber that falls behind receives
    /// <c>overview-gap</c> and a fresh snapshot once it has room again.
    /// </summary>
    internal IDisposable Subscribe(string id, Action<JsonObject> send, Func<bool> canSend)
    {
        var subscriber = new Subscriber(id, send, canSend);
        lock (subscriberGate)
        {
            ObjectDisposedException.ThrowIf(stopping.IsCancellationRequested, this);
            subscribers.Add(subscriber);
            if (subscribers.Count == 1)
                Interlocked.Increment(ref watchGeneration);
            Interlocked.Increment(ref subscriberCount);
            pump ??= Task.Run(PumpAsync);
        }
        Wake();
        return new Release(() => Unsubscribe(subscriber));
    }

    private void Unsubscribe(Subscriber subscriber)
    {
        lock (subscriberGate)
        {
            if (!subscribers.Remove(subscriber))
                return;
            Interlocked.Decrement(ref subscriberCount);
        }
        Wake();
    }

    private sealed class Release(Action release) : IDisposable
    {
        private int disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref disposed, 1) == 0)
                release();
        }
    }

    private sealed class Subscriber(string id, Action<JsonObject> send, Func<bool> canSend)
    {
        internal readonly string Id = id;
        internal readonly Action<JsonObject> Send = send;
        internal readonly Func<bool> CanSend = canSend;
        internal bool NeedsSnapshot = true;
        internal bool Gapped;
    }

    private static TaskCompletionSource NewWake() =>
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    private void Wake()
    {
        TaskCompletionSource current;
        lock (wakeGate)
            current = wake;
        current.TrySetResult();
    }

    public async ValueTask DisposeAsync()
    {
        Task? running;
        lock (subscriberGate)
        {
            if (stopping.IsCancellationRequested)
                return;
            stopping.Cancel();
            subscribers.Clear();
            Volatile.Write(ref subscriberCount, 0);
            running = pump;
        }
        signals.Writer.TryComplete();
        Wake();
        if (running is not null)
            try
            {
                await running.ConfigureAwait(false);
            }
            catch (OperationCanceledException) { }
        stopping.Dispose();
    }

    // ---------------------------------------------------------------- pump

    private readonly OverviewState state = new();

    private async Task PumpAsync()
    {
        var clock = Stopwatch.StartNew();
        var never = -TimeSpan.FromDays(1);
        var lastFlush = never;
        var lastTopology = never;
        Task<bool>? readable = null;
        var token = stopping.Token;
        while (!token.IsCancellationRequested)
        {
            TaskCompletionSource signal;
            lock (wakeGate)
            {
                if (wake.Task.IsCompleted)
                    wake = NewWake();
                signal = wake;
            }
            Subscriber[] current;
            long generation;
            lock (subscriberGate)
            {
                current = subscribers.ToArray();
                generation = watchGeneration;
            }
            if (current.Length == 0)
            {
                // Nobody watches: what the view holds goes stale. The next period starts over.
                if (state.Initialized)
                    state.Reset();
                await Task.WhenAny(signal.Task, Task.Delay(Timeout.Infinite, token))
                    .ConfigureAwait(false);
                continue;
            }
            try
            {
                if (generation != stateGeneration)
                    StartGeneration(generation);
                else if (!state.Initialized)
                {
                    state.Initialize(sources.ActiveRows());
                    Volatile.Write(ref topologyDirty, 1);
                }
                Drain();
                var elapsed = clock.Elapsed;
                var due = state.Pending || current.Any(subscriber => subscriber.NeedsSnapshot);
                if (
                    elapsed - lastTopology >= TopologyInterval
                    || Volatile.Read(ref topologyDirty) == 1
                        && elapsed - lastTopology >= TopologyMinimumInterval
                    || state.Topology is null
                )
                {
                    Volatile.Write(ref topologyDirty, 0);
                    lastTopology = elapsed;
                    await RefreshTopologyAsync(token).ConfigureAwait(false);
                    due |= state.Pending;
                }
                if (due && elapsed - lastFlush >= flushInterval)
                {
                    Flush(current);
                    lastFlush = clock.Elapsed;
                }
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested)
            {
                break;
            }
            catch (Exception error)
            {
                // Presentation must not take Main down; the next snapshot starts clean.
                MainLog.Diagnostic("Overview feed: " + MainLog.SafeFailure(error), failure: true);
                state.Reset();
                lock (subscriberGate)
                    foreach (var subscriber in subscribers)
                        subscriber.NeedsSnapshot = true;
                await Task.Delay(TimeSpan.FromSeconds(1), token)
                    .ContinueWith(_ => { }, TaskScheduler.Default)
                    .ConfigureAwait(false);
                continue;
            }
            // A subscriber still owed a snapshot (its backlog was full) is retried every interval.
            var retrying = state.Pending || current.Any(subscriber => subscriber.NeedsSnapshot);
            var wait = retrying
                ? flushInterval - (clock.Elapsed - lastFlush)
                : TopologyInterval - (clock.Elapsed - lastTopology);
            if (wait < TimeSpan.FromMilliseconds(1))
                wait = TimeSpan.FromMilliseconds(1);
            if (wait > TopologyInterval)
                wait = TopologyInterval;
            var waiting = new List<Task> { signal.Task, Task.Delay(wait, token) };
            if (!state.Pending)
            {
                if (readable is null || readable.IsCompleted)
                    readable = signals.Reader.WaitToReadAsync(token).AsTask();
                waiting.Add(readable);
            }
            try
            {
                await Task.WhenAny(waiting).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested)
            {
                break;
            }
        }
    }

    // A new watching period: start from the overlay. Every subscriber present joined in this
    // period (or a later one) and is owed a snapshot.
    private void StartGeneration(long generation)
    {
        // A pending overflow stays set: the dropped records may belong to this period.
        stateGeneration = generation;
        state.Reset();
        state.Initialize(sources.ActiveRows());
        Volatile.Write(ref topologyDirty, 1);
        lock (subscriberGate)
            foreach (var subscriber in subscribers)
                subscriber.NeedsSnapshot = true;
    }

    private void Drain()
    {
        while (signals.Reader.TryRead(out var signal))
        {
            // Recorded for an earlier period, or for one that began while this pass ran.
            if (signal.Generation < stateGeneration)
                continue;
            if (signal.Generation > stateGeneration)
                StartGeneration(signal.Generation);
            state.Apply(signal);
        }
        if (Interlocked.Exchange(ref overflowed, 0) == 1)
        {
            // Records were dropped: in-flight state can't be trusted. Everyone starts again.
            state.Initialize(sources.ActiveRows());
            lock (subscriberGate)
                foreach (var subscriber in subscribers)
                {
                    subscriber.NeedsSnapshot = true;
                    subscriber.Gapped = true;
                }
        }
    }

    private async Task RefreshTopologyAsync(CancellationToken token)
    {
        JsonObject topology;
        try
        {
            topology = await sources.Topology(token).ConfigureAwait(false);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            MainLog.Diagnostic(
                "Overview topology unavailable: " + MainLog.SafeFailure(error),
                failure: true
            );
            topology = state.Topology ?? new JsonObject();
        }
        state.SetTopology(topology);
        state.ExpireAttention();
        state.SetCooldowns(sources.Cooldowns());
        // Counts also leave the window while nothing happens.
        state.SetCounters(Counters.Snapshot());
    }

    private void Flush(Subscriber[] current)
    {
        if (state.CooldownsDirty)
            state.SetCooldowns(sources.Cooldowns());
        state.RefreshRows(sources.Row);
        state.SetCounters(Counters.Snapshot());
        var at = now();
        // More events than one delta carries, or a flight evicted at the cap: a snapshot is
        // the only way to hand subscribers a consistent view.
        var overfull = state.Overfull | state.TakeEvicted();
        var delta = state.Pending ? state.TakeDelta(at) : null;
        if (overfull)
        {
            delta = null;
            foreach (var subscriber in current)
            {
                subscriber.NeedsSnapshot = true;
                subscriber.Gapped = true;
            }
        }
        var deltas = new List<Subscriber>();
        var snapshots = new List<Subscriber>();
        foreach (var subscriber in current)
        {
            bool room;
            try
            {
                room = subscriber.CanSend();
            }
            catch (Exception)
            {
                room = false;
            }
            if (subscriber.NeedsSnapshot)
            {
                if (room)
                    snapshots.Add(subscriber);
                continue;
            }
            if (delta is null)
                continue;
            if (!room)
            {
                // Its backlog is full: stop sending deltas until it can take a snapshot.
                subscriber.NeedsSnapshot = true;
                subscriber.Gapped = true;
                continue;
            }
            deltas.Add(subscriber);
        }
        if (delta is not null && deltas.Count > 0)
        {
            SendAll(deltas, delta);
            Interlocked.Add(ref deltasSent, deltas.Count);
        }
        if (snapshots.Count == 0)
            return;
        foreach (var subscriber in snapshots)
        {
            var gapped = subscriber.Gapped;
            // A failed send marks it again.
            subscriber.NeedsSnapshot = false;
            subscriber.Gapped = false;
            if (gapped)
                Send(subscriber, new JsonObject { ["type"] = "overview-gap" });
        }
        SendAll(snapshots, state.Snapshot(at));
        Interlocked.Add(ref snapshotsSent, snapshots.Count);
    }

    // Each subscriber gets its own frame object: queued frames are serialized later, on the
    // subscriber's own thread. Copies are made before the first frame is handed over.
    private static void SendAll(List<Subscriber> targets, JsonObject frame)
    {
        var frames = targets
            .Select(
                (_, index) => index == targets.Count - 1 ? frame : (JsonObject)frame.DeepClone()
            )
            .ToArray();
        for (var index = 0; index < targets.Count; index++)
            Send(targets[index], frames[index]);
    }

    private static void Send(Subscriber subscriber, JsonObject frame)
    {
        frame["overviewId"] = subscriber.Id;
        try
        {
            subscriber.Send(frame);
        }
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            // A subscriber's own failure ends only its connection.
            subscriber.NeedsSnapshot = true;
            subscriber.Gapped = true;
        }
    }

    // ---------------------------------------------------------------- records

    internal abstract record Signal(long At)
    {
        // Set once by Write, before the record is queued.
        internal long Generation;
    }

    internal sealed record ToolRef(string Source, string Name, string? Server, string Node)
    {
        internal JsonObject ToJson()
        {
            var value = new JsonObject
            {
                ["source"] = Source,
                ["name"] = Name,
                ["node"] = Node,
            };
            if (Server is not null)
                value["server"] = Server;
            return value;
        }
    }

    internal sealed record RuleRef(string? Layer, string? Id)
    {
        internal JsonObject ToJson() => new() { ["layer"] = Layer, ["id"] = Id };
    }

    internal sealed record AttemptStart(
        long Id,
        string? SessionId,
        string Purpose,
        string RouteKey,
        string? VirtualKey,
        string Model,
        string Provider,
        int Attempt,
        long At
    ) : Signal(At);

    internal sealed record FirstToken(long Id, long At) : Signal(At);

    internal sealed record AttemptEnd(
        long Id,
        string Outcome,
        string? Status,
        string? ErrorKind,
        bool Retry,
        bool Cooldown,
        long At
    ) : Signal(At);

    internal sealed record ToolStart(
        long Id,
        string SessionId,
        ToolRef Tool,
        bool Approved,
        bool Script,
        long At
    ) : Signal(At);

    internal sealed record ToolEnd(long Id, bool Ok, long At) : Signal(At);

    internal sealed record Denied(string SessionId, ToolRef Tool, RuleRef? Rule, long At)
        : Signal(At);

    internal sealed record Asked(
        string SessionId,
        string ApprovalId,
        ToolRef Tool,
        RuleRef? Rule,
        long At
    ) : Signal(At);

    internal sealed record AskEnded(string SessionId, string ApprovalId, string Status, long At)
        : Signal(At);

    internal sealed record Input(string SessionId, OverviewInput Source, long At) : Signal(At);

    internal sealed record Message(
        string SessionId,
        string From,
        string? TaskId,
        string? TaskEvent,
        long At
    ) : Signal(At);

    internal sealed record Dirty(string SessionId) : Signal(0);
}

/// <summary>Where admitted input came from: webui, channel, webhook, timer, mcp or trigger.</summary>
internal sealed record OverviewInput(string Source, string? Ref = null);
