using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace Foxwarm.Tests;

public sealed class ResponsesWsTests
{

    internal static JsonObject Message(string role, string text) =>
        new() { ["role"] = role, ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };

    internal static ResponsesClientOptions Options(Uri uri) =>
        new(uri, "m", "ws/m", "synthetic", "prompt", 713, StreamInactivityTimeoutMs: 60000);

    internal static JsonObject Response(int number) =>
        new()
        {
            ["id"] = "response-" + number,
            ["status"] = "completed",
            ["output"] = new JsonArray(
                new JsonObject
                {
                    ["type"] = "message",
                    ["role"] = "assistant",
                    ["content"] = new JsonArray(
                        new JsonObject { ["type"] = "output_text", ["text"] = "answer" }
                    ),
                }
            ),
        };
}

internal sealed class WsPeer : IAsyncDisposable
{
    private readonly WebApplication app;
    private readonly CancellationTokenSource stop = new();
    private readonly object gate = new();
    private readonly Func<JsonObject, int, JsonObject> response;
    private int connections;
    internal Func<JsonObject, int, Func<JsonObject, Task>, Task>? Exchange;
    internal Func<JsonObject, Task>? BeforeResponse;
    internal bool ReplyToClose = true;
    internal WebSocketCloseStatus CloseReplyStatus = WebSocketCloseStatus.NormalClosure;
    internal WebSocketCloseStatus? CloseAfterRequest;
    internal Uri Uri { get; private set; } = null!;
    internal int Connections => Volatile.Read(ref connections);
    internal List<JsonObject> Requests { get; } = [];
    internal List<int?> CloseCodes { get; } = [];
    internal List<Dictionary<string, string>> Headers { get; } = [];

    private WsPeer(WebApplication app, Func<JsonObject, int, JsonObject>? response)
    {
        this.app = app;
        this.response = response ?? ((_, number) => ResponsesWsTests.Response(number));
    }

    internal static async Task<WsPeer> StartAsync(
        Func<JsonObject, int, JsonObject>? response = null
    )
    {
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        var app = builder.Build();
        var peer = new WsPeer(app, response);
        app.UseWebSockets();
        app.Map("/responses", peer.HandleAsync);
        await app.StartAsync();
        peer.Uri = new Uri(app.Urls.Single());
        return peer;
    }

    private async Task HandleAsync(HttpContext context)
    {
        if (!context.WebSockets.IsWebSocketRequest)
        {
            context.Response.StatusCode = 400;
            return;
        }
        Interlocked.Increment(ref connections);
        lock (gate)
            Headers.Add(
                context.Request.Headers.ToDictionary(
                    pair => pair.Key,
                    pair => pair.Value.ToString(),
                    StringComparer.OrdinalIgnoreCase
                )
            );
        using var socket = await context.WebSockets.AcceptWebSocketAsync(
            new WebSocketAcceptContext { DangerousEnableCompression = true }
        );
        try
        {
            var buffer = new byte[16384];
            using var bytes = new MemoryStream();
            while (!stop.IsCancellationRequested)
            {
                var read = await socket.ReceiveAsync(buffer.AsMemory(), stop.Token);
                if (read.MessageType == WebSocketMessageType.Close)
                {
                    lock (gate)
                        CloseCodes.Add((int?)socket.CloseStatus);
                    if (ReplyToClose)
                        await socket.CloseOutputAsync(CloseReplyStatus, "OK", stop.Token);
                    else
                        await Task.Delay(Timeout.InfiniteTimeSpan, stop.Token);
                    break;
                }
                bytes.Write(buffer, 0, read.Count);
                if (!read.EndOfMessage)
                    continue;
                var wire = (JsonObject)
                    JsonNode.Parse(
                        Encoding.UTF8.GetString(bytes.GetBuffer(), 0, (int)bytes.Length)
                    )!;
                bytes.SetLength(0);
                int number;
                lock (gate)
                {
                    Requests.Add(wire);
                    number = Requests.Count;
                }
                if (Exchange is not null)
                {
                    await Exchange(
                        wire,
                        number,
                        value =>
                            socket
                                .SendAsync(
                                    Encoding.UTF8.GetBytes(value.ToJsonString()).AsMemory(),
                                    WebSocketMessageType.Text,
                                    WebSocketMessageFlags.EndOfMessage,
                                    stop.Token
                                )
                                .AsTask()
                    );
                    continue;
                }
                if (BeforeResponse is not null)
                    await BeforeResponse(wire);
                if (CloseAfterRequest is { } closeStatus)
                {
                    await socket.CloseOutputAsync(closeStatus, "fixture-close", stop.Token);
                    continue;
                }
                var completed = new JsonObject
                {
                    ["type"] = "response.completed",
                    ["response"] = response(wire, number),
                };
                await socket.SendAsync(
                    Encoding.UTF8.GetBytes(completed.ToJsonString()).AsMemory(),
                    WebSocketMessageType.Text,
                    WebSocketMessageFlags.EndOfMessage,
                    stop.Token
                );
            }
        }
        catch (Exception) when (stop.IsCancellationRequested || socket.State != WebSocketState.Open)
        { }
    }

    public async ValueTask DisposeAsync()
    {
        stop.Cancel();
        await app.StopAsync();
        await app.DisposeAsync();
        stop.Dispose();
    }
}

internal sealed class ManualWsClock : TimeProvider
{
    private DateTimeOffset now = DateTimeOffset.UnixEpoch;
    private readonly List<ManualTimer> timers = [];
    internal ManualTimer? LastTimer => timers.LastOrDefault();

    public override DateTimeOffset GetUtcNow() => now;

    public override ITimer CreateTimer(
        TimerCallback callback,
        object? state,
        TimeSpan due,
        TimeSpan period
    )
    {
        var timer = new ManualTimer(this, callback, state);
        timers.Add(timer);
        timer.Change(due, period);
        return timer;
    }

    internal void Advance(TimeSpan interval)
    {
        now += interval;
        foreach (var timer in timers.ToArray())
            if (!timer.Disposed && timer.Due is DateTimeOffset due && due <= now)
            {
                timer.Due = null;
                timer.Fire();
            }
    }

    internal sealed class ManualTimer(ManualWsClock clock, TimerCallback callback, object? state)
        : ITimer
    {
        internal DateTimeOffset? Due;
        internal bool Disposed;

        internal void Fire() => callback(state);

        public bool Change(TimeSpan due, TimeSpan period)
        {
            Due = due == Timeout.InfiniteTimeSpan ? null : clock.now + due;
            return !Disposed;
        }

        public void Dispose() => Disposed = true;

        public ValueTask DisposeAsync()
        {
            Dispose();
            return default;
        }
    }
}
