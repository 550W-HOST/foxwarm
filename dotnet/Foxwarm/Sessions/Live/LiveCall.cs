using System.Net.WebSockets;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Models;
using Foxwarm.Net;

namespace Foxwarm.Sessions;

internal sealed partial class SessionOwner
{
    internal LiveCall? LiveCall;
}

// The route holds the owner lease. The call loop is the only writer to either socket;
// the sideband reader stays alive briefly after revocation to collect final usage.
internal sealed partial class LiveCall : IDisposable
{
    private sealed record Browser(JsonObject Message);
    private sealed record Remote(JsonObject Message);
    private readonly SessionManager sessions;
    private readonly SessionOwner owner;
    private readonly string sessionId;
    private readonly long version;
    private readonly Func<bool> authorized;
    private readonly WebSocket browser;
    private readonly ClientWebSocket upstream = EgressHttp.WebSocket();
    private readonly LiveConnection connection;
    private readonly LiveUsage usage;
    private readonly LiveWork work;
    private readonly LiveTranscript transcript = new();
    private readonly HashSet<string> events = new(StringComparer.Ordinal);
    private readonly Channel<object> inbox = Channel.CreateBounded<object>(256);
    private readonly CancellationTokenSource active;
    private readonly CancellationTokenSource attached = new();
    private readonly TaskCompletionSource closed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource started = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private CancellationToken Token { get; }
    private string? failure;
    private long? expires;
    private bool hangup;

    internal LiveCall(SessionManager sessions, SessionOwner owner, LiveConnection connection,
        WebSocket browser, JsonObject sender, JsonObject? author, Func<bool> authorized,
        CancellationToken aborted, CancellationToken shutdown)
    {
        this.sessions = sessions;
        this.owner = owner;
        sessionId = owner.Id;
        version = owner.Entry.WithState(state => state.ConversationVersion);
        this.authorized = authorized;
        this.connection = connection;
        this.browser = browser;
        usage = new(connection);
        active = CancellationTokenSource.CreateLinkedTokenSource(aborted, shutdown, owner.Entry.IdentityLossToken);
        Token = active.Token;
        work = new(owner.Entry, owner.Registry, sender, author, RequireCurrent, Token,
            text => sessions.Secrets?.Redact(text, "live", sessionId) ?? text);
    }

    private void RequireCurrent()
    {
        Token.ThrowIfCancellationRequested();
        if (!authorized() || !sessions.Accepting || owner.Id != sessionId || owner.LiveCall != this
            || !ReferenceEquals(sessions.Find(sessionId), owner) || !owner.Entry.IdentityAvailable
            || owner.Entry.WithState(state => state.ConversationVersion != version))
            throw new OperationCanceledException();
    }

    internal async Task RunAsync()
    {
        Task client = Task.CompletedTask, server = Task.CompletedTask, timer = Task.CompletedTask;
        var created = false;
        var stage = "offer";
        if (Interlocked.CompareExchange(ref owner.LiveCall, this, null) is not null)
        {
            await LiveWire.SendAsync(browser, new JsonObject { ["type"] = "error", ["code"] = "busy" }, Token);
            await browser.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Token);
            return;
        }
        try
        {
            RequireCurrent();
            owner.Entry.Foreground.Changed += Observe;
            client = BrowserAsync();
            timer = TickAsync();
            await LiveWire.SendAsync(browser, new JsonObject
            {
                ["type"] = "ready", ["iceServers"] = connection.IceServers?.DeepClone(),
            }, attached.Token);
            // BrowserAsync is already listening for the offer while the browser gathers ICE.
            var background = await LiveBackground.CaptureAsync(sessions, owner, Token);
            var offer = await offered.Task.WaitAsync(TimeSpan.FromSeconds(60), Token);
            RequireCurrent();
            stage = "create";
            using var connect = CancellationTokenSource.CreateLinkedTokenSource(Token);
            connect.CancelAfter(TimeSpan.FromSeconds(20));
            var (answer, attach) = await LiveWire.CreateAsync(connection, sessions.Capabilities.Egress, offer, background, connect.Token);
            created = true;
            stage = "attach";
            await LiveWire.AttachAsync(upstream, connection, sessions.Capabilities.Egress, attach, connect.Token);
            server = SidebandAsync();
            await started.Task.WaitAsync(connect.Token);
            RequireCurrent();
            stage = "connection";
            await LiveWire.SendAsync(browser, new JsonObject { ["type"] = "answer", ["sdp"] = answer }, attached.Token);
            await foreach (var item in inbox.Reader.ReadAllAsync(Token))
            {
                RequireCurrent();
                await ProcessAsync(item);
            }
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
        catch (Exception)
        {
            failure = stage;
        }
        finally
        {
            try
            {
                owner.Entry.Foreground.Changed -= Observe;
                active.Cancel();
                usage.Video(false, Environment.TickCount64);
                await CloseUpstreamAsync();
            }
            finally
            {
                // The browser can redial as soon as it sees the terminal event.
                Interlocked.Exchange(ref owner.LiveCall, null);
            }
            await CloseBrowserAsync(client);
            attached.Cancel();
            await Task.WhenAll(client, server, timer);
            if (created)
            {
                try { await usage.RecordAsync(sessions.Journal, sessionId); }
                catch (Exception error) { owner.Entry.RecordBestEffortFailure(error); }
            }
        }
    }

