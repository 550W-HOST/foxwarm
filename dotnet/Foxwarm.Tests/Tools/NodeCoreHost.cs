using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.CliNode;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Logging;

namespace Foxwarm.Tests;

// A small Node host for the core's host options: an owned Main-like WebSocket peer that
// accepts every client connection separately, and a client built over the library.
internal sealed class NodeCorePeer : IAsyncDisposable
{
    private readonly Channel<NodeCoreSocket> accepted = Channel.CreateUnbounded<NodeCoreSocket>();
    private WebApplication app = null!;

    internal string Url { get; private set; } = "";

    internal static async Task<NodeCorePeer> Start()
    {
        var peer = new NodeCorePeer();
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { Args = [] });
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        peer.app = builder.Build();
        peer.app.UseWebSockets();
        peer.app.Map(
            "/node_ws",
            async context =>
            {
                using var socket = await context.WebSockets.AcceptWebSocketAsync();
                var connection = new NodeCoreSocket(socket, context.Request.QueryString.Value ?? "");
                await peer.accepted.Writer.WriteAsync(connection);
                await connection.Serve();
            }
        );
        await peer.app.StartAsync();
        peer.Url = peer.app.Urls.Single();
        return peer;
    }

    internal async Task<NodeCoreSocket> Accept(double seconds = 10) =>
        await accepted.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(seconds));

    // True when no client connected within the window.
    internal async Task<bool> NoConnectionWithin(TimeSpan window)
    {
        using var timeout = new CancellationTokenSource(window);
        try
        {
            await accepted.Reader.WaitToReadAsync(timeout.Token);
            return false;
        }
        catch (OperationCanceledException)
        {
            return true;
        }
    }

    public async ValueTask DisposeAsync()
    {
        await app.StopAsync();
        await app.DisposeAsync();
    }
}

internal sealed class NodeCoreSocket(WebSocket socket, string query)
{
    private readonly Channel<JsonObject> incoming = Channel.CreateUnbounded<JsonObject>();
    private readonly TaskCompletionSource<(WebSocketCloseStatus? Status, string? Reason)> closed =
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    internal string Query { get; } = query;

    // The client's close status and description, when the client closed.
    internal Task<(WebSocketCloseStatus? Status, string? Reason)> Closed => closed.Task;

    internal async Task Serve()
    {
        try
        {
            var buffer = new byte[65536];
            while (socket.State is WebSocketState.Open or WebSocketState.CloseSent)
            {
                using var frame = new MemoryStream();
                ValueWebSocketReceiveResult read;
                do
                {
                    read = await socket.ReceiveAsync(buffer.AsMemory(), default);
                    if (read.MessageType == WebSocketMessageType.Close)
                    {
                        closed.TrySetResult((socket.CloseStatus, socket.CloseStatusDescription));
                        if (socket.State == WebSocketState.CloseReceived)
                            await socket.CloseOutputAsync(
                                WebSocketCloseStatus.NormalClosure,
                                "",
                                default
                            );
                        return;
                    }
                    frame.Write(buffer, 0, read.Count);
                } while (!read.EndOfMessage);
                await incoming.Writer.WriteAsync(JsonNode.Parse(frame.ToArray())!.AsObject());
            }
        }
        catch (Exception error) when (error is OperationCanceledException or WebSocketException)
        { }
        finally
        {
            closed.TrySetResult((null, null));
        }
    }

    internal async Task<JsonObject> Next(double seconds = 10) =>
        await incoming.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(seconds));

    // The next frame of the given type; frames of other types are skipped.
    internal async Task<JsonObject> Next(string type, double seconds = 10)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(seconds));
        while (true)
        {
            var frame = await incoming.Reader.ReadAsync(deadline.Token);
            if (frame["type"]?.ToString() == type)
                return frame;
        }
    }

    internal async Task Send(JsonObject frame) =>
        await socket.SendAsync(
            Encoding.UTF8.GetBytes(frame.ToJsonString()),
            WebSocketMessageType.Text,
            true,
            default
        );

    internal async Task<JsonObject> Register(string nodeId = "one")
    {
        var registration = await Next();
        Assert.Equal("node_register", registration["type"]!.ToString());
        await Send(
            new JsonObject
            {
                ["type"] = "registered",
                ["nodeId"] = nodeId,
                ["nodeProtocol"] = new JsonObject
                {
                    ["negotiated"] = 3,
                    ["master"] = new JsonObject { ["min"] = 1, ["max"] = 3 },
                },
            }
        );
        return registration;
    }

    // Main's side of a close it initiates.
    internal Task Close(WebSocketCloseStatus status, string reason) =>
        socket.CloseOutputAsync(status, reason, default);

    // Acknowledges a correlated Node request such as a completion session_event.
    internal Task Accept(JsonObject request) =>
        Send(
            new JsonObject
            {
                ["type"] = "session_event_accepted",
                ["requestId"] = request["requestId"]!.DeepClone(),
            }
        );
}

