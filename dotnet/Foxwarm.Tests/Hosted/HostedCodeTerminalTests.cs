using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using Xunit;

namespace Foxwarm.Tests.Hosted;

/// <summary>
/// The Code workbench and Node terminals of a hosted tenant, as real replica processes over
/// PostgreSQL: every request goes through a replica that doesn't own the tenant, to an executable
/// per-tenant Provider offering <c>vscode-fs</c>, <c>vscode-git</c> and <c>vscode-pty</c>.
/// </summary>
[Trait("Backend", "postgres")]
[Collection("Process console")]
public sealed class HostedCodeTerminalTests
{
    private const string Slug = "alpha";
    private const string Node = "sandbox/svc";

    private static string Script =>
        Path.Combine(AppContext.BaseDirectory, "Tools", "Fixtures", "node-provider-services.py");

    private static string Q(string value) => Uri.EscapeDataString(value);

    [Fact]
    public async Task A_non_owner_front_serves_Node_Code_workspaces_and_terminals_without_master()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        await cluster.AddTenantAsync(Slug);
        await cluster.Database.ExecuteOwnerAsync(
            $"INSERT INTO provider_grants (tenant_id, provider_id) SELECT tenant_id, 'sandbox' FROM tenants WHERE name = '{Slug}'"
        );
        using var temp = new TempDirectory();
        var root = Path.Combine(temp.Path, "provider");
        var work = Path.Combine(root, "work");
        Directory.CreateDirectory(work);
        Git(work, "init", "-q");
        File.WriteAllText(Path.Combine(work, "tracked.txt"), "base\n");
        Git(work, "add", ".");
        Git(work, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "base");
        File.WriteAllText(Path.Combine(work, "tracked.txt"), "changed\n");
        var providers =
            "nodeProviders:\n  sandbox: "
            + new JsonObject
            {
                ["type"] = "executable",
                ["command"] = "python3",
                ["args"] = new JsonArray(Script, root, "per-tenant"),
                ["tenancy"] = "per-tenant",
                ["timeoutSeconds"] = 10,
            }.ToJsonString()
            + "\n";
        var owner = await cluster.StartAsync("owner", extraConfig: providers);
        using (var warm = await owner.GetAsync(Slug))
            Assert.Equal(HttpStatusCode.Unauthorized, warm.StatusCode);
        var edge = await cluster.StartAsync("edge", extraConfig: providers);
        var token = await cluster.SignInTokenAsync(Slug);
        using var http = Public(edge, token);

        // No master: no App/Data roots or YAML associations, and the Node list has only Nodes.
        var roots = await http.GetFromJsonAsync<JsonObject>("api/vscode-web/fs/workspace-roots");
        Assert.Empty(roots!["roots"]!.AsObject());
        Assert.Null(roots["configFiles"]);
        var nodes = (await http.GetFromJsonAsync<JsonObject>("api/nodes"))!["nodes"]!.AsArray();
        Assert.DoesNotContain(nodes, node => (string?)node!["id"] == "master");
        var svc = Assert.Single(nodes, node => (string?)node!["id"] == Node)!;
        Assert.Equal(1, (int)svc["services"]!["vscode-pty"]!);
        Assert.Equal("owner", Foxwarm.Hosted.Lease.ReplicaRegistry.LogicalName((await cluster.OwnerAsync(Slug))!));

        // Node files and read-only Git through the Code routes.
        var file = work + "/hello.txt";
        await Ok(await http.PutAsync($"api/vscode-web/fs/write-file?nodeId={Q(Node)}&path={Q(file)}&create=1&overwrite=1", new StringContent("saved from Code")));
        Assert.Equal("saved from Code", await http.GetStringAsync($"api/vscode-web/fs/read-file?nodeId={Q(Node)}&path={Q(file)}"));
        Assert.Equal(1, (int)(await http.GetFromJsonAsync<JsonObject>($"api/vscode-web/fs/stat?nodeId={Q(Node)}&path={Q(file)}"))!["type"]!);
        var entries = (await http.GetFromJsonAsync<JsonObject>($"api/vscode-web/fs/read-directory?nodeId={Q(Node)}&path={Q(work)}"))!["entries"]!.AsArray();
        Assert.Contains(entries, entry => (string?)entry!["name"] == "hello.txt");
        var status = (await http.GetFromJsonAsync<JsonObject>($"api/vscode-web/git/status?nodeId={Q(Node)}&workspace={Q(work)}"))!;
        Assert.Equal(Node, (string?)status["nodeId"]);
        Assert.Contains(status["changes"]!.AsArray(), change => (string?)change!["path"] == "tracked.txt");
        Assert.Equal("base\n", await http.GetStringAsync($"api/vscode-web/git/content?nodeId={Q(Node)}&workspace={Q(work)}&path=tracked.txt&side=base"));

