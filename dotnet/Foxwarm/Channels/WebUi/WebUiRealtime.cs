using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

/// <summary>Revisioned list/session subscription union, installed before acknowledged snapshots and buffered events.</summary>
internal sealed class WebUiRealtime(SessionRuntime runtime, WebUiLogs? logs = null, int backlogLimit = 64 * 1024 * 1024)
{
    // Match JsonNode.ToJsonString's writer depth, not the serializer's 64-level default.
    private static readonly JsonSerializerOptions SendJson = new()
    {
        MaxDepth = 1000,
        Encoder = JsonText.Encoder,
        TypeInfoResolver = MainJsonContext.Default,
    };

    // Optional scheduling seam for the focused transport test; normal hosts leave it unset.
    internal Func<JsonObject, CancellationToken, Task>? BeforeQueuedSend { get; init; }
    private const int MaxPendingEvents = 1000; // webuiRealtime.ts initialization limit.
    private const int MaxSubscriptions = 5000; // webuiRealtime.ts union limit.
    private const int MaxMessageBytes = 32 * 1024 * 1024; // Two bounded UTF-8 ID arrays, including JSON escaping.
    private const int MaxUnavailableFrames = 16;
    private const string GenericUnavailableReason = "Session state could not be loaded.";
    private const string MissingDataReason = "This Session's data file is missing.";
    private const string UnreadableDataReason = "This Session's data file can't be read.";
    private const string DamagedDataReason = "This Session's data file is damaged.";
    private const string DeletingReason = "This Session is being deleted.";

    // The frame carries one of these product strings; the precise diagnostic goes to Main's log.
    internal static string UnavailableReason(Exception error) =>
        error switch
        {
            SessionAuthorityIdentityException => DamagedDataReason,
            SessionDeletionException { Code: "SESSION_DELETE_IN_PROGRESS" } => DeletingReason,
            SessionDeletionException { Message: SessionDeletionException.RetiredMessage } =>
                DeletingReason,
            SessionAuthorityUnavailableException unavailable => DataFileReason(unavailable),
            _ when SessionAuthorityErrors.Detail(error) is not null => DamagedDataReason,
            _ => GenericUnavailableReason,
        };

    private static string DataFileReason(SessionAuthorityUnavailableException error) =>
        error.InnerException switch
        {
            FileNotFoundException or DirectoryNotFoundException => MissingDataReason,
            null when error.Diagnostic.Reason == SessionAuthorityErrors.CatalogedMissingReason =>
                MissingDataReason,
            UnauthorizedAccessException => UnreadableDataReason,
            { } inner when SessionAuthorityErrors.Detail(inner) is not null => DamagedDataReason,
            UnsupportedSessionAuthorityException or SessionAuthorityIdentityException =>
                DamagedDataReason,
            IOException => UnreadableDataReason,
            _ => DamagedDataReason,
        };

    private static void LogUnavailable(Exception error, string? requestedSessionId = null) =>
        MainLog.Diagnostic(
            "WebUI realtime: Session state unavailable"
                + (requestedSessionId is null ? "" : $" for {JsonData.Serialize(requestedSessionId)}")
                + ": "
                + MainLog.SafeFailure(error)
                + (error is SessionDeletionException deletion ? $" ({deletion.Message})" : ""),
            failure: true
        );

    private static JsonObject UnavailableFrame(
        Exception error,
        long revision,
        string? requestedSessionId = null
    )
    {
        var frame = new JsonObject
        {
            ["type"] = "error",
            ["code"] = "SESSION_STATE_UNAVAILABLE",
            ["message"] = UnavailableReason(error),
            ["revision"] = revision,
        };
        if (requestedSessionId is not null)
            frame["sessionId"] = requestedSessionId;
        return frame;
    }

