using System.Net;
using System.Net.Sockets;
using System.Text;

namespace Foxwarm.Tests;

internal sealed record CapturedHttpRequest(
    string RequestLine,
    IReadOnlyDictionary<string, string> Headers,
    string Body
);

internal sealed class LoopbackResponsesServer : IAsyncDisposable
{
    private readonly TcpListener listener;
    private readonly Func<NetworkStream, CapturedHttpRequest, Task> respond;
    private readonly Task serverTask;
    private readonly TaskCompletionSource<CapturedHttpRequest> request =
        NewSignal<CapturedHttpRequest>();
    private int requestCount;

    public LoopbackResponsesServer(Func<NetworkStream, CapturedHttpRequest, Task> respond)
    {
        this.respond = respond;
        listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        BaseUri = new Uri($"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}/v1");
        serverTask = RunAsync();
    }

    public Uri BaseUri { get; }
    public Task<CapturedHttpRequest> Request => request.Task;
    public int RequestCount => Volatile.Read(ref requestCount);

    private async Task RunAsync()
    {
        try
        {
            while (true)
            {
                using var client = await listener.AcceptTcpClientAsync().ConfigureAwait(false);
                await using var stream = client.GetStream();
                var captured = await ReadRequestAsync(stream).ConfigureAwait(false);
                if (
                    await AutomaticTitleRequests.AnswerAsync(stream, captured).ConfigureAwait(false)
                )
                    continue;
                Interlocked.Increment(ref requestCount);
                request.TrySetResult(captured);
                await respond(stream, captured).ConfigureAwait(false);
                return;
            }
        }
        catch (Exception error)
        {
            request.TrySetException(error);
            throw;
        }
    }

    public async ValueTask DisposeAsync()
    {
        listener.Stop();
        try
        {
            await serverTask.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
        }
        catch (Exception) when (serverTask.IsFaulted || serverTask.IsCanceled) { }
    }

    public static async Task WriteResponseAsync(
        NetworkStream stream,
        int status,
        string contentType,
        byte[] body,
        params int[] chunks
    )
    {
        var reason = status == 200 ? "OK" : "Error";
        var header =
            $"HTTP/1.1 {status} {reason}\r\nContent-Type: {contentType}\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n";
        await stream.WriteAsync(Encoding.ASCII.GetBytes(header)).ConfigureAwait(false);
        var offset = 0;
        foreach (var requested in chunks)
        {
            if (offset >= body.Length)
                break;
            var count = Math.Min(requested, body.Length - offset);
            await stream.WriteAsync(body.AsMemory(offset, count)).ConfigureAwait(false);
            await stream.FlushAsync().ConfigureAwait(false);
            offset += count;
        }
        if (offset < body.Length)
            await stream.WriteAsync(body.AsMemory(offset)).ConfigureAwait(false);
    }

    internal static async Task<CapturedHttpRequest> ReadRequestAsync(NetworkStream stream)
    {
        using var bytes = new MemoryStream();
        var buffer = new byte[1024];
        var headerEnd = -1;
        while (headerEnd < 0)
        {
            var read = await stream.ReadAsync(buffer).ConfigureAwait(false);
            if (read == 0)
                throw new EndOfStreamException("HTTP request ended before headers.");
            bytes.Write(buffer, 0, read);
            headerEnd = Find(bytes.GetBuffer().AsSpan(0, (int)bytes.Length), "\r\n\r\n"u8);
        }
        var all = bytes.ToArray();
        var headerText = Encoding.ASCII.GetString(all, 0, headerEnd);
        var lines = headerText.Split("\r\n", StringSplitOptions.None);
        var headers = lines
            .Skip(1)
            .Select(line => line.Split(':', 2))
            .Where(parts => parts.Length == 2)
            .ToDictionary(
                parts => parts[0],
                parts => parts[1].Trim(),
                StringComparer.OrdinalIgnoreCase
            );
        var contentLength = headers.TryGetValue("Content-Length", out var rawLength)
            ? int.Parse(rawLength)
            : 0;
        var bodyOffset = headerEnd + 4;
        while (bytes.Length - bodyOffset < contentLength)
        {
            var read = await stream.ReadAsync(buffer).ConfigureAwait(false);
            if (read == 0)
                throw new EndOfStreamException("HTTP request ended before body.");
            bytes.Write(buffer, 0, read);
        }
        all = bytes.ToArray();
        return new CapturedHttpRequest(
            lines[0],
            headers,
            Encoding.UTF8.GetString(all, bodyOffset, contentLength)
        );
    }

    private static int Find(ReadOnlySpan<byte> source, ReadOnlySpan<byte> pattern)
    {
        for (var index = 0; index <= source.Length - pattern.Length; index++)
            if (source.Slice(index, pattern.Length).SequenceEqual(pattern))
                return index;
        return -1;
    }

    private static TaskCompletionSource<T> NewSignal<T>() =>
        new(TaskCreationOptions.RunContinuationsAsynchronously);
}

