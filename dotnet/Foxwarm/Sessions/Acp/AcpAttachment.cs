using System.Text.Json.Nodes;
using System.Threading.Channels;
using static Foxwarm.AcpWire;

namespace Foxwarm.Sessions;

// An attachment owns a single observation stream, not the Session's work. Never wait for
// a socket, read Session state or re-enter the owner from the synchronous event callback.
internal sealed partial class AcpAttachment : IDisposable
{
    internal const string Busy = "The Session is busy. Open WebUI to inspect or stop the current work, then try again.";
    private readonly AcpEditorConnection connection;
    private readonly SessionManager.OwnerUse lease;
    private readonly string exact;
    private readonly bool live;
    private readonly bool notices;
    private readonly bool compaction;
    private readonly bool form;
    internal JsonArray Directories { get; }
    internal string? DirectorySet { get; }
    private readonly CancellationTokenSource revoked;
    private readonly Channel<ForegroundEvent> feed = Channel.CreateBounded<ForegroundEvent>(2048);
    private readonly object promptGate = new();
    private readonly Dictionary<string, string> calls = new(StringComparer.Ordinal);
    private readonly HashSet<string> questions = new();
    private readonly JsonObject capabilities;
    private ForegroundTicket? ticket;
    private CancellationTokenSource? compactStop;
    private JsonNode? request;
    private bool ready;
    private bool presenting;
    private int overflow;
    private long historyVersion;
    private long conversationVersion;
    private long nextSeq;
    private int disposed;
    private SessionOwner Owner => lease.Owner;
    private SessionManager Sessions => connection.Sessions;
    internal string Agent { get; }
    internal AcpBinding Binding { get; }
    internal string Key { get; }
    internal CancellationToken Token => revoked.Token;

    internal AcpAttachment(AcpEditorConnection connection, SessionManager.OwnerUse lease, AcpBinding binding,
        string key, JsonObject capabilities, bool live, bool notices, bool compaction = false,
        bool form = false, JsonArray? directories = null)
    {
        this.connection = connection;
        this.lease = lease;
        this.live = live;
        this.notices = notices;
        this.compaction = compaction;
        this.form = form;
        Directories = directories ?? [];
        if (Directories.Count > 0)
            DirectorySet = new JsonArray(Directories.Select(Text).Distinct(StringComparer.Ordinal)
                .Order(StringComparer.Ordinal).Select(path => (JsonNode?)path).ToArray()).ToJsonText();
        this.capabilities = capabilities;
        revoked = CancellationTokenSource.CreateLinkedTokenSource(connection.Token);
        exact = Owner.Id;
        Agent = Owner.Agent;
        Binding = binding;
        Key = key;
        ReadTools(capabilities);
    }

    // The lease pins the exact owner. Recheck its live authority at delivery, including
    // queued frames overtaken by a move or deletion, without reading the catalog per frame.
    internal bool Current() => !Token.IsCancellationRequested && connection.AllowsAttached(Agent)
        && Sessions.AcpProjects.GetValueOrDefault(Binding.NodeId) == this
        && Owner.Id == exact && Owner.Agent == Agent && ReferenceEquals(Sessions.FindCanonical(exact), Owner)
        && Owner.Entry.WithState(state => AcpBinding.Read(state.AuthorityEnvelope) == Binding);

    internal bool Includes(string session) => Current()
        && (session == exact || Sessions.Catalog.PathIds(session).Contains(exact, StringComparer.Ordinal));

    internal bool Includes(SessionOwner caller) => ReferenceEquals(Sessions.Find(caller.Id), caller) && Includes(caller.Id);

    private void RequireCurrent()
    {
        if (!Current())
            throw new InvalidDataException("Editor attachment expired.");
    }

    private const string Reload = "Session history changed. Reload this Session to continue.";

    private bool ValidProjection() => Current() && Owner.Entry.WithState(state => state.ConversationVersion == conversationVersion);

    private void RequireProjection()
    {
        if (!ValidProjection())
            throw new InvalidDataException(Reload);
    }

