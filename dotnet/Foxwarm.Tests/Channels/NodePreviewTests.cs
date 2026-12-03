using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Node HTTP previews in file mode through the real HTTP server: master's own loopback, and a
// Provider Node whose connect hands its pipe to the real CLI Node (`--stdio`).
public sealed partial class NodePreviewTests
{
    internal const string Domain = "preview.example.test";
    internal const string Token = "fixture-preview-token";

    private static string Cli => Path.Combine(AppContext.BaseDirectory, "Foxwarm.CliNode");

    internal static string UpstreamScript =>
        Path.Combine(AppContext.BaseDirectory, "Tools", "Fixtures", "preview-upstream.py");

    /// <summary>The dev-server stand-in, in its own process so its port is never Main's.</summary>
    internal sealed class Upstream : IAsyncDisposable
    {
        private readonly Process process;
        internal int Port { get; }

        private Upstream(Process process, int port)
        {
            this.process = process;
            Port = port;
        }

        internal static async Task<Upstream> StartAsync()
        {
            var process = Process.Start(new ProcessStartInfo("python3", [UpstreamScript])
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            })!;
            _ = process.StandardError.ReadToEndAsync();
            var line = await process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(20));
            return new(process, (int)JsonNode.Parse(line!)!["port"]!);
        }

        public async ValueTask DisposeAsync()
        {
            if (!process.HasExited)
                process.Kill(true);
            await process.WaitForExitAsync();
            process.Dispose();
        }
    }

    internal sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal SessionManager Manager = null!;
        internal HttpServer Server = null!;
        internal HttpClient Api = null!;
        internal Upstream Service = null!;
        internal int Port;
        internal string Data => Path.Combine(Temp.Path, "data");
        internal string Target => Path.Combine(Temp.Path, "target");
        internal string Origin => "http://foxwarm.example.test:" + Port;

        internal static async Task<Fixture> Create(JsonObject? access = null)
        {
            var f = new Fixture();
            Directory.CreateDirectory(Path.Combine(f.Data, "state"));
            Directory.CreateDirectory(Path.Combine(f.Target, "work"));
            Directory.CreateDirectory(Path.Combine(f.Temp.Path, "resources"));
            var socket = new TcpListener(IPAddress.Loopback, 0);
            socket.Start();
            f.Port = ((IPEndPoint)socket.LocalEndpoint).Port;
            socket.Stop();
            var app = new JsonObject
            {
                ["vector"] = false,
                ["url"] = f.Origin + "/",
                ["previewDomain"] = Domain,
                ["nodeProviders"] = new JsonObject
                {
                    ["fixture"] = ProviderServiceChannelTests.Configuration(f.Target, "cli-stdio", 10, Cli),
                },
            };
            if (access is not null)
                app["access"] = access;
            await File.WriteAllTextAsync(Path.Combine(f.Data, "state", "config.yaml"), app.ToJsonString());
            await File.WriteAllTextAsync(
                Path.Combine(f.Data, "state", "models.yaml"),
                "default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1\n    models: [wire]\n"
            );
            var config = new ModelConfiguration(
                HostPaths.ForDataRoot(
                    f.Data,
                    applicationRoot: AppContext.BaseDirectory,
                    resourceRoot: Path.Combine(f.Temp.Path, "resources")
                )
            );
            var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 1000);
            f.Manager = new(f.Data, f.Temp.Path, options, config.Models);
            await f.Manager.LoadAsync();
            f.Server = new(
                [],
                f.Port,
                Token,
                null,
                f.Manager,
                null,
                PublicWebAddress.Capture(f.Port, f.Origin + "/"),
                webUiEnabled: true
            );
            await f.Server.App.StartAsync();
            f.Api = new HttpClient(Handler(f.Port)) { BaseAddress = new Uri(f.Origin), Timeout = TimeSpan.FromSeconds(60) };
            f.Api.DefaultRequestHeaders.Authorization = new("Bearer", Token);
            f.Service = await Upstream.StartAsync();
            return f;
        }

        /// <summary>Every hostname reaches this server, as wildcard DNS would.</summary>
        internal static SocketsHttpHandler Handler(int port) =>
            new()
            {
                UseCookies = false,
                AllowAutoRedirect = false,
                UseProxy = false,
                ConnectCallback = async (_, token) =>
                {
                    var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                    await socket.ConnectAsync(new IPEndPoint(IPAddress.Loopback, port), token);
                    return new NetworkStream(socket, ownsSocket: true);
                },
            };

        internal HttpClient Browser() =>
            new(Handler(Port)) { Timeout = TimeSpan.FromSeconds(60) };

        internal async Task<JsonObject> Create(string node, int port)
        {
            var response = await Api.PostAsJsonAsync("/api/previews", new JsonObject { ["node"] = node, ["port"] = port });
            Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
            return (await response.Content.ReadFromJsonAsync<JsonObject>())!;
        }

        internal async Task<string> Grant(string id, string path = "/")
        {
            var response = await Api.PostAsJsonAsync($"/api/previews/{id}/grant", new JsonObject { ["path"] = path });
            Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
            return (string)(await response.Content.ReadFromJsonAsync<JsonObject>())!["url"]!;
        }

        /// <summary>Follows a grant like a browser and returns the preview cookie pair.</summary>
        internal async Task<string> Enter(string id, string path = "/")
        {
            using var browser = Browser();
            using var entered = await browser.GetAsync(await Grant(id, path));
            Assert.Equal(HttpStatusCode.SeeOther, entered.StatusCode);
            Assert.Equal(path, entered.Headers.Location!.OriginalString);
            var cookie = Assert.Single(entered.Headers.GetValues("Set-Cookie"));
            Assert.StartsWith("foxwarm_preview=", cookie);
            Assert.Contains("; HttpOnly", cookie);
            Assert.Contains("; SameSite=Lax", cookie);
            Assert.Contains("; Path=/", cookie);
            return cookie.Split(';')[0];
        }

        internal async Task<SessionOwner> Owner(string agent = "main")
        {
            var owner = await Manager.CreateNamedAsync(agent, "preview", null, null);
            owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            return owner;
        }

        internal async Task<JsonNode?> Ctl(SessionOwner owner, string command)
        {
            var executor = new SessionToolExecutor(
                new WorkspaceTools(Manager.IdentityWorkspace(owner).ToolDirectory),
                owner,
                Manager,
                Manager.ToolRegistry
            );
            executor.BeginTurn();
            return await executor.ExecuteAsync(
                new JsonObject { ["name"] = "ctl", ["args"] = new JsonObject { ["command"] = command } },
                default
            );
        }

        public async ValueTask DisposeAsync()
        {
            Api.Dispose();
            await Service.DisposeAsync();
            await Server.App.StopAsync();
            await Server.App.DisposeAsync();
            await Manager.DisposeAsync();
            Temp.Dispose();
        }
    }

    private static HttpRequestMessage Get(string url, string? cookie = null, bool navigate = false)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, url);
        if (cookie is not null)
            request.Headers.Add("Cookie", cookie);
        if (navigate)
        {
            request.Headers.Add("Sec-Fetch-Mode", "navigate");
            request.Headers.Add("Sec-Fetch-Dest", "document");
            request.Headers.Accept.ParseAdd("text/html");
        }
        return request;
    }

    private static string? Header(JsonObject echo, string name) =>
        echo["headers"]!.AsArray()
            .Where(pair => string.Equals((string?)pair![0], name, StringComparison.OrdinalIgnoreCase))
            .Select(pair => (string?)pair![1])
            .FirstOrDefault();

    [Theory]
    [InlineData("master")]
    [InlineData("fixture/svc")]
    public async Task A_signed_in_browser_reaches_a_loopback_service_over_HTTP_SSE_and_WebSocket(string node)
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var preview = await f.Create(node, f.Service.Port);
        var id = (string)preview["id"]!;
        var host = $"{id}.{Domain}";
        var origin = $"http://{host}:{f.Port}";
        Assert.Equal(origin + "/", (string?)preview["url"]);
        Assert.Equal(node, (string?)preview["node"]);
        // Creation is idempotent per (Node, port).
        Assert.Equal(id, (string?)(await f.Create(node, f.Service.Port))["id"]);
        var listed = (await f.Api.GetFromJsonAsync<JsonObject>("/api/previews"))!["previews"]!.AsArray();
        Assert.Single(listed, item => (string?)item!["id"] == id);

        // Listening ports of that Node include the service.
        var ports = (await f.Api.GetFromJsonAsync<JsonObject>($"/api/nodes/{Uri.EscapeDataString(node)}/ports"))!;
        Assert.True((bool)ports["discoverySupported"]!);
        Assert.Contains(ports["ports"]!.AsArray(), item => (int)item!["port"]! == f.Service.Port);
        if (node == "master")
            Assert.DoesNotContain(ports["ports"]!.AsArray(), item => (int)item!["port"]! == f.Port);
        Assert.Single(ports["previews"]!.AsArray());

        using var browser = f.Browser();
        // Without the cookie: a navigation bounces through the WebUI, anything else is 401.
        using (var bounce = await browser.SendAsync(Get(origin + "/echo?a=1&b=%2F", navigate: true)))
        {
            Assert.Equal(HttpStatusCode.Found, bounce.StatusCode);
            Assert.Equal(
                $"{f.Origin}/preview-enter?host={Uri.EscapeDataString(host)}&path={Uri.EscapeDataString("/echo?a=1&b=%2F")}",
                bounce.Headers.Location!.OriginalString
            );
        }
        using (var fetch = await browser.SendAsync(Get(origin + "/echo")))
            Assert.Equal(HttpStatusCode.Unauthorized, fetch.StatusCode);

        // The WebUI's grant by host, then the enter route.
        var byHost = await f.Api.PostAsJsonAsync("/api/previews/grant", new JsonObject { ["host"] = host.ToUpperInvariant(), ["path"] = "/echo?a=1" });
        var granted = (await byHost.Content.ReadFromJsonAsync<JsonObject>())!;
        Assert.StartsWith(origin + "/__foxwarm/preview/enter?grant=", (string?)granted["url"]);
        Assert.Equal(origin + "/", (string?)granted["preview"]!["url"]);
        var cookie = await f.Enter(id, "/echo?a=1");

        // Proxied HTTP: the dev server sees its own localhost authority and no Foxwarm credential.
        using (var request = Get(origin + "/echo?a=1", cookie + "; foxwarm_token=" + Token + "; app=1"))
        {
            request.Headers.Authorization = new("Bearer", Token);
            using var proxied = await browser.SendAsync(request);
            Assert.Equal(HttpStatusCode.OK, proxied.StatusCode);
            var echo = (await proxied.Content.ReadFromJsonAsync<JsonObject>())!;
            Assert.Equal("/echo?a=1", (string?)echo["target"]);
            Assert.Equal("localhost:" + f.Service.Port, Header(echo, "Host"));
            Assert.Equal("app=1", Header(echo, "Cookie"));
            Assert.Null(Header(echo, "Authorization"));
            Assert.Equal($"{host}:{f.Port}", Header(echo, "X-Forwarded-Host"));
            Assert.Equal("http", Header(echo, "X-Forwarded-Proto"));
        }
        // A bearer credential that isn't Foxwarm's belongs to the app and passes through.
        using (var request = Get(origin + "/echo", cookie))
        {
            request.Headers.Authorization = new("Bearer", "app-owned");
            using var proxied = await browser.SendAsync(request);
            Assert.Equal("Bearer app-owned", Header((await proxied.Content.ReadFromJsonAsync<JsonObject>())!, "Authorization"));
        }

        // A same-origin write: Origin is rewritten to the dev server's own.
        using (var post = new HttpRequestMessage(HttpMethod.Post, origin + "/echo") { Content = new StringContent("payload") })
        {
            post.Headers.Add("Cookie", cookie);
            post.Headers.Add("Origin", origin);
            using var written = await browser.SendAsync(post);
            Assert.Equal(HttpStatusCode.OK, written.StatusCode);
            var echo = (await written.Content.ReadFromJsonAsync<JsonObject>())!;
            Assert.Equal("payload", (string?)echo["body"]);
            Assert.Equal("http://localhost:" + f.Service.Port, Header(echo, "Origin"));
        }

        // Location and Content-Location naming the dev server become the preview origin.
        using (var redirect = await browser.SendAsync(Get(origin + "/redirect", cookie)))
        {
            Assert.Equal(HttpStatusCode.Found, redirect.StatusCode);
            Assert.Equal(origin + "/landed?x=1", redirect.Headers.Location!.OriginalString);
            Assert.Equal(origin + "/content", redirect.Content.Headers.ContentLocation!.OriginalString);
        }
        // The dev server can't set Foxwarm's cookies.
        using (var cookies = await browser.SendAsync(Get(origin + "/cookies", cookie)))
            Assert.Equal(["app=1; Path=/"], cookies.Headers.GetValues("Set-Cookie"));

        // Large bodies cross the bounded window intact.
        using (var big = await browser.SendAsync(Get(origin + "/big?n=3000000", cookie)))
        {
            var bytes = await big.Content.ReadAsByteArrayAsync();
            Assert.Equal(3000000, bytes.Length);
            Assert.All(Enumerable.Range(0, 1000).Select(i => i * 2999), i => Assert.Equal((byte)(i % 256), bytes[i]));
        }

        // Server-sent events arrive as they are written.
        using (var sse = await browser.SendAsync(Get(origin + "/sse", cookie), HttpCompletionOption.ResponseHeadersRead))
        {
            Assert.Equal("text/event-stream", sse.Content.Headers.ContentType!.MediaType);
            using var reader = new StreamReader(await sse.Content.ReadAsStreamAsync());
            Assert.Equal("data: one", await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(20)));
            Assert.Equal("", await reader.ReadLineAsync());
            Assert.Equal("data: two", await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(20)));
            using (var release = await browser.SendAsync(Get(origin + "/sse-release", cookie)))
                Assert.Equal(HttpStatusCode.OK, release.StatusCode);
            Assert.Equal("", await reader.ReadLineAsync());
            Assert.Equal("data: three", await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(20)));
        }

        // WebSocket upgrade from the preview's own origin.
        using (var socket = await Connect(f, origin, cookie, origin))
        {
            var hello = JsonNode.Parse(await Receive(socket))!;
            Assert.Equal("http://localhost:" + f.Service.Port, (string?)hello["origin"]);
            Assert.Equal("localhost:" + f.Service.Port, (string?)hello["host"]);
            await socket.SendAsync("ping"u8.ToArray(), WebSocketMessageType.Text, true, default);
            Assert.Equal("echo:ping", await Receive(socket));
            await socket.CloseAsync(WebSocketCloseStatus.NormalClosure, null, default);
        }

        // Deleting the preview revokes its cookie and URL.
        Assert.True((await f.Api.DeleteAsync($"/api/previews/{id}")).IsSuccessStatusCode);
        using (var gone = await browser.SendAsync(Get(origin + "/echo", cookie)))
            Assert.Equal(HttpStatusCode.NotFound, gone.StatusCode);
    }

    internal static async Task<ClientWebSocket> Connect(Fixture f, string origin, string? cookie, string? sentOrigin)
    {
        var socket = new ClientWebSocket();
        if (cookie is not null)
            socket.Options.SetRequestHeader("Cookie", cookie);
        if (sentOrigin is not null)
            socket.Options.SetRequestHeader("Origin", sentOrigin);
        using var invoker = new HttpMessageInvoker(Fixture.Handler(f.Port));
        var ws = new Uri(origin.Replace("http://", "ws://") + "/ws");
        await socket.ConnectAsync(ws, invoker, new CancellationTokenSource(TimeSpan.FromSeconds(20)).Token);
        return socket;
    }

    internal static async Task<string> Receive(WebSocket socket)
    {
        var buffer = new byte[4096];
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var result = await socket.ReceiveAsync(buffer, deadline.Token);
        return Encoding.UTF8.GetString(buffer, 0, result.Count);
    }
}
