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
    private readonly CancellationTokenSource revoked;
    private readonly Channel<ForegroundEvent> feed = Channel.CreateBounded<ForegroundEvent>(2048);
    private readonly object promptGate = new();
    private readonly Dictionary<string, string> calls = new(StringComparer.Ordinal);
    private readonly HashSet<string> questions = new();
    private readonly JsonObject capabilities;
    private ForegroundTicket? ticket;
    private JsonNode? request;
    private bool ready;
    private bool presenting;
    private int overflow;
    private long historyVersion;
    private long nextSeq;
    private int disposed;
    private SessionOwner Owner => lease.Owner;
    private SessionManager Sessions => connection.Sessions;
    internal string Agent { get; }
    internal AcpBinding Binding { get; }
    internal string Key { get; }
    internal CancellationToken Token => revoked.Token;

    internal AcpAttachment(AcpEditorConnection connection, SessionManager.OwnerUse lease, AcpBinding binding,
        string key, JsonObject capabilities, bool live, bool notices)
    {
        this.connection = connection;
        this.lease = lease;
        this.live = live;
        this.notices = notices;
        this.capabilities = capabilities;
        revoked = CancellationTokenSource.CreateLinkedTokenSource(connection.Token);
        exact = Owner.Id;
        Agent = Owner.Agent;
        Binding = binding;
        Key = key;
        ReadTools(capabilities);
    }

    internal bool Current() => !Token.IsCancellationRequested && connection.Allows(Agent)
        && Sessions.AcpProjects.GetValueOrDefault(Binding.NodeId) == this
        && Owner.Id == exact && Owner.Agent == Agent && ReferenceEquals(Sessions.Find(exact), Owner)
        && AcpBinding.Read(Sessions.Catalog.Get(exact)) == Binding
        && Sessions.CurrentNode(Owner) == Binding.NodeId;

    internal bool Includes(SessionOwner caller) => Current() && ReferenceEquals(Sessions.Find(caller.Id), caller)
        && (caller == Owner || Sessions.Catalog.PathIds(caller.Id).Contains(exact, StringComparer.Ordinal));

    private void RequireCurrent()
    {
        if (!Current())
            throw new InvalidDataException("Editor attachment expired.");
    }

    private bool ValidProjection() => Current() && Owner.Entry.WithState(state => state.HistoryVersion == historyVersion);

    private ValueTask SendAsync(JsonObject rpc) => connection.SendAsync(rpc, () =>
    {
        if (ValidProjection())
            return true;
        if (!Token.IsCancellationRequested)
            connection.Stop();
        return false;
    });

    private void Observe(ForegroundEvent value)
    {
        if (!feed.Writer.TryWrite(value) && !Token.IsCancellationRequested && Interlocked.Exchange(ref overflow, 1) == 0)
            _ = Task.Run(connection.Stop);
    }

    internal async Task StartAsync(JsonNode id, bool load)
    {
        Owner.Entry.Foreground.Changed += Observe;
        RequireCurrent();
        var baseline = Owner.Entry.Snapshot();
        historyVersion = baseline.HistoryVersion;
        nextSeq = baseline.NextMessageSeq;
        if (load)
            foreach (var message in AcpConversation.Effective(baseline, Owner.Archive))
            {
                Token.ThrowIfCancellationRequested();
                await ProjectAsync(message);
            }
        if (Volatile.Read(ref overflow) != 0 || !ValidProjection())
            throw new InvalidDataException();
        var result = new JsonObject();
        if (!load)
            result["sessionId"] = Binding.PublicId;
        lock (promptGate)
            ready = true;
        await SendAsync(Reply(id, result));
        _ = Task.Run(ConsumeAsync);
    }

    internal bool HasPendingRequest
    {
        get { lock (promptGate) return ticket is not null; }
    }

    internal bool BeginReload()
    {
        lock (promptGate)
        {
            if (!ready || ticket is not null)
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
            if (!ready || ticket is not null)
            {
                _ = SendAsync(Error(id, -32003, Busy));
                return;
            }
            RequireCurrent();
            ticket = Owner.Registry.Ingress.SubmitForeground(exact, parts, RequireCurrent, Token);
            request = id;
        }
    }

    internal void Cancel()
    {
        ForegroundTicket? target;
        lock (promptGate)
            target = ticket;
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
            await InteractionsAsync();
            long? sequence = null;
            await foreach (var item in feed.Reader.ReadAllAsync(Token))
            {
                if (!ValidProjection() || sequence is { } previous && item.Sequence != previous + 1)
                    throw new InvalidDataException();
                sequence = item.Sequence;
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
                        await InteractionsAsync();
                        break;
                    case SessionEventKind.Deleted:
                        throw new InvalidDataException();
                }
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
                    await SendAsync(Complete(id, end));
                }
            }
        }
        catch (Exception)
        {
            if (!Token.IsCancellationRequested)
                connection.Stop();
        }
        finally { connection.Detach(this); }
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