        // Workspace documents: stat, read and write by name, concurrently for several Nodes.
        string Name(string node) => "node-" + Q(node) + ".code-workspace";
        async Task<HttpResponseMessage> PutWorkspace(string node, string text, bool create = true, bool overwrite = true) =>
            await http.PutAsync(
                $"api/vscode-web/fs/write-file?codeWorkspace={Q(Name(node))}&create={(create ? 1 : 0)}&overwrite={(overwrite ? 1 : 0)}",
                new StringContent(text)
            );
        var workspaceNodes = new[] { Node, "sandbox/svc2", "sandbox/fsonly", "sandbox/plain" };
        var writes = await Task.WhenAll(workspaceNodes.Select(node => PutWorkspace(node, $"{{\"folders\":[],\"settings\":{{\"node\":\"{node}\"}}}}")));
        foreach (var write in writes)
            await Ok(write);
        foreach (var node in workspaceNodes)
        {
            var text = await http.GetStringAsync($"api/vscode-web/fs/read-file?codeWorkspace={Q(Name(node))}");
            Assert.Equal(node, (string?)JsonNode.Parse(text)!["settings"]!["node"]);
            var stat = (await http.GetFromJsonAsync<JsonObject>($"api/vscode-web/fs/stat?codeWorkspace={Q(Name(node))}"))!;
            Assert.Equal(Encoding.UTF8.GetByteCount(text), (long)stat["size"]!);
        }
        var stored = JsonNode.Parse((string)(await cluster.Database.ScalarAsync("SELECT text FROM state_documents WHERE name = 'code-workspaces'"))!)!;
        Assert.Equal(workspaceNodes.Order(), stored["workspaces"]!.AsObject().Select(item => item.Key).Order());
        Assert.Equal(HttpStatusCode.Conflict, (await PutWorkspace(Node, "{}", overwrite: false)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await PutWorkspace("sandbox/none", "{}", create: false)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await http.GetAsync($"api/vscode-web/fs/stat?codeWorkspace={Q("node-sandbox/svc.code-workspace")}")).StatusCode);
        foreach (var refused in new[]
        {
            await http.GetAsync($"api/vscode-web/fs/read-directory?codeWorkspace={Q(Name(Node))}"),
            await http.PostAsJsonAsync($"api/vscode-web/fs/delete?codeWorkspace={Q(Name(Node))}", new { path = "/" }),
            await http.PostAsJsonAsync($"api/vscode-web/fs/create-directory?codeWorkspace={Q(Name(Node))}", new { path = "/" }),
            await http.PostAsJsonAsync($"api/vscode-web/fs/rename?codeWorkspace={Q(Name(Node))}", new { nodeId = Node, oldPath = "/a", newPath = "/b" }),
        })
            Assert.Equal(HttpStatusCode.Forbidden, refused.StatusCode);