    public async Task RunAsync(
        WebSocket socket,
        CancellationToken stopped,
        WebUiRequest? scoped = null,
        BrowserPrincipal? principal = null
    )
    {
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(stopped);
        using var sendGate = new SemaphoreSlim(1);
        var gate = new object();
        long revision = 0;
        long eventId = 0;
        var sessionIds = new HashSet<string>(StringComparer.Ordinal);
        var listIds = new HashSet<string>(StringComparer.Ordinal);
        var full = new HashSet<string>(StringComparer.Ordinal);
        var feeds = new Dictionary<string, ConversationFeed[]>(StringComparer.Ordinal);
        var listActive = false;
        var initializing = false;
        var closing = false;
        var pending = new List<(JsonObject Data, SessionOwner? Owner, string? Projection, int Bytes)>();
        long pendingBytes = 0;
        long queuedBytes = 0;
        string? logsId = null;
        Action? stopLogs = null;
        LogSubscription? requestedLogs = null;
        // System › Overview: an administrator topic with the same lifetime rules as logs.
        string? overviewId = null;
        IDisposable? stopOverview = null;
        string? requestedOverview = null;
        var output = Channel.CreateUnbounded<(
            long? Revision,
            JsonObject Data,
            int Bytes,
            string? LogsId,
            string? Projection,
            string? OverviewId
        )>();
        bool Fits(long bytes)
        {
            if (bytes <= backlogLimit) return true;
            _ = lifetime.CancelAsync();
            return false;
        }
        static int Size(JsonObject data) => 96 + Encoding.UTF8.GetByteCount(data.ToJsonText());
        // A notice that something happened or changed. No later initialization sends a snapshot in
        // its place, so a newer subscription revision must not drop one that is still queued.
        static bool Notice(JsonObject data) =>
            SessionCatalog.Text(data["type"])
                is "session-seen"
                    or "session-list-invalidated"
                    or "timers-changed"
                    or "webhooks-changed"
                    or "channels-changed"
                    or "usage-changed"
                    or "activity-changed"
                    or "proposals-changed"
                    or "nodes-changed";
        void Queue(long? expected, JsonObject data, string? topic = null, string? projection = null, string? overviewTopic = null)
        {
            if (lifetime.IsCancellationRequested) return;
            if (Notice(data)) expected = null;
            var bytes = Size(data);
            if (!Fits(Interlocked.Add(ref queuedBytes, bytes) + Interlocked.Read(ref pendingBytes)))
            {
                Interlocked.Add(ref queuedBytes, -bytes);
                return;
            }
            if (!output.Writer.TryWrite((expected, data, bytes, topic, projection, overviewTopic)))
                Interlocked.Add(ref queuedBytes, -bytes);
        }
        bool Subscribed(JsonObject data, string? projection = null)
        {
            if (projection is not null)
                return listActive && listIds.Contains(projection);
            if (SessionCatalog.Text(data["sessionId"]) is { } id)
            {
                if (!sessionIds.Contains(id)) return false;
                if (SessionCatalog.Text(data["projection"]) is { } query)
                    return feeds.TryGetValue(id, out var views) && views.Any(feed => feed.Query == query);
                return !Technical(data) || full.Contains(id);
            }
            if (!listActive)
                return false;
            if (SessionCatalog.Text(data["type"]) != "session-list-delta")
                return scoped is null || SessionCatalog.Text(data["type"]) is "session-list-invalidated" or "session-seen";
            return (data["sessions"] as JsonArray)?.Any(row =>
                    SessionCatalog.Text(row?["id"]) is { } rowId && listIds.Contains(rowId)
                ) == true
                || (data["deletedIds"] as JsonArray)?.Any(row =>
                    SessionCatalog.Text(row) is { } deleted && listIds.Contains(deleted)
                ) == true;
        }
        static bool Technical(JsonObject frame) => SessionCatalog.Text(frame["type"]) switch
        {
            "session-state" or "history-append" or "model-stream-snapshot" => true,
            "message" => frame["message"]?["__meta"]?["temporary"]?.GetValue<bool>() != true,
            "session-event" => SessionCatalog.Text(frame["event"]?["type"]) is "model-stream-update" or "model-stream-reset" or "toolscript-progress",
            _ => false,
        };
        void Deliver(JsonObject data, string? projection = null, long? generation = null)
        {
            lock (gate)
            {
                if (generation is not null && generation != revision || !Subscribed(data, projection))
                    return;
                if (initializing)
                {
                    if (pending.Count >= MaxPendingEvents)
                    {
                        lifetime.Cancel();
                        return;
                    }
                    var bytes = Size(data);
                    if (lifetime.IsCancellationRequested || !Fits(pendingBytes + bytes + Interlocked.Read(ref queuedBytes))) return;
                    pendingBytes += bytes;
                    var id = SessionCatalog.Text(data["sessionId"]);
                    pending.Add((data, id is null ? null : runtime.Owner(id), projection, bytes));
                }
                else
                    Queue(revision, data, projection: projection);
            }
        }
        void Changed(SessionRuntimeEvent entry)
        {
            bool watchSession;
            bool watchFull;
            long generation;
            ConversationFeed[] views;
            bool watchList;
            bool invalidate;
            lock (gate)
            {
                generation = revision;
                watchSession = sessionIds.Contains(entry.SessionId);
                watchFull = full.Contains(entry.SessionId);
                views = feeds.GetValueOrDefault(entry.SessionId) ?? [];
                watchList = listActive && listIds.Contains(entry.SessionId);
                invalidate =
                    listActive
                    && entry.Kind
                        is SessionEventKind.StateChanged
                            or SessionEventKind.MessageCommitted
                            or SessionEventKind.Deleted;
            }
            if (entry.Kind == SessionEventKind.Deleted) scoped?.UnbindDeleted(entry.SessionId);
            if (watchSession && entry.Kind != SessionEventKind.RequestProgress)
            {
                var eventType = SessionCatalog.Text(entry.Data is JsonObject obj ? obj["type"] : null);
                var shared = entry.Kind is SessionEventKind.Deleted or SessionEventKind.CommandReply or SessionEventKind.ProcessingError
                    || entry.Kind == SessionEventKind.ModelStream && eventType is "session-control-feedback" or "tool-call-state" or "tool-call-snapshot";
                if (watchFull || shared) Deliver(WebUiContract.Event(entry, runtime), generation: generation);
                if (!shared) foreach (var feed in views)
                {
                    JsonObject? frame = null;
                    if (entry.Kind is SessionEventKind.StateChanged or SessionEventKind.MessageCommitted or SessionEventKind.QueueHistoryAppended)
                    {
                        frame = new JsonObject { ["type"] = "conversation-update", ["sessionId"] = entry.SessionId };
                        if (entry.Kind == SessionEventKind.MessageCommitted && entry.Data?["__meta"]?["updateExisting"]?.GetValue<bool>() == true)
                            frame["replace"] = true;
                    }
                    else if (entry.Kind == SessionEventKind.DraftChanged && runtime.Owner(entry.SessionId) is { } owner)
                        frame = feed.Expanded ? WebUiContract.Draft(owner) : feed.Stream.Draft(owner);
                    else if (entry.Kind == SessionEventKind.ModelStream && entry.Data is JsonObject update)
                    {
                        var visible = feed.Expanded ? update.DeepClone() : eventType is "model-stream-update" or "model-stream-reset" ? feed.Stream.Delta(update) : null;
                        if (visible is not null) frame = new JsonObject { ["type"] = "session-event", ["sessionId"] = entry.SessionId, ["event"] = visible };
                    }
                    if (frame is not null) Deliver(feed.Frame(frame), generation: generation);
                }
            }
            if (watchList && entry.Kind == SessionEventKind.Deleted)
                Deliver(
                    new JsonObject
                    {
                        ["type"] = "session-list-delta",
                        ["sessions"] = new JsonArray(),
                        ["deletedIds"] = new JsonArray(entry.SessionId),
                    }
                );
            if (
                watchList
                && entry.Kind is SessionEventKind.StateChanged or SessionEventKind.MessageCommitted
            )
            {
                // The output pump reads the row at this position in the event stream. No
                // catalog work runs on the publisher, and invalidation cannot pass its delta.
                Deliver(new JsonObject { ["type"] = "session-list-delta", ["deletedIds"] = new JsonArray() }, entry.SessionId);
            }
            if (invalidate)
                Invalidated();
        }
        // A move changes the canonical key used by every pending frame. A new
        // registration resolves aliases again, including for administrator sockets.
        void IdentityMoved(string previous)
        {
            lock (gate)
                if (!sessionIds.Contains(previous)) return;
            try { _ = lifetime.CancelAsync(); }
            catch (ObjectDisposedException) { } // The socket already finished closing.
        }
        // A committed delete publishes session-deleted after retiring the owner.
        // Drop stale projections while that notification is still in the queue.
        bool Gone(string id) => runtime.Manager.IsRetiring(id) || runtime.Catalog.Get(id) is null;

        void Invalidated()
        {
            lock (gate)
                if (!listActive)
                    return;
            Deliver(
                new JsonObject
                {
                    ["type"] = "session-list-invalidated",
                    ["eventId"] = Interlocked.Increment(ref eventId),
                    ["presentationRevision"] = runtime.PresentationRevision,
                }
            );
        }
        // Administrator list subscribers refresh System › Timers on timer changes and
        // recorded firings. Scoped clients cannot subscribe to the list.
        void TimersChanged() => Deliver(new JsonObject { ["type"] = "timers-changed" });
        // System › Webhooks refreshes on deliveries, handler progress and webhook config saves.
        void WebhooksChanged() => Deliver(new JsonObject { ["type"] = "webhooks-changed" });
        // An Agent's Automatic runs rereads its channels when one starts, stops or is bound elsewhere.
        void ChannelsChanged() => Deliver(new JsonObject { ["type"] = "channels-changed" });
        // Installation usage totals (System › Usage, status bar) follow the same list scope.
        void UsageChanged() => Deliver(new JsonObject { ["type"] = "usage-changed" });
        // System › Activity refreshes when recorded activity changes.
        void ActivityChanged() => Deliver(new JsonObject { ["type"] = "activity-changed" });
        // Proposals and review status reread through their routes: a proposal, run or review
        // setting changed. Reviews write nothing to their Session, so this is their only signal.
        void ProposalsChanged() => Deliver(new JsonObject { ["type"] = "proposals-changed" });
        // The Node directory rereads when a Node connects, disconnects or its trust changes, so a
        // Session's Node shows Offline at once instead of at the next poll.
        void NodesChanged() => Deliver(new JsonObject { ["type"] = "nodes-changed" });
        // A result this viewer saw, on this or another device.
        void Seen(string viewer, string id, long result)
        {
            if (viewer == principal?.Viewer && scoped?.Allows(id) != false)
                Deliver(new JsonObject { ["type"] = "session-seen", ["seen"] = new JsonObject { [id] = result } });
        }
        runtime.Changed += Changed;
        runtime.Manager.Seen.Changed += Seen;
        runtime.TopologyChanged += Invalidated;
        runtime.Manager.IdentityMoved += IdentityMoved;
        runtime.Manager.Timers.Changed += TimersChanged;
        runtime.Manager.Webhooks.Changed += WebhooksChanged;
        runtime.Manager.ChannelBindingsChanged += ChannelsChanged;
        runtime.Manager.ChannelRegistry.Changed += ChannelsChanged;
        runtime.Manager.Usage.Changed += UsageChanged;
        runtime.Manager.Activity.Changed += ActivityChanged;
        runtime.Manager.Proposals.Changed += ProposalsChanged;
        runtime.Manager.Nodes.Changed += NodesChanged;
        async Task Pump()
        {
            await foreach (var item in output.Reader.ReadAllAsync(lifetime.Token))
            {
                var accountedBytes = item.Bytes;
                try
                {
                    lock (gate)
                        if (
                            (item.Revision is long expected && expected != revision)
                            || (item.LogsId is not null && item.LogsId != logsId)
                            || (item.OverviewId is not null && item.OverviewId != overviewId)
                        )
                            continue;
                    if (item.Projection is { } id)
                    {
                        try
                        {
                            // Read at the same queue position, releasing the WAL reader
                            // before any backpressure from sending this frame.
                            JsonObject[] rows;
                            using (var view = await runtime.Manager.OpenListSnapshotAsync())
                                rows = await runtime.Manager.CatalogPresentationsAsync([id], false, view);
                            if (rows.Length == 0)
                                continue;
                            item.Data["sessions"] = new JsonArray(rows[0]);
                            // The row now occupies the queue until its send finishes.
                            accountedBytes = Encoding.UTF8.GetByteCount(item.Data.ToJsonText());
                            if (!Fits(Interlocked.Add(ref queuedBytes, accountedBytes - item.Bytes) + Interlocked.Read(ref pendingBytes))) return;
                        }
                        catch (Exception error)
                        {
                            LogUnavailable(error, id);
                            lifetime.Cancel();
                            return;
                        }
                    }
                    var frame = item.Data;
                    SessionOwner? expectedOwner = null;
                    ConversationFeed? projected = null;
                    if (SessionCatalog.Text(frame["projection"]) is { } projection && SessionCatalog.Text(frame["sessionId"]) is { } session)
                    {
                        ConversationFeed? feed;
                        lock (gate) feed = item.Revision == revision ? feeds.GetValueOrDefault(session)?.FirstOrDefault(view => view.Query == projection) : null;
                        if (feed is null) continue; // Superseded revision.
                        // An idle release can replace the resident owner under the same
                        // canonical ID. Bind only for this read and its actual send.
                        var owner = runtime.Manager.FindCanonical(session);
                        if (owner is null)
                        {
                            if (Gone(session)) continue;
                            lifetime.Cancel(); // Re-register to reconcile the changed identity.
                            return;
                        }
                        scoped?.Require(session);
                        expectedOwner = owner;
                        if (SessionCatalog.Text(frame["type"]) == "conversation-update")
                        {
                            try
                            {
                                var patch = await feed.Update(runtime.Manager, owner, scoped, frame.ContainsKey("replace"), lifetime.Token);
                                if (patch is null) continue;
                                frame = patch;
                                projected = feed;
                            }
                            catch (Exception error) when (!lifetime.IsCancellationRequested)
                            {
                                if (Gone(session)) continue;
                                LogUnavailable(error, session);
                                lifetime.Cancel();
                                return;
                            }
                            accountedBytes = Size(frame);
                            if (!Fits(Interlocked.Add(ref queuedBytes, accountedBytes - item.Bytes) + Interlocked.Read(ref pendingBytes))) return;
                        }
                    }
                    if (BeforeQueuedSend is { } pause)
                        await pause(frame, lifetime.Token);
                    await Send(
                        frame,
                        item.Revision,
                        item.LogsId,
                        queued: true,
                        expectedOverviewId: item.OverviewId,
                        expectedOwner: expectedOwner,
                        projected: projected
                    );
                    // Logs starts behind the existing applied barrier, never in pending
                    // Session initialization. An unchanged logical ID survives revisions.
                    if (item.Data["type"]?.GetValue<string>() == "subscriptions-applied")
                    {
                        lock (gate)
                        {
                            // Cleanup cancels the lifetime before it takes the gate to stop the
                            // topics, so a send that completes after it must not start one.
                            if (lifetime.IsCancellationRequested)
                                continue;
                            if (
                                item.Revision == revision
                                && requestedLogs is { } request
                                && logsId is null
                            )
                            {
                                logsId = request.Id;
                                stopLogs = logs!.Subscribe(
                                    request,
                                    frame =>
                                    {
                                        if (Volatile.Read(ref logsId) == request.Id)
                                            Queue(null, frame, request.Id);
                                    },
                                    () =>
                                        !lifetime.IsCancellationRequested
                                        && socket.State == WebSocketState.Open
                                        && Interlocked.Read(ref queuedBytes)
                                            < WebUiLogs.SocketBufferBytes
                                );
                            }
                            if (
                                item.Revision == revision
                                && requestedOverview is { } overview
                                && overviewId is null
                            )
                            {
                                // Set first: the feed may send its snapshot before Subscribe returns.
                                overviewId = overview;
                                try
                                {
                                    stopOverview = runtime.Manager.Overview.Subscribe(
                                        overview,
                                        frame =>
                                        {
                                            if (Volatile.Read(ref overviewId) == overview)
                                                Queue(null, frame, overviewTopic: overview);
                                        },
                                        () =>
                                            !lifetime.IsCancellationRequested
                                            && socket.State == WebSocketState.Open
                                            && Interlocked.Read(ref queuedBytes)
                                                < WebUiLogFile.SocketBufferBytes
                                    );
                                }
                                catch (ObjectDisposedException)
                                {
                                    // Main is stopping.
                                    overviewId = null;
                                }
                            }
                        }
                    }
                }
                catch (WebUiAccessException)
                {
                    // Revoking a bound Session also invalidates the socket. Stop
                    // the receive loop instead of leaving it without an output pump.
                    lifetime.Cancel();
                    return;
                }
                catch (Exception error) when (!lifetime.IsCancellationRequested)
                {
                    LogUnavailable(error);
                    lifetime.Cancel();
                    return;
                }
                finally
                {
                    Interlocked.Add(ref queuedBytes, -accountedBytes);
                }
            }
        }
        var pumping = Pump();
        CancellationTokenSource? currentInitialization = null;
        var initializationTasks = new HashSet<Task>();
        try
        {
            var connected = new JsonObject { ["type"] = "connected" };
            if (principal is { Kind: "account" or "identity" })
            {
                connected["role"] = principal is { Kind: "identity", Role: "guest" } ? "webui" : principal.Role;
                if (principal.Role == "member")
                {
                    connected["agents"] = JsonData.WebNode(principal.Agents);
                    connected["sessions"] = JsonData.WebNode(principal.Sessions);
                }
                else if (scoped is not null)
                    connected["sessionIds"] = await runtime.Catalog.QueryAsync(scoped.SessionIds);
            }
            await Send(connected);
            while (
                socket.State is WebSocketState.Open or WebSocketState.CloseSent
                && !stopped.IsCancellationRequested
            )
            {
                JsonObject? input;
                try
                {
                    input = await Receive(socket, lifetime.Token);
                }
                catch (Exception error)
                    when (error is FormatException or System.Text.Json.JsonException)
                {
                    lock (gate)
                        if (closing)
                            continue;
                    await ProtocolError("Invalid subscription frame.");
                    break;
                }
                if (input is null)
                    break;
                lock (gate)
                    if (closing)
                        continue;
                if (
                    input["type"]?.GetValue<string>() != "set-subscriptions"
                    || input["revision"] is not JsonValue revisionValue
                    || !revisionValue.TryGetValue<long>(out var requested)
                    || requested < 1
                    || requested > 9007199254740991L
                    || input["sessionListActive"] is not JsonValue flag
                    || !flag.TryGetValue<bool>(out var active)
                )
                {
                    await ProtocolError("Invalid subscription revision or type.");
                    break;
                }
                if (requested <= revision)
                    continue;
                string[] requestedSessions;
                string[] requestedFull;
                ConversationWatch[] watches;
                string[] requestedList;
                try
                {
                    requestedFull = SessionListQueries.Ids(input["sessionIds"], MaxSubscriptions);
                    watches = ConversationWatch.Read(input["conversations"], MaxSubscriptions - requestedFull.Length);
                    requestedSessions = requestedFull.Concat(watches.Select(watch => watch.Id)).Distinct(StringComparer.Ordinal).ToArray();
                    requestedList = SessionListQueries
                        .Ids(input["sessionListIds"], MaxSubscriptions)
                        .Distinct(StringComparer.Ordinal)
                        .ToArray();
                }
                catch (SessionListQueryException error)
                {
                    await ProtocolError(error.Message);
                    break;
                }
                LogSubscription? logRequest;
                string? overviewRequest;
                try
                {
                    logRequest = ParseLogs(input["logs"]);
                    overviewRequest = ParseOverview(input["overview"]);
                }
                catch (FormatException error)
                {
                    await ProtocolError(error.Message);
                    break;
                }
                if (logRequest is not null && logs is null)
                {
                    await ProtocolError("Logs are unavailable.");
                    break;
                }
                // A moved Session can leave one member grant while the other
                // panes remain readable. Never resolve or admit the denied IDs.
                var denied = scoped?.Principal.Role == "member"
                    ? requestedSessions.Where(id => !scoped.Allows(id)).ToHashSet(StringComparer.Ordinal) : [];
                if (denied.Count > 0)
                {
                    requestedSessions = requestedSessions.Where(id => !denied.Contains(id)).ToArray();
                    requestedFull = requestedFull.Where(id => !denied.Contains(id)).ToArray();
                    watches = watches.Where(watch => !denied.Contains(watch.Id)).ToArray();
                }
                if (
                    scoped is not null
                    && (
                        (active || requestedList.Length > 0) && scoped.Principal.Role != "member"
                        || input["logs"] is not null
                        || input["overview"] is not null
                        || requestedSessions.Any(id => !scoped.Allows(id))
                    )
                )
                {
                    await ProtocolError("WebUI subscription is not bound to this session.");
                    break;
                }
                scoped?.ResetBindings();
                foreach (var requestedId in requestedSessions)
                    scoped?.Bind(requestedId);
                var resolvedSemantic = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
                foreach (var chunk in requestedSessions.Chunk(200))
                foreach (var pair in await runtime.Catalog.QueryAsync(() => runtime.Catalog.ResolveMany(chunk)))
                    resolvedSemantic[pair.Key] = pair.Value;
                var resolvedList = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
                foreach (var chunk in requestedList.Chunk(200))
                foreach (var pair in await runtime.Catalog.QueryAsync(() => runtime.Catalog.ResolveMany(chunk)))
                    if (scoped is null || SessionCatalog.Text(pair.Value["sessionId"]) is { } canonical && scoped.Allows(canonical))
                        resolvedList[pair.Key] = pair.Value;
                var listCanonical = resolvedList
                    .Values.Select(row => SessionCatalog.Text(row["sessionId"]))
                    .OfType<string>()
                    .Distinct(StringComparer.Ordinal)
                    .ToArray();
                string Resolve(string id) => SessionCatalog.Text(resolvedSemantic.GetValueOrDefault(id)?["sessionId"]) ?? id;
                var nextFull = requestedFull.Select(Resolve).ToHashSet(StringComparer.Ordinal);
                var nextFeeds = watches.GroupBy(watch => Resolve(watch.Id)).ToDictionary(group => group.Key,
                    group => group.GroupBy(watch => watch.Query).Select(same => new ConversationFeed(same.First() with
                    { Expanded = same.Any(watch => watch.Expanded) })).ToArray());
                lock (gate)
                {
                    if (closing)
                        continue;
                    if (logsId != logRequest?.Id)
                    {
                        stopLogs?.Invoke();
                        stopLogs = null;
                        logsId = null;
                    }
                    requestedLogs = logRequest;
                    if (overviewId != overviewRequest)
                    {
                        stopOverview?.Dispose();
                        stopOverview = null;
                        overviewId = null;
                    }
                    requestedOverview = overviewRequest;
                    revision = requested;
                    if (!initializing) { pending.Clear(); pendingBytes = 0; }
                    initializing = true;
                    full = nextFull;
                    foreach (var (id, views) in nextFeeds)
                        if (feeds.TryGetValue(id, out var prior))
                            foreach (var view in views)
                                if (prior.FirstOrDefault(old => old.Query == view.Query) is { } previousView)
                                    view.ContinueFrom(previousView);
                    feeds = nextFeeds;
                    sessionIds = requestedSessions.Select(Resolve).ToHashSet(StringComparer.Ordinal);
                    listIds = listCanonical.ToHashSet(StringComparer.Ordinal);
                    listActive = active;
                    // A superseding initialization carries only still-subscribed events.
                    pending.RemoveAll(item => item.Data.ContainsKey("projection") || !Subscribed(item.Data, item.Projection));
                    pendingBytes = pending.Sum(item => (long)item.Bytes);
                }
                CancellationTokenSource? previous;
                lock (gate)
                {
                    previous = currentInitialization;
                    currentInitialization = null;
                }
                try
                {
                    previous?.Cancel();
                }
                catch (ObjectDisposedException) { }
                var attempt = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
                lock (gate)
                    currentInitialization = attempt;
                var work = InitializeSubscriptions(
                    requested,
                    requestedSessions,
                    denied,
                    nextFull,
                    nextFeeds,
                    requestedList,
                    resolvedSemantic,
                    resolvedList,
                    listCanonical,
                    active,
                    attempt
                );
                lock (gate)
                    initializationTasks.Add(work);
                _ = work.ContinueWith(
                    done =>
                    {
                        _ = done.Exception;
                        lock (gate)
                            initializationTasks.Remove(done);
                    },
                    CancellationToken.None,
                    TaskContinuationOptions.ExecuteSynchronously,
                    TaskScheduler.Default
                );
            }
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (WebSocketException) { }
        catch (WebUiAccessException) { }
        finally
        {
            runtime.Changed -= Changed;
            runtime.Manager.Seen.Changed -= Seen;
            runtime.TopologyChanged -= Invalidated;
            runtime.Manager.IdentityMoved -= IdentityMoved;
            runtime.Manager.Timers.Changed -= TimersChanged;
            runtime.Manager.Webhooks.Changed -= WebhooksChanged;
            runtime.Manager.ChannelBindingsChanged -= ChannelsChanged;
            runtime.Manager.ChannelRegistry.Changed -= ChannelsChanged;
            runtime.Manager.Usage.Changed -= UsageChanged;
            runtime.Manager.Activity.Changed -= ActivityChanged;
            runtime.Manager.Proposals.Changed -= ProposalsChanged;
            runtime.Manager.Nodes.Changed -= NodesChanged;
            lifetime.Cancel();
            lock (gate)
            {
                stopLogs?.Invoke();
                stopLogs = null;
                logsId = null;
                stopOverview?.Dispose();
                stopOverview = null;
                overviewId = null;
            }
            output.Writer.TryComplete();
            Task[] work;
            lock (gate)
                work = initializationTasks.ToArray();
            try
            {
                await Task.WhenAll(work);
            }
            catch (OperationCanceledException) { }
            catch (WebSocketException) { }
            try
            {
                await pumping;
            }
            catch (OperationCanceledException) { }
            catch (WebSocketException) { }
            catch (WebUiAccessException) { }
            if (socket.State == WebSocketState.Open)
                try
                {
                    await socket.CloseAsync(
                        WebSocketCloseStatus.NormalClosure,
                        "Subscription closed",
                        CancellationToken.None
                    );
                }
                catch (WebSocketException) { }
        }
        async Task InitializeSubscriptions(
            long requested,
            string[] requestedSessions,
            HashSet<string> denied,
            HashSet<string> requestedFull,
            Dictionary<string, ConversationFeed[]> requestedFeeds,
            string[] requestedList,
            Dictionary<string, JsonObject> resolvedSemantic,
            Dictionary<string, JsonObject> resolvedList,
            string[] listCanonical,
            bool active,
            CancellationTokenSource attempt
        )
        {
            try
            {
                Dictionary<string, string?> semantic;
                Dictionary<string, SessionOwner?> admittedOwners;
                string? CurrentId(SessionOwner? owner)
                {
                    if (owner is null)
                        return null;
                    var current = runtime.Owner(owner.Id);
                    if (ReferenceEquals(current, owner))
                        return owner.Id;
                    if (current is null && runtime.Catalog.Get(owner.Id) is null)
                        return null;
                    throw new InvalidOperationException(
                        "Session changed while loading. Try again."
                    );
                }
                var failures = new List<(string Requested, Exception Error)>();
                try
                {
                    var admitted = await Task.WhenAll(
                        requestedSessions.Select(async id =>
                        {
                            try
                            {
                                return (
                                    Requested: id,
                                    Owner: await runtime.GetOwnerAsync(
                                        SessionCatalog.Text(
                                            resolvedSemantic.GetValueOrDefault(id)?["sessionId"]
                                        ) ?? id,
                                        attempt.Token
                                    ),
                                    Error: (Exception?)null
                                );
                            }
                            catch (Exception error)
                                when (error is not OperationCanceledException
                                    || !attempt.IsCancellationRequested
                                )
                            {
                                return (Requested: id, Owner: (SessionOwner?)null, Error: error);
                            }
                        })
                    );
                    admittedOwners = admitted
                        .Where(pair => pair.Error is null)
                        .ToDictionary(
                            pair => pair.Requested,
                            pair => pair.Owner,
                            StringComparer.Ordinal
                        );
                    semantic = new Dictionary<string, string?>(StringComparer.Ordinal);
                    foreach (var pair in admitted)
                    {
                        if (pair.Error is not null)
                        {
                            failures.Add((pair.Requested, pair.Error));
                            continue;
                        }
                        try
                        {
                            semantic[pair.Requested] = CurrentId(pair.Owner);
                        }
                        catch (InvalidOperationException error)
                        {
                            failures.Add((pair.Requested, error));
                        }
                    }
                }
                catch (OperationCanceledException) when (attempt.IsCancellationRequested)
                {
                    return;
                }
                catch (Exception error)
                {
                    LogUnavailable(error);
                    await Send(UnavailableFrame(error, requested), requested);
                    await CloseFailedInitialization(requested);
                    return;
                }
                if (failures.Count > 0)
                {
                    foreach (var (id, error) in failures)
                        LogUnavailable(error, id);
                    // The whole union closes, so name each failing Session (bounded) before the close.
                    foreach (var (id, error) in failures.Take(MaxUnavailableFrames))
                        await Send(UnavailableFrame(error, requested, id), requested);
                    await CloseFailedInitialization(requested);
                    return;
                }
                var existing = semantic
                    .Values.OfType<string>()
                    .Distinct(StringComparer.Ordinal)
                    .ToArray();
                lock (gate)
                {
                    if (revision != requested || attempt.IsCancellationRequested)
                        return;
                    // A move can also commit between catalog resolution and cold
                    // admission, before this revision installed its canonical set.
                    if (existing.Any(id => !sessionIds.Contains(id)))
                    {
                        _ = lifetime.CancelAsync();
                        return;
                    }
                    sessionIds = existing.ToHashSet(StringComparer.Ordinal);
                }
                var sessionMap = new JsonObject();
                var listMap = new JsonObject();
                foreach (var pair in semantic)
                    if (pair.Value is not null)
                        sessionMap[pair.Key] = pair.Value;
                foreach (var pair in resolvedList)
                    if (SessionCatalog.Text(pair.Value["sessionId"]) is { } canonical)
                        listMap[pair.Key] = canonical;
                await Send(
                    new JsonObject
                    {
                        ["type"] = "subscriptions-accepted",
                        ["revision"] = requested,
                        ["sessionResolutions"] = sessionMap,
                        ["sessionListResolutions"] = listMap,
                    },
                    requested
                );
                if (active)
                {
                    var view = new SessionListQueries(runtime);
                    await Send(
                        new JsonObject
                        {
                            ["type"] = "session-list-delta",
                            ["deletedIds"] = new JsonArray(
                                requestedList
                                    .Where(id => !listMap.ContainsKey(id))
                                    .Select(id => (JsonNode?)JsonValue.Create(id))
                                    .ToArray()
                            ),
                            ["sessions"] = await view.ProjectionRowsAsync(listCanonical),
                        },
                        requested
                    );
                }
                foreach (var id in denied.Concat(requestedSessions.Where(id => semantic[id] is null)))
                    await Send(
                        new JsonObject { ["type"] = "session-deleted", ["sessionId"] = id },
                        requested
                    );
                foreach (var id in existing)
                {
                    var owner = admittedOwners.Values.First(value => value?.Id == id)!;
                    if (CurrentId(owner) is null)
                    {
                        await Send(
                            new JsonObject { ["type"] = "session-deleted", ["sessionId"] = id },
                            requested
                        );
                        continue;
                    }
                    var technical = requestedFull.Contains(id);
                    var state = technical ? owner.BuildDto() : null;
                    var draft = technical ? WebUiContract.Draft(owner) : null;
                    if (CurrentId(owner) is null)
                    {
                        await Send(
                            new JsonObject { ["type"] = "session-deleted", ["sessionId"] = id },
                            requested
                        );
                        continue;
                    }
                    if (technical)
                        await Send(new JsonObject { ["type"] = "session-state", ["sessionId"] = id, ["session"] = state }, requested);
                    await Send(WebUiContract.ToolCalls(owner), requested);
                    if (technical) await Send(draft!, requested);
                    foreach (var feed in requestedFeeds.GetValueOrDefault(id) ?? [])
                    {
                        var start = await feed.Start(runtime.Manager, owner, scoped, attempt.Token);
                        await Send(start, requested, expectedOwner: owner, projected: feed);
                        var visible = feed.Expanded ? WebUiContract.Draft(owner) : feed.Stream.Draft(owner);
                        await Send(feed.Frame(visible), requested, expectedOwner: owner);
                    }
                }
                // Queue buffered events and applied together under the initialization gate.
                // No live pump can overtake the snapshots or the registration barrier.
                lock (gate)
                {
                    if (revision != requested || attempt.IsCancellationRequested)
                        return;
                    // A cold replacement after the last snapshot and before the
                    // barrier would otherwise lose its buffered commits.
                    if (admittedOwners.Values.Any(owner => owner is not null && requestedFeeds.ContainsKey(owner.Id)
                        && !ReferenceEquals(runtime.Manager.FindCanonical(owner.Id), owner) && !Gone(owner.Id)))
                    {
                        _ = lifetime.CancelAsync();
                        return;
                    }
                    pendingBytes = 0; // Transfer the retained events to the sender under the same gate.
                    foreach (var item in pending)
                        if (
                            Subscribed(item.Data, item.Projection)
                            && (
                                SessionCatalog.Text(item.Data["type"]) == "session-deleted"
                                || SessionCatalog.Text(item.Data["sessionId"]) is not { } id
                                || (
                                    runtime.Owner(id) is { } current
                                    && ReferenceEquals(
                                        current,
                                        item.Owner
                                            ?? admittedOwners.Values.FirstOrDefault(owner =>
                                                owner?.Id == id
                                            )
                                    )
                                )
                            )
                        )
                            Queue(requested, item.Data, projection: item.Projection);
                    pending.Clear();
                    Queue(
                        requested,
                        new JsonObject
                        {
                            ["type"] = "subscriptions-applied",
                            ["revision"] = requested,
                        }
                    );
                    initializing = false;
                }
            }
            catch (OperationCanceledException)
                when (attempt.IsCancellationRequested || lifetime.IsCancellationRequested) { }
            catch (WebSocketException)
            {
                lifetime.Cancel();
            }
            catch (WebUiAccessException)
            {
                lifetime.Cancel();
            }
            catch (Exception error)
            {
                LogUnavailable(error);
                await Send(UnavailableFrame(error, requested), requested);
                await CloseFailedInitialization(requested);
            }
            finally
            {
                lock (gate)
                {
                    if (ReferenceEquals(currentInitialization, attempt))
                        currentInitialization = null;
                }
                attempt.Dispose();
            }
        }
        async Task Send(
            JsonObject data,
            long? expectedRevision = null,
            string? expectedLogsId = null,
            bool queued = false,
            string? expectedOverviewId = null,
            SessionOwner? expectedOwner = null,
            ConversationFeed? projected = null
        )
        {
            var boundId = SessionCatalog.Text(data["sessionId"]);
            var tombstone = SessionCatalog.Text(data["type"]) == "session-deleted";
            if (!tombstone && boundId is not null && (expectedOwner is not null || scoped is not null)
                && runtime.Manager.FindCanonical(boundId) is null && Gone(boundId)) return;
            scoped?.Require();
            if (scoped is not null && boundId is not null)
            {
                // A tombstone only echoes the requested ID; it has no payload
                // and remains valid even when that ID is no longer readable.
                if (!tombstone) scoped.Require(boundId);
                if (data["session"] is JsonObject session)
                    data["session"] = scoped.Session(session);
            }
            if (scoped is not null)
            {
                if (data["type"]?.GetValue<string>() == "session-list-delta" && data["sessions"] is JsonArray rows)
                    foreach (var row in rows.OfType<JsonObject>())
                    {
                        scoped.Require(SessionCatalog.Text(row["id"])!);
                        var parent = SessionCatalog.Text(row["parentSessionId"]);
                        SessionListQueries.ListRow(row, parent is not null && scoped.Allows(parent) ? parent : null, 0,
                            SessionCatalog.Number(row["lastMessageTime"]) ?? 0);
                        row.Remove("childTotal");
                        row.Remove("subtreeActivityTime");
                    }
                data = scoped.ForViewer(data);
            }
            byte[] Encode() => JsonData.SerializeToUtf8Bytes(Foxwarm.Images.ImageTransport.Project(data), SendJson);
            var bytes = Encode();
            if (!queued && !Fits(Interlocked.Add(ref queuedBytes, bytes.Length) + Interlocked.Read(ref pendingBytes)))
            {
                Interlocked.Add(ref queuedBytes, -bytes.Length);
                return;
            }
            try
            {
                await sendGate.WaitAsync(lifetime.Token);
                try
                {
                    // Recheck at the same barrier that orders snapshots and actual writes.
                    lock (gate)
                        if (
                            closing
                            || (expectedRevision is long expected && expected != revision)
                            || (expectedLogsId is not null && expectedLogsId != logsId)
                            || (expectedOverviewId is not null && expectedOverviewId != overviewId)
                            // A queued notice outlives subscription revisions, not the list subscription.
                            || (queued && Notice(data) && !listActive)
                        )
                            return;
                    if (expectedOwner is not null && SessionCatalog.Text(data["sessionId"]) is { } bound)
                    {
                        if (!ReferenceEquals(runtime.Manager.FindCanonical(bound), expectedOwner))
                        {
                            if (Gone(bound)) return;
                            // A suffix may already have advanced. Never silently skip it.
                            lifetime.Cancel();
                            return;
                        }
                        scoped?.Require(bound);
                    }
                    scoped?.Require();
                    // Nor its Sessions' visibility: one may have left this viewer's scope since.
                    if (scoped is not null && data["seen"] is JsonObject seen)
                    {
                        var hidden = seen.Select(entry => entry.Key).Where(id => !scoped.Allows(id)).ToList();
                        if (hidden.Count > 0)
                        {
                            if (hidden.Count == seen.Count)
                                return;
                            foreach (var id in hidden)
                                seen.Remove(id);
                            bytes = Encode();
                        }
                    }
                    if (socket.State == WebSocketState.Open)
                    {
                        await socket.SendAsync(bytes, WebSocketMessageType.Text, true, lifetime.Token);
                        projected?.Written();
                        if (tombstone && boundId is not null)
                            lock (gate)
                                if (expectedRevision == revision)
                                {
                                    sessionIds.Remove(boundId);
                                    feeds.Remove(boundId);
                                    full.Remove(boundId);
                                }
                    }
                }
                finally
                {
                    sendGate.Release();
                }
            }
            finally
            {
                if (!queued)
                    Interlocked.Add(ref queuedBytes, -bytes.Length);
            }
        }
        async Task CloseFailedInitialization(long requested)
        {
            await sendGate.WaitAsync(lifetime.Token);
            try
            {
                lock (gate)
                {
                    if (revision != requested || closing)
                        return;
                    closing = true;
                }
                // Do not cancel the pending receive: cancellation aborts the socket and can
                // discard the error frame. Let the receive loop complete the close handshake.
                if (socket.State == WebSocketState.Open)
                    await socket.CloseOutputAsync(
                        WebSocketCloseStatus.NormalClosure,
                        "Subscription closed",
                        lifetime.Token
                    );
            }
            finally
            {
                sendGate.Release();
            }
        }
        async Task ProtocolError(string message)
        {
            await Send(new JsonObject { ["type"] = "protocol-error", ["message"] = message });
            await socket.CloseAsync(WebSocketCloseStatus.PolicyViolation, message, lifetime.Token);
        }
    }

    // `overview: {id}` subscribes this socket to System › Overview under that logical ID.
    private static string? ParseOverview(JsonNode? raw)
    {
        if (raw is null)
            return null;
        if (
            raw is not JsonObject obj
            || obj.Count != 1
            || obj["id"] is not JsonValue id
            || !id.TryGetValue<string>(out var text)
            || text.Length is 0 or > 128
        )
            throw new FormatException("Invalid overview subscription.");
        return text;
    }

    private static LogSubscription? ParseLogs(JsonNode? raw)
    {
        if (raw is null)
            return null;
        if (
            raw is not JsonObject obj
            || obj["id"] is not JsonValue id
            || !id.TryGetValue<string>(out var text)
            || text.Length is 0 or > 128
        )
            throw new FormatException("Invalid logs subscription.");
        LogCursor? cursor = null;
        if (obj.ContainsKey("cursor"))
        {
            if (
                obj["cursor"] is not JsonObject value
                || value["fileId"] is not JsonValue file
                || !file.TryGetValue<string>(out var fileId)
                || fileId.Length is 0 or > 256
                || value["offset"] is not JsonValue position
                || !position.TryGetValue<double>(out var offset)
                || !double.IsFinite(offset)
                || Math.Truncate(offset) != offset
                || offset < 0
                || offset > 9007199254740991L
            )
                throw new FormatException("Invalid logs cursor.");
            cursor = new(fileId, (long)offset);
        }
        return new(text, cursor);
    }

    private static async Task<JsonObject?> Receive(WebSocket socket, CancellationToken token)
    {
        using var stream = new MemoryStream();
        var buffer = new byte[4096];
        while (true)
        {
            var frame = await socket.ReceiveAsync(buffer, token);
            if (frame.MessageType == WebSocketMessageType.Close)
                return null;
            if (
                frame.MessageType != WebSocketMessageType.Text
                || stream.Length + frame.Count > MaxMessageBytes
            )
                throw new FormatException("Invalid subscription size or type.");
            stream.Write(buffer, 0, frame.Count);
            if (frame.EndOfMessage)
                break;
        }
        return JsonNode.Parse(stream.ToArray()) as JsonObject
            ?? throw new FormatException("Subscription must be an object.");
    }
}
