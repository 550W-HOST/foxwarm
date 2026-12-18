using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Foxwarm.Code;
using Foxwarm.Limits;
using Foxwarm.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Previews;

/// <summary>
/// Main's end of the <c>port-tunnel</c> service: opens a stream to a loopback port inside a
/// Node and presents it as a duplex <see cref="Stream"/>, so HTTP machinery can run over it.
/// Streams belong to one Node transport generation: events from any other generation are
/// ignored, and the end of the generation ends its streams. The HTTP reverse proxy is the only
/// consumer; nothing exposes a stream as raw TCP.
/// </summary>
internal sealed class PortTunnels : IDisposable
{
    private readonly NodeProviderRegistry registry;
    private readonly Func<int, bool> mainListens;
    private readonly ConcurrentDictionary<string, IPreviewStream> streams = new(StringComparer.Ordinal);
    private readonly int maxStreams;
    private readonly Timer sweeper;
    private int open;

    /// <param name="mainListens">Whether this Main process listens on a loopback port; master never connects to one.</param>
    internal PortTunnels(NodeProviderRegistry registry, int maxStreams, TimeSpan idle, Func<int, bool> mainListens)
    {
        this.registry = registry;
        this.maxStreams = maxStreams;
        this.mainListens = mainListens;
        Idle = idle;
        registry.ServiceReceived += Received;
        registry.ServicesDisconnected += Disconnected;
        var period = TimeSpan.FromMilliseconds(Math.Clamp(idle.TotalMilliseconds / 4, 50, 5000));
        sweeper = new Timer(_ => Sweep(), null, period, period);
    }

    internal TimeSpan Idle { get; }

    internal int Count => Volatile.Read(ref open);

    /// <summary>Opens a stream to <paramref name="port"/> on the Node's loopback.</summary>
    internal async Task<Stream> OpenAsync(string node, int port, CancellationToken token)
    {
        if (Interlocked.Increment(ref open) > maxStreams)
        {
            Interlocked.Decrement(ref open);
            throw new TenantLimitException(
                "previewStreams",
                $"This installation already has {maxStreams} preview connections open, the most it can have."
            );
        }
        IPreviewStream? stream = null;
        try
        {
            var id = "t" + Guid.NewGuid().ToString("N");
            if (node == "master")
            {
                // Main's own listeners are never a preview target, checked again at each connect.
                if (mainListens(port))
                    throw PreviewService.OwnPort(port);
                System.Net.Sockets.Socket socket;
                try
                {
                    socket = await LoopbackListeners.ConnectAsync(port, TimeSpan.FromSeconds(10), token);
                }
                catch (System.Net.Sockets.SocketException)
                {
                    throw new CodeServiceException("ConnectionRefused", $"Nothing accepts connections on port {port} of this Node's loopback.", 502);
                }
                var local = new LocalStream(this, id, socket);
                stream = local;
                streams[id] = local;
                return local;
            }
            var target = await registry.ServiceAsync(node, PortTunnelProtocol.Service, PortTunnelProtocol.Version, token);
            var tunnel = new TunnelStream(this, target, id);
            stream = tunnel;
            streams[id] = tunnel;
            await registry.RequestServiceAsync(
                target,
                "open",
                new JsonObject { ["streamId"] = id, ["port"] = port },
                token
            );
            return tunnel;
        }
        catch
        {
            if (stream is not null)
                stream.Abort(null, notify: true);
            else
                Interlocked.Decrement(ref open);
            throw;
        }
    }

    // A cancelled write would end a Provider channel generation (a partial frame corrupts its
    // framing), and every terminal and stream on it. Stream frames are small and bounded by the
    // window, so they are sent without the caller's cancellation; aborting the stream ends it.
    internal Task CommandAsync(NodeServiceTarget target, string operation, JsonObject args) =>
        registry.CommandServiceAsync(target, operation, args, CancellationToken.None);

    internal void Release(IPreviewStream stream)
    {
        if (streams.TryRemove(new KeyValuePair<string, IPreviewStream>(stream.Id, stream)))
            Interlocked.Decrement(ref open);
    }

    private void Received(NodeServiceEvent received)
    {
        if (received.Target.Service != PortTunnelProtocol.Service
            || SessionWait.Text(received.Event["streamId"]) is not { } id
            || !streams.TryGetValue(id, out var found)
            || found is not TunnelStream stream
            || stream.Target.ConnectionId != received.Target.ConnectionId
            || stream.Target.NodeId != received.Target.NodeId)
            return;
        stream.Receive(received.Event);
    }

    private void Disconnected(Guid generation, string reason)
    {
        foreach (var stream in streams.Values)
            if (stream is TunnelStream tunnel && tunnel.Target.ConnectionId == generation)
                tunnel.Abort(new IOException("The Node connection ended: " + reason));
    }

