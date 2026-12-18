using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.CliNode;
using Foxwarm.Code;
using Foxwarm.Nodes;

namespace Foxwarm.Tests;

// The CLI Node's `port-tunnel` service, driven frame by frame as Main drives it.
public sealed class NodePortTunnelTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void Shared_core_offers_tunnels_only_with_headless_exec(bool intercepted)
    {
        var caps = NodeClient.Capabilities(intercepted);
        var hasExec = caps["tools"]!.AsArray().Any(tool => (string?)tool?["name"] == "exec");
        Assert.Equal(hasExec && !intercepted, caps["services"]?[PortTunnelProtocol.Service] is not null);
    }

    private sealed class Peer : IAsyncDisposable
    {
        internal readonly Channel<JsonObject> Events = Channel.CreateUnbounded<JsonObject>();
        internal readonly NodePortTunnel Tunnel;

        internal Peer(TimeSpan? idle = null, bool ownPorts = false)
        {
            Tunnel = new NodePortTunnel(frame =>
            {
                Assert.Equal("node_service_event", (string?)frame["type"]);
                Assert.Equal("port-tunnel", (string?)frame["service"]);
                Events.Writer.TryWrite((JsonObject)frame["event"]!);
                return Task.CompletedTask;
            })
            {
                IdleTimeout = idle ?? TimeSpan.FromMinutes(5),
                // The test's own listeners stand for other processes of the Node.
                OwnPort = ownPorts ? port => LoopbackListeners.OwnPorts().Contains(port) : _ => false,
            };
        }

        internal async Task<JsonObject> Next(string? type = null, int seconds = 20)
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(seconds));
            while (true)
            {
                var next = await Events.Reader.ReadAsync(deadline.Token);
                if (type is null || (string?)next["type"] == type)
                    return next;
                Assert.True((string?)next["type"] is "ack" or "data" or "end", "Unexpected event: " + next.ToJsonString());
            }
        }

        internal bool TryNext(out JsonObject? next) => Events.Reader.TryRead(out next);

        internal Task<JsonObject> Open(string id, int port) =>
            Tunnel.Request("open", new JsonObject { ["streamId"] = id, ["port"] = port });

        internal void Send(string id, byte[] bytes) =>
            Tunnel.Command("data", new JsonObject { ["streamId"] = id, ["data"] = Convert.ToBase64String(bytes) });

        public ValueTask DisposeAsync() => Tunnel.DisposeAsync();
    }

    private static (TcpListener Listener, int Port) Listen(IPAddress? address = null)
    {
        var listener = new TcpListener(address ?? IPAddress.Loopback, 0);
        listener.Start();
        return (listener, ((IPEndPoint)listener.LocalEndpoint).Port);
    }

    private static async Task<byte[]> ReadExactly(Socket socket, int count)
    {
        var buffer = new byte[count];
        var read = 0;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        while (read < count)
        {
            var n = await socket.ReceiveAsync(buffer.AsMemory(read), deadline.Token);
            if (n == 0)
                throw new EndOfStreamException();
            read += n;
        }
        return buffer;
    }

    [Fact]
    public async Task Open_carries_data_both_ways_then_half_closes_and_closes()
    {
        var (listener, port) = Listen();
        using var _ = listener;
        await using var peer = new Peer();
        var accept = listener.AcceptSocketAsync();
        var opened = await peer.Open("s1", port);
        Assert.Equal("s1", (string?)opened["streamId"]);
        Assert.Equal(PortTunnelProtocol.Window, (int)opened["window"]!);
        using var server = await accept;

        // Main → service, acknowledged once written.
        peer.Send("s1", "hello"u8.ToArray());
        Assert.Equal("hello", Encoding.UTF8.GetString(await ReadExactly(server, 5)));
        var ack = await peer.Next("ack");
        Assert.Equal(5, (int)ack["bytes"]!);

        // Service → Main.
        await server.SendAsync("world"u8.ToArray());
        var data = await peer.Next("data");
        Assert.Equal("world", Encoding.UTF8.GetString(Convert.FromBase64String((string)data["data"]!)));

        // Main half-closes: the service reads EOF and can still answer.
        peer.Tunnel.Command("end", new JsonObject { ["streamId"] = "s1" });
        var buffer = new byte[16];
        Assert.Equal(0, await server.ReceiveAsync(buffer));
        await server.SendAsync("after"u8.ToArray());
        Assert.Equal("after", Encoding.UTF8.GetString(Convert.FromBase64String((string)(await peer.Next("data"))["data"]!)));

        // The service closes too: end, then closed without an error.
        server.Shutdown(SocketShutdown.Send);
        Assert.Equal("s1", (string?)(await peer.Next("end"))["streamId"]);
        var closed = await peer.Next("closed");
        Assert.Null(closed["error"]);
        Assert.Equal(0, peer.Tunnel.Count);
    }

    [Fact]
    public async Task Close_from_Main_ends_the_service_connection()
    {
        var (listener, port) = Listen();
        using var _ = listener;
        await using var peer = new Peer();
        var accept = listener.AcceptSocketAsync();
        await peer.Open("s2", port);
        using var server = await accept;
        peer.Tunnel.Command("close", new JsonObject { ["streamId"] = "s2" });
        var buffer = new byte[4];
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        Assert.Equal(0, await server.ReceiveAsync(buffer, SocketFlags.None, deadline.Token));
        for (var attempt = 0; attempt < 100 && peer.Tunnel.Count > 0; attempt++)
            await Task.Delay(20);
        Assert.Equal(0, peer.Tunnel.Count);
    }

    [Fact]
    public async Task A_slow_reader_holds_the_Node_to_one_window_until_it_acknowledges()
    {
        var (listener, port) = Listen();
        using var _ = listener;
        await using var peer = new Peer();
        var accept = listener.AcceptSocketAsync();
        await peer.Open("s3", port);
        using var server = await accept;
        // The service writes far more than one window; Main acknowledges nothing yet.
        var total = PortTunnelProtocol.Window * 4;
        var payload = new byte[total];
        Random.Shared.NextBytes(payload);
        var writing = Task.Run(async () =>
        {
            var sent = 0;
            while (sent < total)
                sent += await server.SendAsync(payload.AsMemory(sent));
        });
        long received = 0;
        var collected = new MemoryStream();
        while (received < PortTunnelProtocol.Window)
        {
            var data = await peer.Next("data");
            var bytes = Convert.FromBase64String((string)data["data"]!);
            Assert.True(bytes.Length <= PortTunnelProtocol.Chunk);
            collected.Write(bytes);
            received += bytes.Length;
        }
        Assert.Equal(PortTunnelProtocol.Window, received);
        await Task.Delay(300);
        Assert.False(peer.TryNext(out var extra) && (string?)extra!["type"] == "data", "The Node sent beyond its window.");
        // Each acknowledgement releases exactly that much more.
        while (received < total)
        {
            peer.Tunnel.Command("ack", new JsonObject { ["streamId"] = "s3", ["bytes"] = PortTunnelProtocol.Window });
            long round = 0;
            while (round < PortTunnelProtocol.Window)
            {
                var bytes = Convert.FromBase64String((string)(await peer.Next("data"))["data"]!);
                collected.Write(bytes);
                round += bytes.Length;
            }
            received += round;
        }
        await writing;
        Assert.Equal(payload, collected.ToArray());
    }

    [Fact]
    public async Task Main_may_not_exceed_the_window_or_acknowledge_more_than_it_received()
    {
        var (listener, port) = Listen();
        using var _ = listener;
        await using var peer = new Peer();
        var accept = listener.AcceptSocketAsync();
        await peer.Open("s4", port);
        using var server = await accept;
        peer.Tunnel.Command("ack", new JsonObject { ["streamId"] = "s4", ["bytes"] = 1 });
        var closed = await peer.Next("closed");
        Assert.Equal("ProtocolError", (string?)closed["error"]!["code"]);

        var accept2 = listener.AcceptSocketAsync();
        await peer.Open("s5", port);
        using var server2 = await accept2;
        peer.Send("s5", new byte[PortTunnelProtocol.Chunk + 1]);
        Assert.Equal("ProtocolError", (string?)(await peer.Next("closed"))["error"]!["code"]);
    }

    [Fact]
    public async Task Open_reaches_only_loopback_ports_and_refuses_other_arguments()
    {
        await using var peer = new Peer();
        // No host argument exists; an attempt to name one is refused before connecting.
        var hosted = await Assert.ThrowsAsync<CodeServiceException>(() =>
            peer.Tunnel.Request("open", new JsonObject { ["streamId"] = "h", ["port"] = 80, ["host"] = "192.0.2.1" }));
        Assert.Equal("InvalidArgument", hosted.Code);
        foreach (var bad in new JsonNode?[] { 0, 65536, "80", null })
        {
            var error = await Assert.ThrowsAsync<CodeServiceException>(() =>
                peer.Tunnel.Request("open", new JsonObject { ["streamId"] = "p", ["port"] = bad?.DeepClone() }));
            Assert.Equal("InvalidArgument", error.Code);
        }
        var invalidId = await Assert.ThrowsAsync<CodeServiceException>(() => peer.Open("../x", 80));
        Assert.Equal("InvalidArgument", invalidId.Code);

        // Nothing listening on the port: a structured refusal.
        var (unused, port) = Listen();
        unused.Stop();
        var refused = await Assert.ThrowsAsync<CodeServiceException>(() => peer.Open("r", port));
        Assert.Equal("ConnectionRefused", refused.Code);
        Assert.Equal(0, peer.Tunnel.Count);

        // A listener of the Node process itself is never a target.
        if (LoopbackListeners.Supported)
        {
            var (own, ownPort) = Listen();
            using var __ = own;
            await using var real = new Peer(ownPorts: true);
            var self = await Assert.ThrowsAsync<CodeServiceException>(() => real.Open("o", ownPort));
            Assert.Equal("PortUnavailable", self.Code);
        }
    }

    [Fact]
    public async Task Listening_lists_loopback_and_wildcard_listeners_on_Linux_and_is_unsupported_elsewhere()
    {
        await using var peer = new Peer();
        if (!LoopbackListeners.Supported)
        {
            var unsupported = await Assert.ThrowsAsync<CodeServiceException>(() => peer.Tunnel.Request("listening", new JsonObject()));
            Assert.Equal("UnsupportedOperation", unsupported.Code);
            return;
        }
        var (loopback, port) = Listen();
        using var _ = loopback;
        var result = await peer.Tunnel.Request("listening", new JsonObject());
        var entry = Assert.Single(result["ports"]!.AsArray(), item => (int)item!["port"]! == port && (string?)item["family"] == "ipv4")!;
        Assert.Equal("127.0.0.1", (string?)entry["address"]);
        // The owner is this test process, whose descriptors are readable.
        Assert.False(string.IsNullOrEmpty((string?)entry["processName"]));
    }

    [Fact]
    public void Proc_net_tcp_parsing_keeps_listeners_reachable_over_loopback_only()
    {
        const string v4 = """
              sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
               0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1 0 100 0 0 10 0
               1: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 112 1 0 100 0 0 10 0
               2: 0500000A:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 113 1 0 100 0 0 10 0
               3: 0100007F:1435 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 114 1 0 100 0 0 10 0
            """;
        var parsed = LoopbackListeners.Parse(v4, v6: false).ToArray();
        Assert.Equal([(5173, "127.0.0.1", 111L), (80, "0.0.0.0", 112L)], parsed.Select(item => (item.Port, item.Address, item.Inode)));
        const string v6 = """
              sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
               0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 121 1 0
               1: 00000000000000000000000000000000:0BB9 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 122 1 0
               2: 0000000000000000FFFF00000100007F:0BBA 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 123 1 0
               3: 000080FE00000000FF005450B6AD1DFE:0BBB 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 124 1 0
            """;
        var six = LoopbackListeners.Parse(v6, v6: true).ToArray();
        Assert.Equal([3000, 3001, 3002], six.Select(item => item.Port));
        Assert.All(six, item => Assert.Equal("ipv6", item.Family));
        Assert.Equal("::1", six[0].Address);
    }

    [Fact]
    public async Task An_idle_stream_closes_with_a_structured_error()
    {
        var (listener, port) = Listen();
        using var _ = listener;
        await using var peer = new Peer(TimeSpan.FromMilliseconds(400));
        var accept = listener.AcceptSocketAsync();
        await peer.Open("i", port);
        using var server = await accept;
        var closed = await peer.Next("closed");
        Assert.Equal("IdleTimeout", (string?)closed["error"]!["code"]);
    }

    [Fact]
    public async Task Streams_per_connection_are_bounded_and_end_with_the_connection()
    {
        var (listener, port) = Listen();
        using var _ = listener;
        var accepted = new List<Socket>();
        var accepting = Task.Run(async () =>
        {
            while (true)
                try
                {
                    accepted.Add(await listener.AcceptSocketAsync());
                }
                catch (Exception)
                {
                    return;
                }
        });
        var peer = new Peer();
        for (var i = 0; i < PortTunnelProtocol.MaxStreams; i++)
            await peer.Open("m" + i, port);
        var limit = await Assert.ThrowsAsync<CodeServiceException>(() => peer.Open("over", port));
        Assert.Equal("TooManyStreams", limit.Code);
        await peer.DisposeAsync();
        Assert.Equal(0, peer.Tunnel.Count);
        for (var attempt = 0; attempt < 100 && accepted.Count < PortTunnelProtocol.MaxStreams; attempt++)
            await Task.Delay(20);
        var buffer = new byte[1];
        foreach (var socket in accepted)
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            Assert.Equal(0, await socket.ReceiveAsync(buffer, SocketFlags.None, deadline.Token));
            socket.Dispose();
        }
        listener.Stop();
        await accepting;
    }
}