        // Master is refused everywhere, with the unavailable-Node text and no local effect.
        var master = RuntimeCapabilities.MasterUnavailable().Message;
        foreach (var refused in new[]
        {
            await http.GetAsync("api/vscode-web/fs/stat?nodeId=master&path=/"),
            await http.GetAsync("api/vscode-web/fs/read-file?nodeId=master&path=/etc/hostname"),
            await http.PutAsync($"api/vscode-web/fs/write-file?nodeId=master&path={Q(temp.Path + "/master.txt")}&create=1", new StringContent("x")),
            await http.GetAsync($"api/vscode-web/git/status?nodeId=master&workspace={Q(work)}"),
            await http.GetAsync($"api/vscode-web/fs/stat?codeWorkspace={Q(Name("master"))}"),
            await http.PutAsync($"api/vscode-web/fs/write-file?codeWorkspace={Q(Name("master"))}&create=1", new StringContent("{}")),
            await http.PostAsJsonAsync("api/terminals", new { nodeId = "master", cwd = "/" }),
            await http.PostAsJsonAsync("api/terminals", new { cwd = "/" }),
        })
        {
            Assert.Equal(HttpStatusCode.BadRequest, refused.StatusCode);
            Assert.Equal(master, (string?)(await refused.Content.ReadFromJsonAsync<JsonObject>())!["error"]);
        }
        Assert.False(File.Exists(Path.Combine(temp.Path, "master.txt")));
        using (var page = await http.GetAsync($"vscode-web?nodeId={Q(Node)}&embedded=true"))
        {
            // The test payload has no prepared workbench: the deployment's page names no installer.
            Assert.Equal(HttpStatusCode.ServiceUnavailable, page.StatusCode);
            var html = await page.Content.ReadAsStringAsync();
            Assert.Contains("The Code component isn't installed in this deployment.", html);
            Assert.DoesNotContain("<code>", html);
            Assert.DoesNotContain("npm run", html);
        }

        // Node terminals: create, stream, resize, list, explicit kill.
        var listed = (await http.GetFromJsonAsync<JsonObject>("api/terminals"))!;
        Assert.True((bool)listed["supported"]!);
        var created = await Ok(await http.PostAsJsonAsync("api/terminals", new { nodeId = Node, cwd = work, cols = 90, rows = 20 }));
        var terminal = (string)created["terminal"]!["id"]!;
        Assert.StartsWith("pn.", terminal);
        Assert.Equal(Node, (string?)created["terminal"]!["nodeId"]);
        await using (var stream = await TerminalStream.OpenAsync(edge, token, (string)created["streamPath"]!))
        {
            await stream.UntilAsync(frame => (string?)frame["type"] == "ready");
            await stream.SendAsync(new { type = "resize", cols = 120, rows = 40 });
            await stream.SendAsync(new { type = "input", data = "echo hc1-$((40+2)) && pwd\n" });
            await stream.UntilAsync(_ => stream.Output.Contains("hc1-42") && stream.Output.Contains(work));
            var row = Assert.Single((await http.GetFromJsonAsync<JsonObject>("api/terminals"))!["terminals"]!.AsArray(), item => (string?)item!["id"] == terminal)!;
            Assert.Equal(120, (int)row["cols"]!);

            // A channel restart: the browser gets a transport error, not an exit, and the record
            // stays until the Provider's own answer says the terminal is gone.
            KillChannel(root, "svc");
            var error = await stream.UntilAsync(frame => (string?)frame["type"] is "error" or "exit");
            Assert.Equal("error", (string?)error["type"]);
        }
        // This Provider ends its terminals with the channel (a Provider's documented choice):
        // rediscovery through a fresh channel finds no such terminal.
        Assert.Equal(HttpStatusCode.NotFound, (await http.GetAsync("api/terminals/" + Q(terminal))).StatusCode);
        var second = await Ok(await http.PostAsJsonAsync("api/terminals", new { nodeId = Node, cwd = work }));
        var secondId = (string)second["terminal"]!["id"]!;
        Assert.Contains((await http.GetFromJsonAsync<JsonObject>("api/terminals"))!["terminals"]!.AsArray(), item => (string?)item!["id"] == secondId);
        await Ok(await http.DeleteAsync("api/terminals/" + Q(secondId)));
        Assert.Equal(HttpStatusCode.NotFound, (await http.GetAsync("api/terminals/" + Q(secondId))).StatusCode);

