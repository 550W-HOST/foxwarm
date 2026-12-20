using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Postgres;
using Xunit;

namespace Foxwarm.Tests.Hosted;

/// <summary>
/// Node HTTP previews of a hosted tenant, as real replica processes over PostgreSQL. Every
/// request goes through a replica that doesn't own the tenant, to a per-tenant Provider Node
/// whose connect hands its pipe to the real CLI Node, which reaches a service on its loopback.
/// </summary>
[Trait("Backend", "postgres")]
[Collection("Process console")]
public sealed class HostedNodePreviewTests
{
    private const string Slug = "alpha";
    private const string Node = "sandbox/svc";
    private const string Domain = "preview.example.test";

    private static string Script =>
        Path.Combine(AppContext.BaseDirectory, "Tools", "Fixtures", "node-provider-services.py");

    private static string Cli => Path.Combine(AppContext.BaseDirectory, "Foxwarm.CliNode");

    // Every hostname reaches the edge's front, as wildcard DNS would.
    private static SocketsHttpHandler Front(int port) =>
        new()
        {
            UseProxy = false,
            UseCookies = false,
            AllowAutoRedirect = false,
            ConnectCallback = async (_, token) =>
            {
                var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                await socket.ConnectAsync(new IPEndPoint(IPAddress.Loopback, port), token);
                return new NetworkStream(socket, ownsSocket: true);
            },
        };