    private readonly TaskCompletionSource<string> offered = new(TaskCreationOptions.RunContinuationsAsynchronously);

    private async Task BrowserAsync()
    {
        try
        {
            while (true)
            {
                var message = await LiveWire.ReadAsync(browser, attached.Token);
                switch (SessionWait.Text(message["type"]))
                {
                    case "offer" when SessionWait.Text(message["sdp"]) is { Length: > 0 } sdp:
                        offered.TrySetResult(sdp);
                        break;
                    case "hangup":
                        hangup = true;
                        return;
                    case "video" or "frame" or "stop":
                        await inbox.Writer.WriteAsync(new Browser(message), Token);
                        break;
                }
            }
        }
        catch (Exception) { }
        finally { active.Cancel(); }
    }

    private async Task SidebandAsync()
    {
        try
        {
            while (true)
            {
                var message = await LiveWire.ReadAsync(upstream, attached.Token);
                var type = SessionWait.Text(message["type"]);
                if (type is not ("session.started" or "session.closed" or "session.usage.updated"
                    or "session.input_transcript.delta" or "session.output_transcript.delta"
                    or "session.delegation.created" or "error"))
                    continue; // In particular, never enqueue reflected PCM.
                if (SessionWait.Text(message["event_id"]) is { } id && !events.Add(id))
                    continue;
                switch (type)
                {
                    case "session.started":
                        if (SessionWait.Number(message["session"]?["expires_at"]) is double time)
                            expires = (long)time;
                        started.TrySetResult();
                        break;
                    case "session.usage.updated":
                    case "session.closed":
                        usage.Observe(message["usage"] as JsonObject, type == "session.closed");
                        if (type == "session.closed")
                        {
                            closed.TrySetResult();
                            return;
                        }
                        break;
                    case "error" when SessionWait.Text(message["error"]?["client_event_id"]) is { Length: > 0 }:
                        break; // The peer rejected one append. Never retry it or redial.
                    case "error":
                        failure = "upstream";
                        return;
                    default:
                        if (!Token.IsCancellationRequested && !inbox.Writer.TryWrite(new Remote(message)))
                            return;
                        break;
                }
            }
        }
        catch (Exception) { }
        finally
        {
            if (!Token.IsCancellationRequested && !closed.Task.IsCompleted)
                failure ??= "sideband";
            active.Cancel();
        }
    }

    private void Observe(ForegroundEvent value)
    {
        if (value.Kind is ForegroundEventKind.Committed or ForegroundEventKind.Progress
            or ForegroundEventKind.Answer or ForegroundEventKind.Ended
            && !inbox.Writer.TryWrite(value))
            _ = active.CancelAsync();
    }

    private async Task TickAsync()
    {
        try
        {
            using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(100));
            while (await timer.WaitForNextTickAsync(Token))
            {
                RequireCurrent();
                if (expires is long end && DateTimeOffset.UtcNow.ToUnixTimeSeconds() >= end)
                    break;
                if (started.Task.IsCompleted)
                    inbox.Writer.TryWrite(timer);
            }
        }
        catch (OperationCanceledException) { }
        finally { active.Cancel(); }
    }

    private async Task CloseUpstreamAsync()
    {
        if (!closed.Task.IsCompleted && upstream.State == WebSocketState.Open)
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            try
            {
                await LiveWire.SendAsync(upstream, new JsonObject { ["type"] = "session.close" }, deadline.Token);
                await closed.Task.WaitAsync(deadline.Token);
            }
            catch (Exception) { }
        }
    }

    private async Task CloseBrowserAsync(Task client)
    {
        if (browser.State == WebSocketState.Open)
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(1));
            try
            {
                await LiveWire.SendAsync(browser, failure is not null && !hangup
                    ? new JsonObject { ["type"] = "error", ["code"] = failure }
                    : new JsonObject { ["type"] = "closed" }, deadline.Token);
                await browser.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, deadline.Token);
                // Cancelling a pending ReceiveAsync aborts the transport, including buffered
                // error/close frames. Give the peer a chance to acknowledge the close first.
                await client.WaitAsync(deadline.Token);
            }
            catch (Exception) { }
        }
    }

    public void Dispose()
    {
        active.Dispose();
        attached.Dispose();
        upstream.Dispose();
    }
}