internal sealed class NodeCoreClient : IAsyncDisposable
{
    private readonly CancellationTokenSource stop = new();
    private readonly List<NodeConnectionEvent> events = [];
    private readonly List<(string State, string Detail)> lines = [];
    private readonly SemaphoreSlim activity = new(0);
    private Task? running;

    internal NodeCoreClient(
        string host,
        string root,
        Func<NodeClientOptions, NodeClientOptions>? configure = null,
        NodePaths? paths = null,
        bool authenticated = true,
        string? nodeId = null,
        string? authToken = null
    )
    {
        Root = root;
        var options = new NodeClientOptions(
            host,
            authenticated ? nodeId ?? "one" : null,
            null,
            authenticated ? authToken ?? "synthetic-client-token" : null,
            null,
            LocalTrigger: false,
            OnStatus: (state, detail) =>
            {
                lock (lines)
                    lines.Add((state, detail));
            }
        )
        {
            OnConnectionState = change =>
            {
                lock (events)
                    events.Add(change);
            },
            OnActivityChanged = () => activity.Release(),
        };
        Client = new NodeClient(
            configure?.Invoke(options) ?? options,
            // Owned Agent files, independent of the runner's FOXWARM_AGENTS_DIR.
            paths ?? new NodePaths(root, Path.Combine(root, "agents"))
        )
        {
            ExecLaunch = OperatingSystem.IsLinux() ? SetsidLaunch : null,
        };
    }

    internal string Root { get; }
    internal NodeClient Client { get; }
    internal Task Running => running!;

    internal NodeConnectionEvent[] Events
    {
        get
        {
            lock (events)
                return events.ToArray();
        }
    }

    internal (string State, string Detail)[] Lines
    {
        get
        {
            lock (lines)
                return lines.ToArray();
        }
    }

    internal NodeCoreClient Start()
    {
        running = Client.Run(stop.Token);
        return this;
    }

    // Waits until a predicate over the client holds, observing activity notifications.
    internal async Task<T> Until<T>(Func<T?> probe, double seconds = 10)
        where T : class
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(seconds));
        while (true)
        {
            if (probe() is { } value)
                return value;
            try
            {
                await activity.WaitAsync(TimeSpan.FromMilliseconds(50), deadline.Token);
            }
            catch (OperationCanceledException)
            {
                throw new TimeoutException("Condition not reached");
            }
        }
    }

    internal Task<NodeConnectionEvent> State(NodeConnectionState state, double seconds = 10) =>
        Until(() => Events.FirstOrDefault(change => change.State == state), seconds);

    // Waits for a status line, which follows its typed event.
    internal Task<string> Line(string state, double seconds = 10) =>
        Until(() => Lines.Where(entry => entry.State == state).Select(entry => entry.Detail).FirstOrDefault(), seconds);

    // The test runner is not a CLI executable, so the detached wrapper is started with setsid
    // directly instead of the same-executable launch helper.
    internal static int SetsidLaunch(System.Diagnostics.ProcessStartInfo start)
    {
        var shell = new System.Diagnostics.ProcessStartInfo(
            "setsid",
            ["/bin/bash", start.ArgumentList[^1]]
        )
        {
            WorkingDirectory = start.WorkingDirectory,
            UseShellExecute = false,
        };
        shell.Environment.Clear();
        foreach (var pair in start.Environment)
            shell.Environment[pair.Key] = pair.Value;
        using var process = System.Diagnostics.Process.Start(shell)!;
        return process.Id;
    }

    public async ValueTask DisposeAsync()
    {
        stop.Cancel();
        if (running is not null)
            await running.WaitAsync(TimeSpan.FromSeconds(15));
        stop.Dispose();
    }
}