    private void Sweep()
    {
        var now = Environment.TickCount64;
        foreach (var stream in streams.Values)
            if (now - stream.LastActivity > Idle.TotalMilliseconds)
                stream.Abort(new IOException("The preview connection was idle too long."), notify: true);
    }

    public void Dispose()
    {
        registry.ServiceReceived -= Received;
        registry.ServicesDisconnected -= Disconnected;
        sweeper.Dispose();
        foreach (var stream in streams.Values)
            stream.Abort(new IOException("Previews are stopping."), notify: true);
    }
}

internal interface IPreviewStream
{
    string Id { get; }
    long LastActivity { get; }
    void Abort(Exception? error, bool notify = false);
}

/// <summary>A master preview connection: a loopback socket of this process, counted and idle-bounded like a tunnel.</summary>
internal sealed class LocalStream(PortTunnels owner, string id, System.Net.Sockets.Socket socket)
    : System.Net.Sockets.NetworkStream(socket, ownsSocket: true), IPreviewStream
{
    private long lastActivity = Environment.TickCount64;
    private int aborted;

    public string Id => id;
    public long LastActivity => Volatile.Read(ref lastActivity);

    public void Abort(Exception? error, bool notify = false)
    {
        if (Interlocked.Exchange(ref aborted, 1) == 0)
            Socket.Dispose();
        owner.Release(this);
    }

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
    {
        var count = await base.ReadAsync(buffer, token);
        Volatile.Write(ref lastActivity, Environment.TickCount64);
        return count;
    }

    public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken token = default)
    {
        Volatile.Write(ref lastActivity, Environment.TickCount64);
        return base.WriteAsync(buffer, token);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
            Abort(null);
        base.Dispose(disposing);
    }
}

/// <summary>
/// One tunnel stream. Reads drain bounded received chunks and return their credit to the Node;
/// writes wait for the Node's credit, so neither side buffers more than one window.
/// </summary>
internal sealed class TunnelStream : Stream, IPreviewStream
{
    private readonly PortTunnels owner;
    private readonly object gate = new();
    private readonly Queue<byte[]> received = new();
    private readonly SemaphoreSlim writeGate = new(1, 1);
    private readonly CancellationTokenSource stopping = new();
    private ReadOnlyMemory<byte> current;
    private int currentLength;
    private long buffered;
    private long sendCredit = PortTunnelProtocol.Window;
    private TaskCompletionSource signal = NewSignal();
    private bool remoteEnded;
    private Exception? failure;
    private int closed;
    private long lastActivity = Environment.TickCount64;

    internal TunnelStream(PortTunnels owner, NodeServiceTarget target, string id)
    {
        this.owner = owner;
        Target = target;
        Id = id;
    }

    internal NodeServiceTarget Target { get; }
    public string Id { get; }
    public long LastActivity => Volatile.Read(ref lastActivity);

    private static TaskCompletionSource NewSignal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    private void Touch() => Volatile.Write(ref lastActivity, Environment.TickCount64);

    private void Wake()
    {
        var previous = signal;
        signal = NewSignal();
        previous.TrySetResult();
    }

    // Called on the transport's receive path: it only queues.
    internal void Receive(JsonObject detail)
    {
        Touch();
        lock (gate)
        {
            switch (SessionWait.Text(detail["type"]))
            {
                case "data":
                    byte[] bytes;
                    try
                    {
                        bytes = Convert.FromBase64String(SessionWait.Text(detail["data"]) ?? "");
                    }
                    catch (FormatException)
                    {
                        Fail(new IOException("The Node sent invalid stream data."));
                        return;
                    }
                    if (bytes.Length > PortTunnelProtocol.Chunk || buffered + bytes.Length > PortTunnelProtocol.Window)
                    {
                        Fail(new IOException("The Node exceeded the stream window."));
                        return;
                    }
                    if (bytes.Length == 0)
                        return;
                    buffered += bytes.Length;
                    received.Enqueue(bytes);
                    break;
                case "ack":
                    var credit = SessionWait.Number(detail["bytes"]) ?? 0;
                    if (credit <= 0 || sendCredit + credit > PortTunnelProtocol.Window)
                    {
                        Fail(new IOException("The Node acknowledged more than it was sent."));
                        return;
                    }
                    sendCredit += (long)credit;
                    break;
                case "end":
                    remoteEnded = true;
                    break;
                case "closed":
                    remoteEnded = true;
                    if (detail["error"] is JsonObject error)
                        failure ??= new IOException(
                            SessionWait.Text(error["message"]) ?? "The preview connection ended."
                        );
                    Interlocked.Exchange(ref closed, 1);
                    break;
                default:
                    return;
            }
            Wake();
        }
        if (Volatile.Read(ref closed) != 0)
            owner.Release(this);
    }