    private ValueTask SendAsync(JsonObject rpc) => connection.SendAsync(rpc, ValidProjection);

    // A queued reply, unlike an update, cannot simply be dropped when a deletion
    // overtakes the writer. End this RPC without exposing a stale replay as complete.
    private ValueTask RespondAsync(JsonObject rpc) => connection.SendAsync(rpc, () =>
    {
        if (!ValidProjection())
        {
            rpc.Remove("result");
            rpc["error"] = new JsonObject { ["code"] = -32004, ["message"] = Reload };
        }
        return true;
    });

    private void Observe(ForegroundEvent value)
    {
        if (!feed.Writer.TryWrite(value) && !Token.IsCancellationRequested && Interlocked.Exchange(ref overflow, 1) == 0)
            _ = Task.Run(connection.Stop);
    }

    internal async Task StartAsync(JsonNode id, bool load)
    {
        RequireCurrent();
        if (load && Sessions.CurrentNode(Owner) != Binding.NodeId)
        {
            await Owner.Entry.SaveLane.CommitNodeAsync(Binding.NodeId, condition: Current, initialCwd: Binding.Cwd);
            RequireCurrent();
        }
        Owner.Entry.Foreground.Changed += Observe;
        var baseline = Owner.Entry.WithState(state =>
        {
            conversationVersion = state.ConversationVersion;
            return state.Snapshot();
        });
        historyVersion = baseline.HistoryVersion;
        nextSeq = baseline.NextMessageSeq;
        if (load)
            foreach (var message in AcpConversation.Effective(baseline, Owner.Archive))
            {
                Token.ThrowIfCancellationRequested();
                if (Owner.Entry.WithState(state => state.ConversationVersion != conversationVersion))
                    break;
                await ProjectAsync(message);
            }
        if (Volatile.Read(ref overflow) != 0 || !Current())
            throw new InvalidDataException();
        var result = new JsonObject();
        if (connection.Grant.ModelSelection)
        {
            lastOptions = Options();
            result["configOptions"] = lastOptions;
        }
        if (!load)
            result["sessionId"] = Binding.PublicId;
        lock (promptGate)
            ready = true;
        await RespondAsync(Reply(id, result));
        _ = Task.Run(ConsumeAsync);
    }

    internal bool HasPendingRequest
    {
        get { lock (promptGate) return ticket is not null || compactStop is not null; }
    }

    internal bool BeginReload()
    {
        lock (promptGate)
        {
            if (!ready || ticket is not null || compactStop is not null)
                return false;
            ready = false;
            return true;
        }
    }

    internal void Prompt(JsonNode id, JsonObject args)
    {
        var parts = args["prompt"]!.AsArray().Select(value =>
        {
            var block = value!.AsObject();
            var text = Text(block["type"]) switch
            {
                "text" => Text(block["text"]) ?? throw new InvalidDataException(),
                "resource_link" => $"[Resource: {Required(block, "name")} — {Required(block, "uri")}]",
                _ => throw new InvalidDataException(),
            };
            return new JsonObject { ["text"] = text };
        }).ToArray();
        lock (promptGate)
        {
            if (!ValidProjection())
            {
                _ = connection.SendAsync(Error(id, -32004, Reload));
                return;
            }
            if (!ready || ticket is not null || compactStop is not null)
            {
                _ = RespondAsync(Error(id, -32003, Busy));
                return;
            }
            const string command = "/compact";
            if (compaction && parts.Length > 0 && Text(parts[0]["text"])?.Trim() is { } text
                && text.StartsWith(command, StringComparison.Ordinal)
                && (text == command || char.IsWhiteSpace(text[command.Length])))
            {
                if (text != command || parts.Length != 1)
                {
                    _ = RespondAsync(Error(id, -32602, "/compact takes no arguments."));
                    return;
                }
                compactStop = new CancellationTokenSource();
                _ = CompactAsync(id, compactStop);
                return;
            }
            ticket = Owner.Registry.Ingress.SubmitForeground(exact, parts, RequireProjection, Token);
            request = id;
        }
    }

