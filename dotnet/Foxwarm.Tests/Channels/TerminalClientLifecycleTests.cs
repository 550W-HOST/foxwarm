using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using Foxwarm.Terminal;
using TerminalClient = Foxwarm.Terminal.TerminalRegistry.TerminalRecord.TerminalClient;

namespace Foxwarm.Tests;

public sealed class TerminalClientLifecycleTests
{
    [Fact]
    public async Task Host_finish_delivers_final_frame_and_completes_the_close_handshake()
    {
        var (browser, host, resources) = await PairAsync();
        using var _ = resources;
        var target = new Target();
        await using var client = new TerminalClient(host, target, CancellationToken.None, false);
        var connection = client.StartAsync();
        client.Enqueue(
            new System.Text.Json.Nodes.JsonObject
            {
                ["type"] = "error",
                ["message"] = "Node disconnected",
            }
        );
        // Finishing must not cancel the pending receive (which aborts the socket) before the
        // browser has answered the close; an aborted connection can drop the error frame.
        var finishing = client.FinishAsync();
        var buffer = new byte[4096];
        var message = await browser.ReceiveAsync(buffer, CancellationToken.None);
        Assert.Equal(WebSocketMessageType.Text, message.MessageType);
        Assert.Contains(
            "Node disconnected",
            System.Text.Encoding.UTF8.GetString(buffer, 0, message.Count)
        );
        var close = await browser.ReceiveAsync(buffer, CancellationToken.None);
        Assert.Equal(WebSocketMessageType.Close, close.MessageType);
        // A .NET client then waits for the server to drop TCP; a browser does not, so do not block on it.
        var answer = browser.CloseOutputAsync(
            WebSocketCloseStatus.NormalClosure,
            "Browser acknowledged",
            CancellationToken.None
        );
        await finishing.WaitAsync(TimeSpan.FromSeconds(5));
        await answer;
        await connection.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(WebSocketState.Closed, host.State);
    }

    internal static async Task<(WebSocket Browser, WebSocket Host, IDisposable Resources)> PairAsync()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var browserTcp = new TcpClient();
        var connecting = browserTcp.ConnectAsync((IPEndPoint)listener.LocalEndpoint);
        var hostTcp = await listener.AcceptTcpClientAsync();
        await connecting;
        var browser = WebSocket.CreateFromStream(
            browserTcp.GetStream(),
            false,
            null,
            Timeout.InfiniteTimeSpan
        );
        var host = WebSocket.CreateFromStream(
            hostTcp.GetStream(),
            true,
            null,
            Timeout.InfiniteTimeSpan
        );
        return (browser, host, new Resources([browser, host, hostTcp, browserTcp, listener]));
    }

    private sealed class Resources(object[] items) : IDisposable
    {
        public void Dispose()
        {
            foreach (var item in items)
                if (item is TcpListener listener)
                    listener.Stop();
                else
                    ((IDisposable)item).Dispose();
        }
    }

    private sealed class Target : ITerminalStreamTarget
    {
        public int Detaches { get; private set; }

        public Task InputAsync(string text) => Task.CompletedTask;

        public Task ResizeAsync(int cols, int rows) => Task.CompletedTask;

        public Task CloseAsync(string reason) => Task.CompletedTask;

        public void Detach(TerminalClient client) => Detaches++;

        public void ResolveControl(
            TerminalClient client,
            string requestId,
            bool ok,
            string? message,
            string? error
        ) { }
    }
}