    private void Fail(Exception error)
    {
        failure ??= error;
        remoteEnded = true;
        Wake();
        _ = Task.Run(() => Abort(error, notify: true));
    }

    public void Abort(Exception? error, bool notify = false)
    {
        lock (gate)
        {
            failure ??= error ?? new IOException("The preview connection was closed.");
            remoteEnded = true;
            Wake();
        }
        stopping.Cancel();
        if (Interlocked.Exchange(ref closed, 1) == 0 && notify)
            _ = SendQuietly("close", new JsonObject { ["streamId"] = Id });
        owner.Release(this);
    }

    private async Task SendQuietly(string operation, JsonObject args)
    {
        try
        {
            await owner.CommandAsync(Target, operation, args).WaitAsync(TimeSpan.FromSeconds(10));
        }
        catch (Exception) { }
    }

    public override bool CanRead => true;
    public override bool CanWrite => true;
    public override bool CanSeek => false;
    public override long Length => throw new NotSupportedException();
    public override long Position
    {
        get => throw new NotSupportedException();
        set => throw new NotSupportedException();
    }

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
    {
        if (buffer.Length == 0)
            return 0;
        while (true)
        {
            Task wait;
            int consumed = 0;
            int count;
            lock (gate)
            {
                if (current.Length == 0 && received.TryDequeue(out var next))
                {
                    current = next;
                    currentLength = next.Length;
                }
                if (current.Length > 0)
                {
                    count = Math.Min(buffer.Length, current.Length);
                    current[..count].CopyTo(buffer);
                    current = current[count..];
                    if (current.Length == 0)
                    {
                        consumed = currentLength;
                        buffered -= currentLength;
                    }
                }
                else if (remoteEnded)
                {
                    if (failure is { } error && Volatile.Read(ref closed) != 0 && error is not EndOfStreamException)
                        throw new IOException(error.Message, error);
                    return 0;
                }
                else
                    count = -1;
                wait = signal.Task;
            }
            if (count >= 0)
            {
                Touch();
                // The whole chunk's credit returns once the chunk has been drained.
                if (consumed > 0)
                    await owner.CommandAsync(Target, "ack", new JsonObject { ["streamId"] = Id, ["bytes"] = consumed });
                return count;
            }
            await wait.WaitAsync(token);
        }
    }

    public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken token = default)
    {
        await writeGate.WaitAsync(token);
        try
        {
            while (buffer.Length > 0)
            {
                int size;
                Task wait;
                lock (gate)
                {
                    if (failure is { } error)
                        throw new IOException(error.Message, error);
                    size = (int)Math.Min(Math.Min(sendCredit, PortTunnelProtocol.Chunk), buffer.Length);
                    if (size > 0)
                        sendCredit -= size;
                    wait = signal.Task;
                }
                if (size == 0)
                {
                    using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, stopping.Token);
                    try
                    {
                        await wait.WaitAsync(linked.Token);
                    }
                    catch (OperationCanceledException) when (!token.IsCancellationRequested)
                    {
                        throw new IOException("The preview connection was closed.");
                    }
                    continue;
                }
                Touch();
                await owner.CommandAsync(
                    Target,
                    "data",
                    new JsonObject
                    {
                        ["streamId"] = Id,
                        ["data"] = Convert.ToBase64String(buffer.Span[..size]),
                    }
                );
                buffer = buffer[size..];
            }
        }
        finally
        {
            writeGate.Release();
        }
    }

    /// <summary>Half-closes the Node's connection for writing; reads continue.</summary>
    internal async Task EndWriteAsync(CancellationToken token)
    {
        await writeGate.WaitAsync(token);
        try
        {
            await owner.CommandAsync(Target, "end", new JsonObject { ["streamId"] = Id });
        }
        finally
        {
            writeGate.Release();
        }
    }

    public override Task FlushAsync(CancellationToken token) => Task.CompletedTask;

    public override void Flush() { }

    public override int Read(byte[] buffer, int offset, int count) =>
        ReadAsync(buffer.AsMemory(offset, count)).AsTask().GetAwaiter().GetResult();

    public override void Write(byte[] buffer, int offset, int count) =>
        WriteAsync(buffer.AsMemory(offset, count)).AsTask().GetAwaiter().GetResult();

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken token) =>
        ReadAsync(buffer.AsMemory(offset, count), token).AsTask();

    public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken token) =>
        WriteAsync(buffer.AsMemory(offset, count), token).AsTask();

    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();

    public override void SetLength(long value) => throw new NotSupportedException();

    protected override void Dispose(bool disposing)
    {
        if (disposing)
            Abort(new ObjectDisposedException(nameof(TunnelStream)), notify: true);
        base.Dispose(disposing);
    }

    public override ValueTask DisposeAsync()
    {
        Dispose(true);
        GC.SuppressFinalize(this);
        return ValueTask.CompletedTask;
    }
}
