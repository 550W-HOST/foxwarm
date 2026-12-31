using System.Net;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using Xunit;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Collection("Process console")]
public sealed class ForwardedWebUiTests
{
    [Fact]
    public async Task RealtimeSubscriberReconnectsThroughTheSameEdgeAndResynchronizesAfterAnOwnerMove()
    {
        const string slug = "moving";
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        await cluster.AddTenantAsync(slug);
        var source = await cluster.StartAsync("source");
        using (var warm = await source.GetAsync(slug)) Assert.Equal(HttpStatusCode.Unauthorized, warm.StatusCode);
        var token = await cluster.SignInTokenAsync(slug);
        using (var client = Public(source,slug,token))
        using (var created = await client.PostAsJsonAsync("api/sessions",new { sessionId = "chat" }))
            Assert.True(created.IsSuccessStatusCode,await created.Content.ReadAsStringAsync());
        var edge = await cluster.StartAsync("edge");
        var address = new Uri($"ws://127.0.0.1:{edge.FrontPort}/api/webui/stream");
        using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(44));
        async Task Subscribe(ClientWebSocket socket)
        {
            await socket.ConnectAsync(address,bound.Token);
            Assert.Equal("connected",(await Frame(socket,bound.Token))["type"]!.ToString());
            await socket.SendAsync(Encoding.UTF8.GetBytes("{\"type\":\"set-subscriptions\",\"revision\":1,\"sessionIds\":[\"chat\"],\"sessionListIds\":[],\"sessionListActive\":false}"),WebSocketMessageType.Text,true,bound.Token);
            var baseline = false;
            while (true)
            {
                var frame = await Frame(socket,bound.Token);
                if (frame["type"]?.ToString() == "session-state" && frame["sessionId"]?.ToString() == "chat") baseline = true;
                if (frame["type"]?.ToString() == "subscriptions-applied")
                {
                    Assert.Equal(1,frame["revision"]!.GetValue<int>());
                    Assert.True(baseline,"subscription completed without the durable Session’s current state");
                    break;
                }
            }
        }
        using var original = Socket(slug,token);
        await Subscribe(original);
        source.Terminate();
        try
        {
            while ((await original.ReceiveAsync(new ArraySegment<byte>(new byte[8192]),bound.Token)).MessageType != WebSocketMessageType.Close) { }
            await original.CloseOutputAsync(WebSocketCloseStatus.NormalClosure,"",bound.Token);
        }
        catch (WebSocketException) { /* An interrupted realtime transport reconnects as well. */ }
        Assert.Equal(Foxwarm.Hosted.HostedExit.Stopped,await source.ExitAsync(TimeSpan.FromSeconds(12)));
        using var successor = Socket(slug,token);
        await Subscribe(successor);
        Assert.Equal("edge",Foxwarm.Hosted.Lease.ReplicaRegistry.LogicalName((await cluster.OwnerAsync(slug))!));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ScopedRealtimeAndAdministratorTerminalUseTheirRealWebSocketRoutes(bool terminalOnly)
    {
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        await cluster.AddTenantAsync("operator");
        await cluster.Database.ExecuteOwnerAsync("UPDATE tenants SET profile='operator',pinned_role='master-host' WHERE name='operator'");
        var owner = await cluster.StartAsync("owner", new Dictionary<string,string> { ["FOXWARM_ROLE"] = "master-host" });
        using (var warm = await owner.GetAsync("operator")) Assert.Equal(HttpStatusCode.Unauthorized, warm.StatusCode);
        var edge = await cluster.StartAsync("edge");
        var admin = await cluster.SignInTokenAsync("operator");
        using var http = Public(edge, "operator", admin);
        using var session = await http.PostAsJsonAsync("api/sessions", new { sessionId = "chat" });
        Assert.True(session.IsSuccessStatusCode, await session.Content.ReadAsStringAsync());
        const string scoped = "synthetic-scoped-realtime-access";
        var saved = await http.PostAsJsonAsync("api/setup/config", new { yaml = $"access: {{identities: {{viewer: {{token: {scoped}, surfaces: {{webui: {{sessions: [chat]}}}}}}}}}}\n" });
        Assert.True(saved.IsSuccessStatusCode, await saved.Content.ReadAsStringAsync());
        using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        if (!terminalOnly)
        {
            using var viewer = Public(edge, "operator", scoped);
            foreach (var inspector in new[] { "framework-prompt", "skills", "skills/global?name=webui-markers" })
            {
                using var refused = await viewer.GetAsync("api/agents/main/" + inspector);
                Assert.Equal(HttpStatusCode.Forbidden, refused.StatusCode);
            }
            using var realtime = Socket("operator", scoped);
            await realtime.ConnectAsync(new Uri($"ws://127.0.0.1:{edge.FrontPort}/api/webui/stream"), bound.Token);
            Assert.Equal("connected", (await Frame(realtime, bound.Token))["type"]!.ToString());
            await realtime.SendAsync(Encoding.UTF8.GetBytes("{\"type\":\"set-subscriptions\",\"revision\":1,\"sessionIds\":[\"chat\"],\"sessionListIds\":[],\"sessionListActive\":false}"), WebSocketMessageType.Text, true, bound.Token);
            while ((await Frame(realtime, bound.Token))["type"]!.ToString() != "subscriptions-applied") { }
            return;
        }
        using var createTerminal = await http.PostAsJsonAsync("api/terminals", new { nodeId = "master" });
        var terminal = await createTerminal.Content.ReadAsStringAsync();
        Assert.True(createTerminal.IsSuccessStatusCode, terminal);
        var path = JsonNode.Parse(terminal)!["streamPath"]!.ToString();
        var uri = new Uri($"ws://127.0.0.1:{edge.FrontPort}{path}");
        using var denied = Socket("operator", scoped);
        denied.Options.CollectHttpResponseDetails = true;
        await Assert.ThrowsAsync<WebSocketException>(() => denied.ConnectAsync(uri, bound.Token));
        Assert.Equal(HttpStatusCode.Forbidden, denied.HttpStatusCode);
        using var console = Socket("operator", admin);
        await console.ConnectAsync(uri, bound.Token);
        Assert.Equal(WebSocketState.Open, console.State);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RemoteUploadUsesTheOwnersLimitAndTemplatesUseItsTrustedPublicPrefix(bool templateOnly)
    {
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        await cluster.AddTenantAsync("alpha");
        await cluster.Database.ExecuteOwnerAsync("UPDATE tenants SET limits='{\"uploadBytes\":4194304}' WHERE name='alpha'");
        var owner = await cluster.StartAsync("owner", extraConfig: "url: 'https://{slug}.test/bot'\n");
        using (var warm = await owner.GetAsync("alpha")) Assert.Equal(HttpStatusCode.Unauthorized, warm.StatusCode);
        var edge = await cluster.StartAsync("edge");
        using var http = Public(edge, "alpha", await cluster.SignInTokenAsync("alpha"));
        http.DefaultRequestHeaders.Add("X-Forwarded-Proto", "http");
        http.DefaultRequestHeaders.Add("X-Forwarded-Host", "untrusted.test");
        if (templateOnly)
        {
            var script = await http.GetStringAsync("node/run.sh");
            Assert.Contains("https://alpha.test/bot", script);
            Assert.DoesNotContain("untrusted.test", script);
            using var networkAccess = await http.PostAsJsonAsync("api/nodes/onboarding/network-access", new { allow = true });
            Assert.False(networkAccess.IsSuccessStatusCode);
            using var commands = await http.PostAsJsonAsync("api/nodes/onboarding/commands", new { });
            commands.EnsureSuccessStatusCode();
            var command = (await commands.Content.ReadFromJsonAsync<JsonObject>())!;
            Assert.Contains("https://alpha.test/bot", command["commands"]!["windows"]!.ToString());
            Assert.StartsWith("https://foxwarm.net/downloads/", command["appDownloads"]!["windows"]!.ToString());
            using var created = await http.PostAsJsonAsync("api/nodes/onboarding/create", new { nodeId = "app-client" });
            created.EnsureSuccessStatusCode();
            var pairing = (await created.Content.ReadFromJsonAsync<JsonObject>())!["androidPairing"]!;
            Assert.Equal("https://alpha.test/bot", pairing["baseUrl"]!.ToString());
            Assert.Equal("app-client", pairing["nodeId"]!.ToString());
            return;
        }
        foreach (var (size, status) in new[] { (3 * 1024 * 1024, HttpStatusCode.OK), (6 * 1024 * 1024, HttpStatusCode.RequestEntityTooLarge) })
        {
            using var form = new MultipartFormDataContent { { new ByteArrayContent(new byte[size]), "file", "attachment.bin" } };
            using var uploaded = await http.PostAsync("api/upload", form);
            Assert.Equal(status, uploaded.StatusCode);
        }
    }

    [Theory]
    [InlineData("alpha.test:8443", true)]
    [InlineData("127.0.0.1", false)]
    public async Task HostedTemplateWithoutConfiguredUrlUsesOnlyAReachableRequestOrigin(string authority, bool usable)
    {
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        await cluster.AddTenantAsync("alpha");
        await cluster.Database.ExecuteOwnerAsync("INSERT INTO tenant_hostnames(hostname,tenant_id,kind) SELECT '127.0.0.1',tenant_id,'custom' FROM tenants WHERE name='alpha'");
        var owner = await cluster.StartAsync("owner");
        using (var warm = await owner.GetAsync("alpha")) Assert.Equal(HttpStatusCode.Unauthorized, warm.StatusCode);
        var edge = await cluster.StartAsync("edge");
        using var client = new HttpClient(new SocketsHttpHandler { UseProxy = false });
        using var request = new HttpRequestMessage(HttpMethod.Get, $"http://127.0.0.1:{edge.FrontPort}/node/run.sh");
        request.Headers.Host = authority;
        request.Headers.Add("X-Forwarded-Host", "untrusted.test");
        request.Headers.Add("X-Forwarded-Proto", "https");
        using var response = await client.SendAsync(request);
        Assert.Equal(usable ? HttpStatusCode.OK : HttpStatusCode.ServiceUnavailable, response.StatusCode);
        var body = await response.Content.ReadAsStringAsync();
        if (usable) Assert.Contains($"HOST=\"http://{authority}\"", body);
        else Assert.Contains("public URL", body);
        Assert.DoesNotContain("127.0.0.1", body);
        Assert.DoesNotContain("untrusted.test", body);
    }

    [Fact]
    public async Task EmptyOptionalBodiesAreAbsentAndMalformedNonemptyBodiesRemainBadRequests()
    {
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        await cluster.AddTenantAsync("alpha");
        var owner = await cluster.StartAsync("owner");
        using (var warm = await owner.GetAsync("alpha")) Assert.Equal(HttpStatusCode.Unauthorized, warm.StatusCode);
        var edge = await cluster.StartAsync("edge");
        using var http = Public(edge, "alpha", await cluster.SignInTokenAsync("alpha"));
        using var made = await http.PostAsJsonAsync("api/sessions", new { sessionId = "optional" });
        Assert.True(made.IsSuccessStatusCode, await made.Content.ReadAsStringAsync());
        foreach (var (method, route) in new[] { (HttpMethod.Delete, "api/sessions/optional"),
            (HttpMethod.Post, "api/agents/main/isolation-migration") })
        {
            using var malformed = await Send("{");
            Assert.Equal(HttpStatusCode.BadRequest, malformed.StatusCode);
            using var empty = await Send("");
            if (method == HttpMethod.Delete) Assert.True(empty.IsSuccessStatusCode, await empty.Content.ReadAsStringAsync());
            else
            {
                using var absent = await http.PostAsync(route, null);
                Assert.Equal(absent.StatusCode, empty.StatusCode);
                Assert.Equal(await absent.Content.ReadAsStringAsync(), await empty.Content.ReadAsStringAsync());
            }
            async Task<HttpResponseMessage> Send(string text)
            {
                using var request = new HttpRequestMessage(method, route) { Content = new StringContent(text, Encoding.UTF8, "application/json") };
                request.Headers.TransferEncodingChunked = true;
                return await http.SendAsync(request);
            }
        }
    }

    [Fact]
    public async Task ForwardedNodeMcpAndWebhookCredentialsBelongToTheAddressedTenant()
    {
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        string[] tenants = ["alpha", "beta"];
        foreach (var tenant in tenants)
            await cluster.AddTenantAsync(tenant);
        var owner = await cluster.StartAsync("owner");
        var nodeTokens = new Dictionary<string, string>();
        foreach (var tenant in tenants)
        {
            using var warm = await owner.GetAsync(tenant);
            Assert.Equal(HttpStatusCode.Unauthorized, warm.StatusCode);
            using var admin = Public(owner, tenant, await cluster.SignInTokenAsync(tenant));
            using var config = await admin.PostAsJsonAsync("api/setup/config", new { yaml = $$"""
                access:
                  identities:
                    reader:
                      token: synthetic-mcp-{{tenant}}
                      surfaces:
                        mcp: {}
                    hook:
                      token: synthetic-hook-{{tenant}}
                      surfaces:
                        webhook: {session: inbox, verify: bearer}
                """ });
            config.EnsureSuccessStatusCode();
            using var inbox = await admin.PostAsJsonAsync("api/sessions", new { sessionId = "inbox" });
            inbox.EnsureSuccessStatusCode();
            using var node = await admin.PostAsJsonAsync("api/nodes/onboarding/create", new { nodeId = "worker", baseUrl = $"https://{tenant}.test" });
            node.EnsureSuccessStatusCode();
            nodeTokens[tenant] = (await node.Content.ReadFromJsonAsync<JsonObject>())!["authToken"]!.GetValue<string>();
        }

        var edge = await cluster.StartAsync("edge");
        // The same identity names, routes and Node ID exist on both hosts. Only the
        // credentials differ. Each credential must succeed on its own host and fail on its peer.
        foreach (var caller in tenants)
        foreach (var host in tenants)
        {
            var own = caller == host;
            using var mcp = Public(edge, host, $"synthetic-mcp-{caller}");
            mcp.DefaultRequestHeaders.Accept.ParseAdd("application/json, text/event-stream");
            using var initialized = await mcp.PostAsJsonAsync("mcp", new
            {
                jsonrpc = "2.0", id = 1, method = "initialize",
                @params = new { protocolVersion = "2025-06-18", capabilities = new JsonObject(), clientInfo = new { name = "fixture", version = "1" } },
            });
            Assert.Equal(own ? HttpStatusCode.OK : HttpStatusCode.Unauthorized, initialized.StatusCode);
            using var hook = Public(edge, host, $"synthetic-hook-{caller}");
            using var sent = await hook.PostAsync("webhooks/hook", new StringContent("fixture"));
            Assert.Equal(own ? HttpStatusCode.Accepted : HttpStatusCode.Unauthorized, sent.StatusCode);

            using var node = new ClientWebSocket();
            node.Options.SetRequestHeader("Host", host + ".test");
            using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            var address = new Uri($"ws://127.0.0.1:{edge.FrontPort}/node_ws?id=worker&auth={Uri.EscapeDataString(nodeTokens[caller])}");
            await node.ConnectAsync(address, bound.Token);
            if (own)
            {
                var register = """{"type":"node_register","nodeType":"fixture","nodeProtocol":{"min":1,"max":3},"capabilities":{"tools":[]}}"""u8.ToArray();
                await node.SendAsync(register, WebSocketMessageType.Text, true, bound.Token);
                Assert.Equal("registered", (await Frame(node, bound.Token))["type"]!.ToString());
            }
            else
            {
                var refusal = await node.ReceiveAsync(new ArraySegment<byte>(new byte[1024]), bound.Token);
                Assert.Equal(WebSocketCloseStatus.PolicyViolation, refusal.CloseStatus);
            }
            await node.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", bound.Token);
        }
    }

    private static HttpClient Public(ReplicaProcessHarness.Replica edge, string slug, string token)
    {
        var http = new HttpClient(new SocketsHttpHandler { UseProxy = false }) { BaseAddress = new Uri($"http://127.0.0.1:{edge.FrontPort}/") };
        http.DefaultRequestHeaders.Host = slug + ".test";
        http.DefaultRequestHeaders.Authorization = new("Bearer", token);
        return http;
    }

    private static ClientWebSocket Socket(string slug, string token)
    {
        var socket = new ClientWebSocket();
        socket.Options.SetRequestHeader("Host", slug + ".test");
        socket.Options.SetRequestHeader("Authorization", "Bearer " + token);
        return socket;
    }

    private static async Task<JsonNode> Frame(ClientWebSocket socket, CancellationToken token)
    {
        var buffer = new byte[4096];
        using var output = new MemoryStream();
        WebSocketReceiveResult read;
        do
        {
            read = await socket.ReceiveAsync(new ArraySegment<byte>(buffer), token);
            Assert.Equal(WebSocketMessageType.Text, read.MessageType);
            output.Write(buffer, 0, read.Count);
        } while (!read.EndOfMessage);
        return JsonNode.Parse(output.ToArray())!;
    }
}