internal sealed class ScriptedResponsesSequenceServer : IAsyncDisposable
{
    private readonly TcpListener listener;
    private readonly Func<int, NetworkStream, CapturedHttpRequest, Task> respond;
    private readonly TaskCompletionSource<CapturedHttpRequest>[] requests;
    private readonly Task serverTask;
    private int requestCount;

    public ScriptedResponsesSequenceServer(
        int expectedRequests,
        Func<int, NetworkStream, CapturedHttpRequest, Task> respond
    )
    {
        if (expectedRequests <= 0)
            throw new ArgumentOutOfRangeException(nameof(expectedRequests));
        this.respond = respond;
        requests = Enumerable
            .Range(0, expectedRequests)
            .Select(_ => new TaskCompletionSource<CapturedHttpRequest>(
                TaskCreationOptions.RunContinuationsAsynchronously
            ))
            .ToArray();
        listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        BaseUri = new Uri($"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}/v1");
        serverTask = RunAsync();
    }

    public Uri BaseUri { get; }
    public int RequestCount => Volatile.Read(ref requestCount);

    public Task<CapturedHttpRequest> RequestAt(int index) => requests[index].Task;

    private async Task RunAsync()
    {
        for (var index = 0; index < requests.Length; index++)
        {
            try
            {
                using var client = await listener.AcceptTcpClientAsync().ConfigureAwait(false);
                await using var stream = client.GetStream();
                var captured = await LoopbackResponsesServer
                    .ReadRequestAsync(stream)
                    .ConfigureAwait(false);
                if (
                    await AutomaticTitleRequests.AnswerAsync(stream, captured).ConfigureAwait(false)
                )
                {
                    index--;
                    continue;
                }
                Interlocked.Increment(ref requestCount);
                requests[index].TrySetResult(captured);
                await respond(index, stream, captured).ConfigureAwait(false);
            }
            catch (Exception error)
            {
                requests[index].TrySetException(error);
                throw;
            }
        }
    }

    public async ValueTask DisposeAsync()
    {
        listener.Stop();
        try
        {
            await serverTask.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
        }
        catch (Exception) when (serverTask.IsFaulted || serverTask.IsCanceled) { }
    }
}

/// <summary>
/// Accepts any number of requests at once, each on its own task, so tests don't depend on the
/// order in which independent requests (a turn and a background request) arrive.
/// </summary>
internal sealed class ConcurrentResponsesServer : IAsyncDisposable
{
    private readonly TcpListener listener;
    private readonly Func<CapturedHttpRequest, NetworkStream, Task> respond;
    private readonly System.Collections.Concurrent.ConcurrentQueue<CapturedHttpRequest> requests =
        new();
    private readonly System.Collections.Concurrent.ConcurrentBag<Task> handlers = [];
    private readonly Task serverTask;

    public ConcurrentResponsesServer(Func<CapturedHttpRequest, NetworkStream, Task> respond)
    {
        this.respond = respond;
        listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        BaseUri = new Uri($"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}/v1");
        serverTask = RunAsync();
    }

    public Uri BaseUri { get; }
    public IReadOnlyCollection<CapturedHttpRequest> Requests => requests;
    public int RequestCount => requests.Count;

    private async Task RunAsync()
    {
        while (true)
        {
            TcpClient client;
            try
            {
                client = await listener.AcceptTcpClientAsync().ConfigureAwait(false);
            }
            catch (Exception) when (!listener.Server.IsBound)
            {
                return;
            }
            catch (ObjectDisposedException)
            {
                return;
            }
            catch (SocketException)
            {
                return;
            }
            handlers.Add(HandleAsync(client));
        }
    }

    private async Task HandleAsync(TcpClient client)
    {
        using var _ = client;
        await using var stream = client.GetStream();
        var captured = await LoopbackResponsesServer.ReadRequestAsync(stream).ConfigureAwait(false);
        requests.Enqueue(captured);
        await respond(captured, stream).ConfigureAwait(false);
    }

    public async ValueTask DisposeAsync()
    {
        listener.Stop();
        try
        {
            await Task.WhenAll([serverTask, .. handlers])
                .WaitAsync(TimeSpan.FromSeconds(5))
                .ConfigureAwait(false);
        }
        catch (Exception) { }
    }
}

/// <summary>
/// Automatic Session titles (on in hosted tenants and new installations) start a background model
/// request as soon as a first message is committed, racing the turn's own request. The scripted
/// servers answer those aside, without a script step, so scripts describe only the turns.
/// Tests about titles use <see cref="ConcurrentResponsesServer"/>.
/// </summary>
internal static class AutomaticTitleRequests
{
    // From SessionAutoTitle.Instructions; plain words survive the request's JSON escaping.
    internal const string Marker = "short titles for conversations";

    internal static async Task<bool> AnswerAsync(NetworkStream stream, CapturedHttpRequest request)
    {
        if (!request.Body.Contains(Marker, StringComparison.Ordinal))
            return false;
        const string body =
            "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\","
            + "\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"Scripted title\"}]}]}}\n\n";
        await LoopbackResponsesServer
            .WriteResponseAsync(stream, 200, "text/event-stream", Encoding.UTF8.GetBytes(body))
            .ConfigureAwait(false);
        return true;
    }
}
