using System.Collections.Concurrent;
using System.Net.Sockets;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Code;
using Foxwarm.Nodes;

namespace Foxwarm.CliNode;

/// <summary>
/// The <c>port-tunnel</c> v1 service of one Main connection (a WebSocket connection or a stdio
/// channel): <c>listening</c> and loopback-only <c>open</c>, then byte streams carried as
/// bounded <c>data</c> frames with credit-based flow control in both directions. Every stream
/// ends with its connection. There is no host argument: a stream reaches only this Node's own
/// 127.0.0.1 or ::1, never another destination, and never a listener of this process.
/// </summary>
internal sealed class NodePortTunnel(Func<JsonObject, Task> send) : IAsyncDisposable
{
    private readonly ConcurrentDictionary<string, Tunnel> streams = new(StringComparer.Ordinal);
    private int disposed;

    internal TimeSpan IdleTimeout { get; init; } = PortTunnelProtocol.NodeIdle;
    internal TimeSpan ConnectTimeout { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>Whether this process itself listens on a port; such a port is never a target.</summary>
    internal Func<int, bool> OwnPort { get; init; } = port => LoopbackListeners.OwnPorts().Contains(port);

    internal int Count => streams.Count;

    /// <summary>A correlated request: <c>listening</c> or <c>open</c>.</summary>
    internal async Task<JsonObject> Request(string operation, JsonObject args)
    {
        switch (operation)
        {
            case "listening":
                if (!LoopbackListeners.Supported)
                    throw new CodeServiceException(
                        "UnsupportedOperation",
                        "Listing listening ports isn't supported on this platform.",
                        501
                    );
                var ports = new JsonArray();
                foreach (var listener in LoopbackListeners.Read())
                {
                    var entry = new JsonObject
                    {
                        ["port"] = listener.Port,
                        ["family"] = listener.Family,
                        ["address"] = listener.Address,
                    };
                    if (listener.ProcessName is { } name)
                        entry["processName"] = name;
                    ports.Add((JsonNode)entry);
                }
                return new JsonObject { ["ports"] = ports };
            case "open":
                return await Open(args);
            default:
                throw new CodeServiceException("UnsupportedOperation", "Unsupported port-tunnel operation: " + operation, 400);
        }
    }

    /// <summary>
    /// A one-way command (<c>data</c>, <c>ack</c>, <c>end</c>, <c>close</c>). It only queues
    /// work, so the receive loop can call it in arrival order; a stream's own frames therefore
    /// keep their order.
    /// </summary>
    internal void Command(string operation, JsonObject args)
    {
        var id = NodeFileTools.Text(args["streamId"]);
        if (id is null || !streams.TryGetValue(id, out var tunnel))
            return;
        switch (operation)
        {
            case "data":
                byte[] bytes;
                try
                {
                    bytes = Convert.FromBase64String(NodeFileTools.Text(args["data"]) ?? "");
                }
                catch (FormatException)
                {
                    tunnel.Fail("ProtocolError", "Invalid stream data.");
                    return;
                }
                tunnel.Incoming(bytes);
                break;
            case "ack":
                if (Whole(args["bytes"]) is { } credit && credit > 0)
                    tunnel.Credit(credit);
                else
                    tunnel.Fail("ProtocolError", "Invalid stream acknowledgement.");
                break;
            case "end":
                tunnel.EndInput();
                break;
            case "close":
                tunnel.Close(notify: false);
                break;
        }
    }

    private async Task<JsonObject> Open(JsonObject args)
    {
        var id = NodeFileTools.Text(args["streamId"]);
        if (!PortTunnelProtocol.ValidStreamId(id))
            throw new CodeServiceException("InvalidArgument", "streamId is invalid.", 400);
        if (Whole(args["port"]) is not { } whole || whole is < 1 or > 65535)
            throw new CodeServiceException("InvalidArgument", "port must be a TCP port number.", 400);
        var port = (int)whole;
        if (args.Any(pair => pair.Key is not ("streamId" or "port")))
            throw new CodeServiceException("InvalidArgument", "open takes only streamId and port.", 400);
        if (Volatile.Read(ref disposed) != 0)
            throw new CodeServiceException("NodeUnavailable", "The connection is closing.", 503);
        if (streams.Count >= PortTunnelProtocol.MaxStreams)
            throw new CodeServiceException("TooManyStreams", $"This Node has {PortTunnelProtocol.MaxStreams} open streams on this connection, the most it allows.", 429);
        var tunnel = new Tunnel(this, id!);
        if (!streams.TryAdd(id!, tunnel))
            throw new CodeServiceException("InvalidArgument", "streamId is already in use.", 400);
        Socket socket;
        try
        {
            if (OwnPort(port))
                throw new CodeServiceException("PortUnavailable", $"Port {port} belongs to the Foxwarm Node itself.", 403);
            socket = await LoopbackListeners.ConnectAsync(port, ConnectTimeout, tunnel.Stopping);
        }
        catch (SocketException)
        {
            streams.TryRemove(id!, out _);
            throw new CodeServiceException("ConnectionRefused", $"Nothing accepts connections on port {port} of this Node's loopback.", 502);
        }
        catch (OperationCanceledException)
        {
            streams.TryRemove(id!, out _);
            throw new CodeServiceException("StreamClosed", "The stream was closed while connecting.", 409);
        }
        catch
        {
            streams.TryRemove(id!, out _);
            throw;
        }
        if (!tunnel.Start(socket))
            throw new CodeServiceException("StreamClosed", "The stream was closed while connecting.", 409);
        return new JsonObject { ["streamId"] = id, ["window"] = PortTunnelProtocol.Window, ["chunk"] = PortTunnelProtocol.Chunk };
    }

    // A JSON integer, whether parsed from a frame or built in process.
    private static long? Whole(JsonNode? node)
    {
        if (node is not JsonValue value)
            return null;
        if (value.TryGetValue<long>(out var number))
            return number;
        if (value.TryGetValue<int>(out var small))
            return small;
        return value.TryGetValue<double>(out var real) && real == Math.Truncate(real) && Math.Abs(real) < 1e15 ? (long)real : null;
    }

    private Task Event(JsonObject detail) =>
        send(new JsonObject { ["type"] = "node_service_event", ["service"] = PortTunnelProtocol.Service, ["event"] = detail });

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0)
            return;
        var tasks = new List<Task>();
        foreach (var tunnel in streams.Values)
            tasks.Add(tunnel.Close(notify: false));
        streams.Clear();
        try
        {
            await Task.WhenAll(tasks).WaitAsync(TimeSpan.FromSeconds(2));
        }
        catch (Exception) { }
    }

    private sealed class Tunnel(NodePortTunnel owner, string id)
    {
        private readonly CancellationTokenSource stop = new();
        private readonly Channel<byte[]?> input = Channel.CreateUnbounded<byte[]?>(new() { SingleReader = true });
        private readonly object gate = new();
        private Socket? socket;
        private long outgoingCredit = PortTunnelProtocol.Window;
        private long queuedInput;
        private TaskCompletionSource creditChanged = NewSignal();
        private long lastActivity = Environment.TickCount64;
        private bool readEnded;
        private bool writeEnded;
        private Task? closing;

        internal CancellationToken Stopping => stop.Token;

        private static TaskCompletionSource NewSignal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

        internal bool Start(Socket connected)
        {
            lock (gate)
            {
                if (closing is not null)
                {
                    connected.Dispose();
                    return false;
                }
                socket = connected;
            }
            _ = Task.Run(ReadLoop);
            _ = Task.Run(WriteLoop);
            _ = Task.Run(IdleLoop);
            return true;
        }

        internal void Incoming(byte[] bytes)
        {
            Touch();
            if (bytes.Length > PortTunnelProtocol.Chunk || Interlocked.Add(ref queuedInput, bytes.Length) > PortTunnelProtocol.Window)
            {
                Fail("ProtocolError", "The sender exceeded the stream window.");
                return;
            }
            input.Writer.TryWrite(bytes);
        }

        internal void EndInput() => input.Writer.TryWrite(null);

        internal void Credit(long bytes)
        {
            TaskCompletionSource signal;
            lock (gate)
            {
                outgoingCredit += bytes;
                if (outgoingCredit > PortTunnelProtocol.Window)
                {
                    outgoingCredit = PortTunnelProtocol.Window;
                    signal = creditChanged;
                    creditChanged = NewSignal();
                    signal.TrySetResult();
                    _ = Fail("ProtocolError", "The receiver acknowledged more than it was sent.");
                    return;
                }
                signal = creditChanged;
                creditChanged = NewSignal();
            }
            signal.TrySetResult();
        }

        private void Touch() => Volatile.Write(ref lastActivity, Environment.TickCount64);

        // Socket → Main, at most the receiver's remaining credit at a time.
        private async Task ReadLoop()
        {
            var buffer = new byte[PortTunnelProtocol.Chunk];
            try
            {
                while (!stop.IsCancellationRequested)
                {
                    long credit;
                    Task wait;
                    lock (gate)
                    {
                        credit = outgoingCredit;
                        wait = creditChanged.Task;
                    }
                    if (credit <= 0)
                    {
                        await wait.WaitAsync(stop.Token);
                        continue;
                    }
                    var count = await socket!.ReceiveAsync(buffer.AsMemory(0, (int)Math.Min(credit, buffer.Length)), SocketFlags.None, stop.Token);
                    Touch();
                    if (count == 0)
                    {
                        await owner.Event(new JsonObject { ["type"] = "end", ["streamId"] = id });
                        lock (gate)
                            readEnded = true;
                        if (Ended())
                            await Close(notify: true);
                        return;
                    }
                    lock (gate)
                        outgoingCredit -= count;
                    await owner.Event(new JsonObject
                    {
                        ["type"] = "data",
                        ["streamId"] = id,
                        ["data"] = Convert.ToBase64String(buffer, 0, count),
                    });
                }
            }
            catch (OperationCanceledException) { }
            catch (Exception error) when (error is SocketException or ObjectDisposedException or IOException)
            {
                await Fail("ConnectionReset", "The connection to the service ended.");
            }
        }

        // Main → socket in arrival order; each written chunk returns its credit.
        private async Task WriteLoop()
        {
            try
            {
                await foreach (var bytes in input.Reader.ReadAllAsync(stop.Token))
                {
                    if (bytes is null)
                    {
                        socket!.Shutdown(SocketShutdown.Send);
                        lock (gate)
                            writeEnded = true;
                        if (Ended())
                            await Close(notify: true);
                        return;
                    }
                    var sent = 0;
                    while (sent < bytes.Length)
                        sent += await socket!.SendAsync(bytes.AsMemory(sent), SocketFlags.None, stop.Token);
                    Interlocked.Add(ref queuedInput, -bytes.Length);
                    Touch();
                    await owner.Event(new JsonObject { ["type"] = "ack", ["streamId"] = id, ["bytes"] = bytes.Length });
                }
            }
            catch (OperationCanceledException) { }
            catch (Exception error) when (error is SocketException or ObjectDisposedException or IOException)
            {
                await Fail("ConnectionReset", "The connection to the service ended.");
            }
        }

        private async Task IdleLoop()
        {
            var period = TimeSpan.FromMilliseconds(Math.Clamp(owner.IdleTimeout.TotalMilliseconds / 4, 50, 30_000));
            try
            {
                while (!stop.IsCancellationRequested)
                {
                    await Task.Delay(period, stop.Token);
                    if (Environment.TickCount64 - Volatile.Read(ref lastActivity) > owner.IdleTimeout.TotalMilliseconds)
                    {
                        await Fail("IdleTimeout", "The stream was idle too long.");
                        return;
                    }
                }
            }
            catch (OperationCanceledException) { }
        }

        private bool Ended()
        {
            lock (gate)
                return readEnded && writeEnded;
        }

        internal Task Fail(string code, string message) => Close(notify: true, code, message);

        internal Task Close(bool notify, string? code = null, string? message = null)
        {
            lock (gate)
            {
                if (closing is not null)
                    return closing;
                closing = CloseCore(notify, code, message);
                return closing;
            }
        }

        private async Task CloseCore(bool notify, string? code, string? message)
        {
            await Task.Yield();
            owner.streams.TryRemove(new KeyValuePair<string, Tunnel>(id, this));
            stop.Cancel();
            input.Writer.TryComplete();
            Socket? current;
            lock (gate)
            {
                current = socket;
                creditChanged.TrySetResult();
            }
            current?.Dispose();
            if (!notify)
                return;
            var closed = new JsonObject { ["type"] = "closed", ["streamId"] = id };
            if (code is not null)
                closed["error"] = new JsonObject { ["code"] = code, ["message"] = message };
            try
            {
                await owner.Event(closed);
            }
            catch (Exception) { }
        }
    }
}