        // Nothing durable reached either replica's scratch.
        owner.Terminate();
        edge.Terminate();
        await owner.ExitAsync(TimeSpan.FromSeconds(45));
        await edge.ExitAsync(TimeSpan.FromSeconds(45));
        // A multi-tenant replica's scratch holds one directory per tenant.
        var tenantId = (await cluster.Database.TenantIdAsync(Slug)).ToString(System.Globalization.CultureInfo.InvariantCulture);
        foreach (var replica in new[] { "owner", "edge" })
        {
            var scratch = cluster.ScratchOf(replica);
            Assert.All(
                Directory.Exists(scratch) ? Directory.EnumerateFileSystemEntries(scratch) : [],
                entry => Assert.Equal("t", Path.GetFileName(entry))
            );
            var tenants = Path.Combine(scratch, "t");
            Assert.All(
                Directory.Exists(tenants) ? Directory.EnumerateFileSystemEntries(tenants) : [],
                entry => Assert.Equal(tenantId, Path.GetFileName(entry))
            );
            Assert.Empty(HostedStartupTests.ScratchOutsideAllowlist(Path.Combine(tenants, tenantId)));
        }
    }

    private static void Git(string directory, params string[] arguments)
    {
        var info = new ProcessStartInfo("git") { WorkingDirectory = directory, RedirectStandardError = true };
        foreach (var argument in arguments)
            info.ArgumentList.Add(argument);
        using var process = Process.Start(info)!;
        process.WaitForExit();
        Assert.True(process.ExitCode == 0, process.StandardError.ReadToEnd());
    }

    // Ends the Node's current channel process, as a lost connection would.
    private static void KillChannel(string root, string node)
    {
        var pid = File.ReadAllLines(Path.Combine(root, "channel.jsonl"))
            .Select(line => JsonNode.Parse(line)!.AsObject())
            .Last(entry => (string?)entry["connect"] == node)["pid"]!.GetValue<int>();
        Process.GetProcessById(pid).Kill();
    }

    private static async Task<JsonObject> Ok(HttpResponseMessage response)
    {
        var text = await response.Content.ReadAsStringAsync();
        Assert.True(response.IsSuccessStatusCode, $"{(int)response.StatusCode}: {text}");
        return JsonNode.Parse(text) as JsonObject ?? new JsonObject();
    }

    private static HttpClient Public(ReplicaProcessHarness.Replica edge, string token)
    {
        var http = new HttpClient(new SocketsHttpHandler { UseProxy = false }) { BaseAddress = new Uri($"http://127.0.0.1:{edge.FrontPort}/") };
        http.DefaultRequestHeaders.Host = Slug + ".test";
        http.DefaultRequestHeaders.Authorization = new("Bearer", token);
        return http;
    }

    private sealed class TerminalStream : IAsyncDisposable
    {
        private readonly ClientWebSocket socket = new();
        private readonly List<JsonObject> frames = [];

        internal static async Task<TerminalStream> OpenAsync(ReplicaProcessHarness.Replica edge, string token, string path)
        {
            var stream = new TerminalStream();
            stream.socket.Options.SetRequestHeader("Host", Slug + ".test");
            stream.socket.Options.SetRequestHeader("Authorization", "Bearer " + token);
            using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            await stream.socket.ConnectAsync(new Uri($"ws://127.0.0.1:{edge.FrontPort}{path}"), bound.Token);
            return stream;
        }

        internal string Output =>
            string.Concat(frames.Where(frame => (string?)frame["type"] == "output").Select(frame => (string)frame["data"]!));

        internal Task SendAsync(object message) =>
            socket.SendAsync(Encoding.UTF8.GetBytes(System.Text.Json.JsonSerializer.Serialize(message)), WebSocketMessageType.Text, true, default);

        internal async Task<JsonObject> UntilAsync(Func<JsonObject, bool> match)
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            foreach (var frame in frames)
                if (match(frame))
                    return frame;
            var buffer = new byte[64 * 1024];
            while (true)
            {
                using var text = new MemoryStream();
                WebSocketReceiveResult result;
                do
                {
                    result = await socket.ReceiveAsync(buffer, deadline.Token);
                    if (result.MessageType == WebSocketMessageType.Close)
                        throw new InvalidOperationException("Closed before the expected frame: " + Output);
                    text.Write(buffer, 0, result.Count);
                } while (!result.EndOfMessage);
                var frame = JsonNode.Parse(text.ToArray())!.AsObject();
                frames.Add(frame);
                if (match(frame))
                    return frame;
            }
        }

        public async ValueTask DisposeAsync()
        {
            try
            {
                if (socket.State == WebSocketState.Open)
                    await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", default);
            }
            catch (WebSocketException) { }
            socket.Dispose();
        }
    }
}