    private static HttpRequestMessage Get(string url, string? cookie = null, bool navigate = false)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, url);
        if (cookie is not null)
            request.Headers.Add("Cookie", cookie);
        if (navigate)
        {
            request.Headers.Add("Sec-Fetch-Mode", "navigate");
            request.Headers.Add("Sec-Fetch-Dest", "document");
        }
        return request;
    }

    private static async Task<string> ConfigureAsync(ReplicaProcessHarness cluster, TempDirectory temp)
    {
        await cluster.AddTenantAsync(Slug);
        await cluster.Database.ExecuteOwnerAsync(
            $"INSERT INTO provider_grants (tenant_id, provider_id) SELECT tenant_id, 'sandbox' FROM tenants WHERE name = '{Slug}'"
        );
        var root = Path.Combine(temp.Path, "provider");
        Directory.CreateDirectory(Path.Combine(root, "work"));
        var dotnetRoot = Path.GetFullPath(Path.Combine(System.Runtime.InteropServices.RuntimeEnvironment.GetRuntimeDirectory(), "..", "..", ".."));
        return $"previewDomain: {Domain}\nnodeProviders:\n  sandbox: "
            + new JsonObject
            {
                ["type"] = "executable",
                ["command"] = "python3",
                ["args"] = new JsonArray(Script, root, "per-tenant+cli-stdio", Cli, dotnetRoot),
                ["tenancy"] = "per-tenant",
                ["timeoutSeconds"] = 20,
            }.ToJsonString()
            + "\n";
    }

    [Fact]
    public async Task PreviewGrantsCookiesAndSocketsFollowTheirOwnAccountLoginAcrossTheMesh()
    {
        if (!OperatingSystem.IsLinux()) return;
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        using var temp = new TempDirectory();
        var config = await ConfigureAsync(cluster, temp) + "url: 'https://{slug}.test'\naccounts: {url: 'https://test'}\n";
        var owner = await cluster.StartAsync("owner", extraConfig: config);
        using (var warm = await owner.GetAsync(Slug)) Assert.Equal(HttpStatusCode.Unauthorized, warm.StatusCode);
        var edge = await cluster.StartAsync("edge", extraConfig: config);
        var instance = await cluster.SignInTokenAsync(Slug);
        var db = cluster.Database;
        var tenant = await db.TenantIdAsync(Slug);
        var accounts = new AccountStore(db.OpenApp(db.AccountsConnectionString), new(new("https://test"), "https://{slug}.test", null, null));
        var member = Guid.NewGuid();
        var other = Guid.NewGuid();
        await db.ExecuteOwnerAsync($"""
            INSERT INTO accounts(account_id,display_name) VALUES ('{member}','one'),('{other}','two');
            INSERT INTO tenant_members(tenant_id,account_id) VALUES ({tenant},'{member}'),({tenant},'{other}');
            """);
        await using var upstream = await Foxwarm.Tests.NodePreviewTests.Upstream.StartAsync();
        using var browser = new HttpClient(Front(edge.FrontPort)) { BaseAddress = new Uri($"http://{Slug}.test/") };
        async Task<string> SignIn(Guid id)
        {
            var enter = await accounts.GrantAsync(id, new JsonObject { ["tenant"] = Slug }, default);
            var grant = new Uri(enter).Fragment["#grant=".Length..];
            using var result = await browser.PostAsJsonAsync("api/auth", new JsonObject { ["grant"] = grant });
            return (string)(await result.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<JsonObject>())!["loginToken"]!;
        }
        async Task<JsonObject> Api(string token, string path, JsonObject? body = null, bool delete = false)
        {
            using var request = new HttpRequestMessage(delete ? HttpMethod.Delete : HttpMethod.Post, "api/" + path);
            request.Headers.Add("Cookie", "foxwarm_token=" + token);
            request.Headers.Add("Origin", $"https://{Slug}.test");
            if (body is not null) request.Content = JsonContent.Create(body);
            using var response = await browser.SendAsync(request);
            response.EnsureSuccessStatusCode();
            return response.StatusCode == HttpStatusCode.NoContent ? new() : (await response.Content.ReadFromJsonAsync<JsonObject>())!;
        }
        var preview = await Api(instance, "previews", new() { ["node"] = Node, ["port"] = upstream.Port });
        var host = new Uri((string)preview["url"]!).Host;
        async Task<string> Grant(string token, bool byHost = false)
        {
            var granted = byHost
                ? await Api(token, "previews/grant", new() { ["host"] = host })
                : await Api(token, $"previews/{preview["id"]}/grant", new());
            return ((string)granted["url"]!).Replace("https://", "http://");
        }
        async Task<string> Enter(string token, bool byHost = false)
        {
            using var response = await browser.GetAsync(await Grant(token, byHost));
            Assert.Equal(HttpStatusCode.SeeOther, response.StatusCode);
            return Assert.Single(response.Headers.GetValues("Set-Cookie")).Split(';')[0];
        }
        async Task Expect(string cookie, HttpStatusCode status)
        {
            using var result = await browser.SendAsync(Get($"http://{host}/echo", cookie));
            Assert.Equal(status, result.StatusCode);
        }
        async Task<ClientWebSocket> Connect(string cookie)
        {
            var socket = new ClientWebSocket();
            socket.Options.SetRequestHeader("Cookie", cookie);
            socket.Options.SetRequestHeader("Origin", $"https://{host}");
            using var invoker = new HttpMessageInvoker(Front(edge.FrontPort));
            using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            await socket.ConnectAsync(new Uri($"ws://{host}/ws"), invoker, bound.Token);
            Assert.Contains("localhost", await Foxwarm.Tests.NodePreviewTests.Receive(socket));
            return socket;
        }
        static async Task Closed(ClientWebSocket socket)
        {
            using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            try
            {
                var result = await socket.ReceiveAsync(new ArraySegment<byte>(new byte[4096]), bound.Token);
                Assert.Equal(WebSocketMessageType.Close, result.MessageType);
            }
            catch (WebSocketException) { }
        }

        var first = await SignIn(member);
        var second = await SignIn(member);
        var cookie = await Enter(first);
        var sibling = await Enter(second, byHost: true);
        var independent = await Enter(instance);
        await Expect(cookie, HttpStatusCode.OK);
        using var firstSocket = await Connect(cookie);
        using var secondSocket = await Connect(sibling);
        var pending = await Grant(first);
        await Api(first, "auth/signout");
        await Closed(firstSocket);
        await Expect(cookie, HttpStatusCode.Unauthorized);
        using (var expired = await browser.GetAsync(pending)) Assert.Equal(HttpStatusCode.Forbidden, expired.StatusCode);
        await Expect(sibling, HttpStatusCode.OK);
        await secondSocket.SendAsync("still-live"u8.ToArray(), WebSocketMessageType.Text, true, default);
        Assert.Equal("echo:still-live", await Foxwarm.Tests.NodePreviewTests.Receive(secondSocket));
        async Task ChangeRole(string role)
        {
            using var change = new HttpRequestMessage(HttpMethod.Patch, "api/setup/members/" + member);
            change.Headers.Add("Cookie", "foxwarm_token=" + instance);
            change.Headers.Add("Origin", $"https://{Slug}.test");
            change.Content = JsonContent.Create(new { role, sessions = role == "admin" ? Array.Empty<string>() : ["main/*"] });
            using var response = await browser.SendAsync(change);
            Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        }
        using (var sse = await browser.SendAsync(Get($"http://{host}/sse", sibling), HttpCompletionOption.ResponseHeadersRead))
        {
            using var reader = new StreamReader(await sse.Content.ReadAsStreamAsync());
            Assert.Equal("data: one", await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(20)));
            await ChangeRole("guest");
            await Closed(secondSocket);
            try { await reader.ReadToEndAsync().WaitAsync(TimeSpan.FromSeconds(15)); }
            catch (IOException) { }
        }
        await Expect(sibling, HttpStatusCode.Unauthorized);
        await ChangeRole("admin");
        using var restored = await Connect(await Enter(second));
        await Api(instance, "setup/members/" + member, delete: true);
        await Closed(restored);
        await Expect(sibling, HttpStatusCode.Unauthorized);

        var idle = await SignIn(other);
        var idleCookie = await Enter(idle);
        var app = new TenantDb(db.OpenApp(), tenant, await cluster.EpochAsync(Slug));
        app.Write(tx => tx.Execute("UPDATE tenant_login_tokens SET last_used_at=now()-interval '90 days'+interval '5 seconds' WHERE account_id=$1", other));
        using var idleSocket = await Connect(idleCookie);
        await Closed(idleSocket);
        await Expect(idleCookie, HttpStatusCode.Unauthorized);
        await Expect(independent, HttpStatusCode.OK);
    }

    [Fact]
    public async Task A_non_owner_front_routes_preview_hosts_to_the_tenant_and_its_sandbox_service()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        using var temp = new TempDirectory();
        var config = await ConfigureAsync(cluster, temp);
        var owner = await cluster.StartAsync("owner", extraConfig: config);
        using (var warm = await owner.GetAsync(Slug))
            Assert.Equal(HttpStatusCode.Unauthorized, warm.StatusCode);
        var edge = await cluster.StartAsync("edge", extraConfig: config);
        var token = await cluster.SignInTokenAsync(Slug);
        await using var upstream = await Foxwarm.Tests.NodePreviewTests.Upstream.StartAsync();
        using var api = new HttpClient(Front(edge.FrontPort)) { BaseAddress = new Uri($"http://{Slug}.test/"), Timeout = TimeSpan.FromSeconds(60) };
        api.DefaultRequestHeaders.Authorization = new("Bearer", token);
        using var browser = new HttpClient(Front(edge.FrontPort)) { Timeout = TimeSpan.FromSeconds(60) };

        Assert.True((bool)(await api.GetFromJsonAsync<JsonObject>("api/nodes"))!["previews"]!);
        // No master in this profile: its previews and ports are refused.
        using (var master = await api.PostAsJsonAsync("api/previews", new JsonObject { ["node"] = "master", ["port"] = upstream.Port }))
            Assert.Equal(HttpStatusCode.BadRequest, master.StatusCode);

        var ports = (await api.GetFromJsonAsync<JsonObject>($"api/nodes/{Uri.EscapeDataString(Node)}/ports"))!;
        Assert.Contains(ports["ports"]!.AsArray(), item => (int)item!["port"]! == upstream.Port);
        var created = await api.PostAsJsonAsync("api/previews", new JsonObject { ["node"] = Node, ["port"] = upstream.Port });
        var preview = (await created.Content.ReadFromJsonAsync<JsonObject>())!;
        Assert.True(created.IsSuccessStatusCode, preview.ToJsonString());
        var id = (string)preview["id"]!;
        var host = $"{id}--{Slug}.{Domain}";
        var url = (string)preview["url"]!;
        Assert.Equal(host, new Uri(url).Host);
        var origin = url.TrimEnd('/');
        // Routed without hostname rows; stored in the tenant's own document.
        Assert.Equal(0L, (long)(await cluster.Database.ScalarAsync($"SELECT count(*) FROM tenant_hostnames WHERE hostname LIKE '%{Domain}'"))!);
        var stored = (string)(await cluster.Database.ScalarAsync("SELECT text FROM state_documents WHERE name = 'previews'"))!;
        Assert.Contains(id, stored);

        // The bounce goes to the tenant WebUI's enter page.
        using (var bounce = await browser.SendAsync(Get(origin + "/page?q=1", navigate: true)))
        {
            Assert.Equal(HttpStatusCode.Found, bounce.StatusCode);
            // To the tenant's own public origin (`http://<slug>:<port>` without a configured URL).
            Assert.Equal($"http://{Slug}:{new Uri(url).Port}/preview-enter?host={host}&path={Uri.EscapeDataString("/page?q=1")}", bounce.Headers.Location!.OriginalString);
        }
        using (var fetch = await browser.SendAsync(Get(origin + "/echo")))
            Assert.Equal(HttpStatusCode.Unauthorized, fetch.StatusCode);

        async Task<string> EnterAsync(string path)
        {
            var granted = await api.PostAsJsonAsync("api/previews/grant", new JsonObject { ["host"] = host, ["path"] = path });
            var grant = (string)(await granted.Content.ReadFromJsonAsync<JsonObject>())!["url"]!;
            using var entered = await browser.GetAsync(grant);
            Assert.Equal(HttpStatusCode.SeeOther, entered.StatusCode);
            using (var reused = await browser.GetAsync(grant))
                Assert.Equal(HttpStatusCode.Forbidden, reused.StatusCode);
            return Assert.Single(entered.Headers.GetValues("Set-Cookie")).Split(';')[0];
        }
        var cookie = await EnterAsync("/echo");

        // HTTP through the edge, the owner and the sandbox's loopback.
        using (var request = Get(origin + "/echo?x=1", cookie + "; foxwarm_token=" + token))
        {
            request.Headers.Authorization = new("Bearer", token);
            using var proxied = await browser.SendAsync(request);
            var echo = (await proxied.Content.ReadFromJsonAsync<JsonObject>())!;
            var headers = echo["headers"]!.AsArray().ToDictionary(pair => ((string)pair![0]!).ToLowerInvariant(), pair => (string?)pair![1]);
            Assert.Equal("localhost:" + upstream.Port, headers["host"]);
            Assert.False(headers.ContainsKey("cookie"));
            Assert.False(headers.ContainsKey("authorization"));
        }

        // Server-sent events.
        using (var sse = await browser.SendAsync(Get(origin + "/sse", cookie), HttpCompletionOption.ResponseHeadersRead))
        {
            using var reader = new StreamReader(await sse.Content.ReadAsStreamAsync());
            Assert.Equal("data: one", await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(20)));
            using (var release = await browser.SendAsync(Get(origin + "/sse-release", cookie)))
                Assert.Equal(HttpStatusCode.OK, release.StatusCode);
            Assert.Contains("data: three", await reader.ReadToEndAsync().WaitAsync(TimeSpan.FromSeconds(20)));
        }

        // WebSocket, from the preview's own origin only.
        async Task<ClientWebSocket> ConnectAsync(string sentOrigin)
        {
            var socket = new ClientWebSocket();
            socket.Options.SetRequestHeader("Cookie", cookie);
            socket.Options.SetRequestHeader("Origin", sentOrigin);
            using var invoker = new HttpMessageInvoker(Front(edge.FrontPort));
            await socket.ConnectAsync(new Uri(origin.Replace("http://", "ws://") + "/ws"), invoker, new CancellationTokenSource(TimeSpan.FromSeconds(20)).Token);
            return socket;
        }
        using (var socket = await ConnectAsync(origin))
        {
            var buffer = new byte[4096];
            var hello = await socket.ReceiveAsync(buffer, new CancellationTokenSource(TimeSpan.FromSeconds(20)).Token);
            Assert.Contains("localhost", Encoding.UTF8.GetString(buffer, 0, hello.Count));
            await socket.SendAsync("hmr"u8.ToArray(), WebSocketMessageType.Text, true, default);
            var echo = await socket.ReceiveAsync(buffer, new CancellationTokenSource(TimeSpan.FromSeconds(20)).Token);
            Assert.Equal("echo:hmr", Encoding.UTF8.GetString(buffer, 0, echo.Count));
        }
        await Assert.ThrowsAnyAsync<WebSocketException>(() => ConnectAsync($"http://{id}--other.{Domain}:{new Uri(url).Port}"));

        // The preview host serves nothing of the tenant's own.
        foreach (var path in new[] { "/api/nodes", "/api/previews", "/", "/preview-enter" })
        {
            using var request = Get(origin + path);
            request.Headers.Authorization = new("Bearer", token);
            using var response = await browser.SendAsync(request);
            Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        }
        // Negative CSRF: a preview host is not an origin of the tenant.
        using (var write = new HttpRequestMessage(HttpMethod.Post, $"http://{Slug}.test/api/previews") { Content = JsonContent.Create(new JsonObject { ["node"] = Node, ["port"] = 1 }) })
        {
            write.Headers.Add("Cookie", "foxwarm_token=" + token);
            write.Headers.Add("Origin", origin);
            using var refused = await browser.SendAsync(write);
            Assert.Equal(HttpStatusCode.Forbidden, refused.StatusCode);
        }
        // Another tenant's slug in the hostname never reaches this tenant's preview.
        using (var foreign = await browser.SendAsync(Get($"http://{id}--beta.{Domain}/echo", cookie)))
            Assert.NotEqual(HttpStatusCode.OK, foreign.StatusCode);

        // Deletion revokes the URL and its cookie.
        Assert.True((await api.DeleteAsync($"api/previews/{id}")).IsSuccessStatusCode);
        using (var gone = await browser.SendAsync(Get(origin + "/echo", cookie)))
            Assert.Equal(HttpStatusCode.NotFound, gone.StatusCode);

        // A credential rotation revokes the cookies of the remaining previews.
        var second = (await (await api.PostAsJsonAsync("api/previews", new JsonObject { ["node"] = Node, ["port"] = upstream.Port })).Content.ReadFromJsonAsync<JsonObject>())!;
        host = new Uri((string)second["url"]!).Host;
        origin = ((string)second["url"]!).TrimEnd('/');
        cookie = await EnterAsync("/echo");
        using (var before = await browser.SendAsync(Get(origin + "/echo", cookie)))
            Assert.Equal(HttpStatusCode.OK, before.StatusCode);
        // A rotation as the operator issues it: a new credential generation with a pending setup.
        await cluster.Database.ExecuteOwnerAsync(
            "INSERT INTO tenant_auth (tenant_id, version, setup_hash, expires_at, download_key)"
                + " SELECT tenant_id, credential_version + 1, sha256('setup'::bytea), now() + interval '1 hour', sha256('download'::bytea)"
                + $" FROM tenants WHERE name = '{Slug}';"
                + $" UPDATE tenants SET credential_version = credential_version + 1 WHERE name = '{Slug}'"
        );
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(60);
        HttpStatusCode status;
        var last = "";
        do
        {
            await Task.Delay(250);
            using var after = await browser.SendAsync(Get(origin + "/echo", cookie));
            status = after.StatusCode;
            last = await after.Content.ReadAsStringAsync();
            // The old runtime retires; its successor may briefly be unavailable.
        } while ((status is HttpStatusCode.OK or HttpStatusCode.ServiceUnavailable or HttpStatusCode.BadGateway) && DateTime.UtcNow < deadline);
        Assert.True(status == HttpStatusCode.Unauthorized, $"{status}: {last}\n{owner.Output[^Math.Min(4000, owner.Output.Length)..]}");
        // The record outlives the rotation; only the cookie is invalid.
        using (var navigation = await browser.SendAsync(Get(origin + "/echo", cookie, navigate: true)))
            Assert.Equal(HttpStatusCode.Found, navigation.StatusCode);
    }
}
