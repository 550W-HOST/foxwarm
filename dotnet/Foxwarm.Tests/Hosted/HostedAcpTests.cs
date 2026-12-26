using System.Net;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Lease;
using static Foxwarm.AcpWire;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Collection("Process console")]
public sealed class HostedAcpTests
{
    private static HttpClient Admin(int port, string slug, string token)
    {
        var client = new HttpClient(new SocketsHttpHandler { UseProxy = false })
        {
            BaseAddress = new Uri($"http://127.0.0.1:{port}/"),
        };
        client.DefaultRequestHeaders.Host = slug + ".test";
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        return client;
    }

    private static async Task<ClientWebSocket> Connect(int port, string slug, string token, CancellationToken ct)
    {
        var socket = new ClientWebSocket();
        socket.Options.SetRequestHeader("Host", slug + ".test");
        socket.Options.SetRequestHeader("Authorization", "Bearer " + token);
        socket.Options.AddSubProtocol(Protocol);
        try
        {
            await socket.ConnectAsync(new Uri($"ws://127.0.0.1:{port}{Route}"), ct);
            return socket;
        }
        catch { socket.Dispose(); throw; }
    }

    private static async Task<JsonObject> Rpc(ClientWebSocket socket, string method, CancellationToken ct,
        string? session = null)
    {
        var request = Guid.NewGuid().ToString("N");
        var args = new JsonObject { ["cwd"] = "/project", ["sessionId"] = session };
        await WriteAsync(socket, new JsonObject
        {
            ["kind"] = "editor", ["agent"] = "main", ["project"] = request,
            ["rpc"] = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = request, ["method"] = method, ["params"] = args },
        }, ct);
        while (await ReadAsync(socket, ct) is { } frame)
        {
            if (Text(frame["kind"]) == "prepare")
                await WriteAsync(socket, new JsonObject
                {
                    ["kind"] = "receipt", ["project"] = request, ["callId"] = frame["callId"]!.DeepClone(),
                    ["result"] = new JsonObject { ["tools"] = new JsonObject(), ["failed"] = new JsonArray() },
                }, ct);
            else if (frame["rpc"] is JsonObject rpc && Text(rpc["id"]) == request)
                return rpc;
        }
        throw new EndOfStreamException();
    }

    private static async Task Disconnected(ClientWebSocket socket, CancellationToken ct)
    {
        try
        {
            while (await ReadAsync(socket, ct) is not null) { }
        }
        catch (WebSocketException) { }
    }

    private static string Grant(string token, string grant = "laptop") => $$"""
        sessionAutoTitle: false
        access:
          identities:
            editor:
              token: {{token}}
              surfaces:
                acp: {grantId: {{grant}}, agents: [main]}
        """;

    [Fact]
    public async Task Tenant_front_scopes_same_named_grants_and_reopens_projects_after_an_owner_move()
    {
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        await cluster.AddTenantAsync("alpha");
        await cluster.AddTenantAsync("beta");
        var source = await cluster.StartAsync("source");
        foreach (var slug in new[] { "alpha", "beta" })
        {
            using var warmup = await source.GetAsync(slug);
            Assert.Equal(HttpStatusCode.Unauthorized, warmup.StatusCode);
        }
        var edge = await cluster.StartAsync("edge");
        using var alpha = Admin(edge.FrontPort, "alpha", await cluster.SignInTokenAsync("alpha"));
        using var beta = Admin(edge.FrontPort, "beta", await cluster.SignInTokenAsync("beta"));
        const string a = "editor-alpha-credential", b = "editor-beta-credential";
        static async Task Save(HttpClient client, string yaml)
        {
            using var response = await client.PostAsJsonAsync("api/setup/config", new { yaml });
            Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
        }
        await Save(alpha, Grant(a));
        await Save(beta, Grant(b));
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var ct = timeout.Token;
        await Assert.ThrowsAsync<WebSocketException>(() => Connect(edge.FrontPort, "alpha", b, ct));
        using var one = await Connect(edge.FrontPort, "alpha", a, ct);
        using var two = await Connect(edge.FrontPort, "beta", b, ct);
        var first = (string)(await Rpc(one, "session/new", ct))["result"]!["sessionId"]!;
        var second = (string)(await Rpc(two, "session/new", ct))["result"]!["sessionId"]!;
        Assert.NotEqual(first, second);
        static async Task Only(ClientWebSocket editor, string own, string foreign, CancellationToken ct)
        {
            var list = await Rpc(editor, "session/list", ct);
            Assert.Equal(own, (string?)Assert.Single(list["result"]!["sessions"]!.AsArray())!["sessionId"]);
            var denied = await Rpc(editor, "session/load", ct, foreign);
            Assert.Equal(-32002, (int)denied["error"]!["code"]!);
        }
        await Only(one, first, second, ct);
        await Only(two, second, first, ct);
        await Save(alpha, "sessionAutoTitle: false");
        await Disconnected(one, ct);
        await Assert.ThrowsAsync<WebSocketException>(() => Connect(edge.FrontPort, "alpha", a, ct));
        await Only(two, second, first, ct);
        const string replacement = "replacement-editor-credential";
        await Save(alpha, Grant(replacement, "fresh"));
        using (var fresh = await Connect(edge.FrontPort, "alpha", replacement, ct))
        {
            Assert.Empty((await Rpc(fresh, "session/list", ct))["result"]!["sessions"]!.AsArray());
            Assert.Equal(-32002, (int)(await Rpc(fresh, "session/load", ct, first))["error"]!["code"]!);
        }
        Assert.Equal("source", ReplicaRegistry.LogicalName((await cluster.OwnerAsync("beta"))!));
        source.Terminate();
        await Disconnected(two, ct);
        Assert.Equal(HostedExit.Stopped, await source.ExitAsync(TimeSpan.FromSeconds(15)));
        using var successor = await Connect(edge.FrontPort, "beta", b, ct);
        Assert.NotNull((await Rpc(successor, "session/load", ct, second))["result"]);
        Assert.Equal("edge", ReplicaRegistry.LogicalName((await cluster.OwnerAsync("beta"))!));
        await Only(successor, second, first, ct);
    }
}