    private async Task CompactAsync(JsonNode id, CancellationTokenSource stop)
    {
        Task<CompactOutcome>? background = null;
        JsonObject End(string reason = "end_turn") => Reply(id, new JsonObject { ["stopReason"] = reason });
        JsonObject response;
        try
        {
            RequireProjection();
            if (Owner.Entry.WithState(state => state.History.Count == 0))
            {
                await MessageAsync(false, "There is nothing to compact.");
                response = End();
            }
            else
            {
                var admission = await Owner.Compactor.StartManualAsync(stopStandalone: stop.Token);
                if (admission.Completion is not { } completion)
                    response = stop.IsCancellationRequested ? End("cancelled") : Error(id, -32003, Busy);
                else if (admission.Background && !completion.IsCompleted)
                {
                    background = completion;
                    response = End();
                }
                else
                {
                    var outcome = await completion;
                    if (outcome is CompactOutcome.Empty or CompactOutcome.Failed)
                        await MessageAsync(false, CompactResult(outcome));
                    response = End(outcome == CompactOutcome.Cancelled ? "cancelled" : "end_turn");
                }
            }
        }
        catch (Exception)
        {
            response = Error(id, -32004, "Could not start compaction. Check WebUI.");
        }
        finally
        {
            lock (promptGate)
                compactStop = null;
            stop.Dispose();
        }
        try
        {
            await RespondAsync(response);
            if (background is not null && (notices || live))
            {
                var outcome = await background.WaitAsync(Token);
                if (outcome != CompactOutcome.Committed)
                    await EventAsync(CompactResult(outcome));
            }
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
    }

    private static string CompactResult(CompactOutcome outcome) => outcome switch
    {
        CompactOutcome.Empty => "There is nothing to compact.",
        CompactOutcome.Cancelled => "Compaction was cancelled.",
        _ => "Compaction failed. Check WebUI for details.",
    };

    internal void Cancel()
    {
        ForegroundTicket? target;
        lock (promptGate)
        {
            target = ticket;
            if (compactStop is not null)
                _ = compactStop.CancelAsync();
        }
        target?.Cancel();
    }

    private async Task ConsumeAsync()
    {
        try
        {
            var failures = capabilities["failed"] as JsonArray;
            if ((live || notices) && failures is { Count: > 0 })
            {
                await EventAsync("Unavailable editor MCP servers: " + string.Join(", ", failures.Select(Text)));
                failures = null;
            }
            if (ValidProjection())
            {
                if (compaction)
                    await UpdateAsync(new JsonObject
                    {
                        ["sessionUpdate"] = "available_commands_update",
                        ["availableCommands"] = new JsonArray(new JsonObject { ["name"] = "compact", ["description"] = "Compact this Session’s context" }),
                    });
                await RefreshOptionsAsync();
                await InteractionsAsync();
            }
            long? sequence = null;
            await foreach (var item in feed.Reader.ReadAllAsync(Token))
            {
                if (!ValidProjection())
                {
                    if (Current())
                        await EndProjectionAsync();
                    return;
                }
                if (sequence is { } previous && item.Sequence != previous + 1)
                    throw new InvalidDataException();
                sequence = item.Sequence;
                if (item.CompactVersion is long version && version > historyVersion)
                {
                    historyVersion = version;
                    await CompactedAsync(item.CompletionSeq, version);
                    await UsageAsync();
                }
                ForegroundTicket? active;
                lock (promptGate)
                    active = ticket;
                // Submitting a request can race an unrelated owner turn that returns Busy.
                // Conservative clients see a turn only once the owner selects their input.
                if (item.Kind == ForegroundEventKind.Selected && active is not null && item.InputId == active.InputId)
                {
                    presenting = true;
                    if (failures is { Count: > 0 })
                    {
                        await EventAsync("Unavailable editor MCP servers: " + string.Join(", ", failures.Select(Text)));
                        failures = null;
                    }
                }
                switch (item.Update?.Kind)
                {
                    case SessionEventKind.MessageCommitted when item.Update.Data is JsonObject row:
                        await AppendAsync(row, active);
                        break;
                    case SessionEventKind.QueueHistoryAppended when item.Update.Data is JsonArray rows:
                        foreach (var message in rows.OfType<JsonObject>())
                            await AppendAsync(message, active);
                        break;
                    case SessionEventKind.StateChanged:
                        await RefreshOptionsAsync();
                        await InteractionsAsync();
                        break;
                    case SessionEventKind.Deleted:
                        throw new InvalidDataException();
                }
                if (item.End is not null)
                    await UsageAsync();
                if (item.End is { } end && active is not null && end.InputId == active.InputId)
                {
                    await InteractionsAsync();
                    if (end.Ending == ForegroundEnding.Suspended && Owner.Entry.WithState(state => SessionQuestions.Open(state.Meta).Length == 0))
                        await MessageAsync(false, "The Session is waiting. Open WebUI for details.");
                    JsonNode id;
                    lock (promptGate)
                    {
                        id = request!;
                        request = null;
                        ticket = null;
                    }
                    presenting = false;
                    await RespondAsync(Complete(id, end));
                }
            }
        }
        catch (Exception)
        {
            if (!Token.IsCancellationRequested)
                connection.Stop();
        }
    }

    private async Task EndProjectionAsync()
    {
        // The project stays online: a clear or deletion does not revoke a workspace,
        // interrupt a command, or close other Sessions carried by the same bridge.
        Owner.Entry.Foreground.Changed -= Observe;
        JsonNode? pending;
        lock (promptGate)
        {
            pending = request;
            request = null;
            ticket = null;
        }
        foreach (var rpc in permissions.Values.Concat(forms.Values))
            if (connection.Forget(rpc))
                await connection.SendAsync(new JsonObject
                {
                    ["jsonrpc"] = "2.0", ["method"] = "$/cancel_request", ["params"] = new JsonObject { ["requestId"] = rpc },
                });
        if (pending is not null)
            await connection.SendAsync(Error(pending, -32004, Reload));
        if (notices || live)
            await connection.SendAsync(Update(notices
                ? new JsonObject { ["sessionUpdate"] = "notice", ["severity"] = "info", ["title"] = Reload }
                : new JsonObject { ["sessionUpdate"] = "agent_message_chunk", ["content"] = Content(Reload) }), Current);
    }

    internal static JsonObject Complete(JsonNode id, ForegroundEnd end)
    {
        var stop = end.Ending switch
        {
            ForegroundEnding.Cancelled => "cancelled",
            ForegroundEnding.MaxTokens => "max_tokens",
            ForegroundEnding.MaxTurnRequests => "max_turn_requests",
            ForegroundEnding.Completed or ForegroundEnding.Suspended => "end_turn",
            ForegroundEnding.Refusal when !end.RequestFailed => "end_turn",
            _ => null,
        };
        if (stop is not null)
            return Reply(id, new JsonObject { ["stopReason"] = stop });
        if (end.Ending == ForegroundEnding.Busy)
            return Error(id, -32003, Busy);
        return Error(id, -32004, end.Accepted
            ? "Input accepted, but processing failed. Check WebUI before retrying."
            : "The Session could not accept the input. Check WebUI and retry.");
    }

    private async Task AppendAsync(JsonObject row, ForegroundTicket? active)
    {
        var seq = AcpConversation.Sequence(row);
        if (seq < nextSeq)
            return;
        nextSeq = seq + 1;
        if (active?.Input.Seq == seq)
            return;
        if (presenting || live)
            await ProjectAsync(row);
        else if (notices && Text(row["role"]) == "model")
            await EventAsync("The Session has updates. Reload it to view them.");
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0)
            return;
        _ = revoked.CancelAsync();
        Owner.Entry.Foreground.Changed -= Observe;
        feed.Writer.TryComplete();
        Sessions.AcpProjects.TryRemove(new(Binding.NodeId, this));
        CancelInteractions();
        lease.Dispose();
    }
}
