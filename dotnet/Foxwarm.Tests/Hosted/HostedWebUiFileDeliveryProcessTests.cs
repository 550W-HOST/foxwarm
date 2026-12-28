using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests.Hosted;

/// <summary>
/// `send_file` to the WebUI of a hosted tenant, end to end: replica processes over PostgreSQL
/// and the Agent store, a model turn whose Session sends Node files from a granted per-tenant
/// Provider, and every request through a front that doesn't own the tenant. The receipts,
/// the store download route and its capability, and (with a browser) the original WebUI.
/// </summary>
[Trait("Backend", "postgres")]
[Collection("Process console")]
public sealed class HostedWebUiFileDeliveryProcessTests
{
    private const string Slug = "alpha";

    private static readonly byte[] Png = Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    );

    private static JsonObject Call(string id, string name, JsonObject args) =>
        new()
        {
            ["type"] = "function_call",
            ["call_id"] = id,
            ["name"] = name,
            ["arguments"] = args.ToJsonString(),
        };

    private static Task Respond(NetworkStream stream, JsonArray output) =>
        LoopbackResponsesServer.WriteResponseAsync(
            stream,
            200,
            "text/event-stream",
            Encoding.UTF8.GetBytes(
                "data: "
                    + new JsonObject
                    {
                        ["type"] = "response.completed",
                        ["response"] = new JsonObject { ["output"] = output },
                    }.ToJsonString()
                    + "\n\n"
            )
        );

    private static int FreePort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    [Fact]
    public async Task Delivered_files_download_from_the_Agent_store_through_a_non_owner_front()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        using var temp = new TempDirectory();
        await cluster.AddTenantAsync(Slug);
        // The store's per-file limit is the smaller allowance here: 64 KiB.
        await cluster.Database.ExecuteOwnerAsync(
            $"UPDATE tenants SET limits='{{\"agentFileBytes\":65536}}' WHERE name='{Slug}'"
        );
        await cluster.Database.ExecuteOwnerAsync(
            $"INSERT INTO provider_grants(tenant_id,provider_id,quotas) SELECT tenant_id,'fixture','{{}}' FROM tenants WHERE name='{Slug}'"
        );
        var provider = Path.Combine(temp.Path, "provider");
        var nodeFiles = Directory.CreateDirectory(Path.Combine(provider, "fs", "root")).FullName;
        var report = Encoding.UTF8.GetBytes("%PDF-1.4 delivered report\n");
        var svg = Encoding.UTF8.GetBytes("<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>");
        var large = new byte[70_000];
        await File.WriteAllBytesAsync(Path.Combine(nodeFiles, "report.pdf"), report);
        await File.WriteAllBytesAsync(Path.Combine(nodeFiles, "chart.png"), Png);
        await File.WriteAllBytesAsync(Path.Combine(nodeFiles, "vector.svg"), svg);
        await File.WriteAllBytesAsync(Path.Combine(nodeFiles, "sample.webm"), [1, 2, 3, 4]);
        await File.WriteAllBytesAsync(Path.Combine(nodeFiles, "large.bin"), large);

        await using var model = new ScriptedResponsesSequenceServer(
            3,
            async (index, stream, _) =>
                await Respond(
                    stream,
                    index switch
                    {
                        0 => new JsonArray(Call("select", "ctl", new() { ["command"] = "node select fixture/target" })),
                        1 => new JsonArray(
                            Call("copy", "copy_between_nodes", new()
                            {
                                ["sourceNode"] = "fixture/target", ["sourcePath"] = "report.pdf",
                                ["targetNode"] = "@agent", ["targetPath"] = "docs/copied.pdf",
                            }),
                            Call("memory", "write_memory", new() { ["filePath"] = "report.txt", ["content"] = "Saved report note" }),
                            Call("first", "task", new() { ["action"] = "create", ["title"] = "Prepare report" }),
                            Call("second", "task", new() { ["action"] = "create", ["title"] = "Review report" }),
                            Call("report", "send_file", new() { ["filePath"] = "report.pdf" }),
                            Call("chart", "send_file", new() { ["filePath"] = "chart.png" }),
                            Call("vector", "send_file", new() { ["filePath"] = "vector.svg" }),
                            Call("clip", "send_file", new() { ["filePath"] = "sample.webm" }),
                            Call("large", "send_file", new() { ["filePath"] = "large.bin" }),
                            Call("render", "run_script", new()
                            {
                                ["summary"] = "Render the chart",
                                ["code"] = "return {'inlineData': {'mimeType': 'image/png', 'data': args['png']}}",
                                ["args"] = new JsonObject { ["png"] = Convert.ToBase64String(Png) },
                            })
                        ),
                        _ => new JsonArray(
                            new JsonObject
                            {
                                ["type"] = "message",
                                ["role"] = "assistant",
                                ["content"] = new JsonArray(
                                    new JsonObject { ["type"] = "output_text", ["text"] = "Files are ready." }
                                ),
                            }
                        ),
                    }
                )
        );

        // The browser's origin is the front's, so the edge's port is chosen first.
        var frontPort = FreePort();
        var script = Path.Combine(AppContext.BaseDirectory, "Tools", "Fixtures", "node-provider.py");
        var config =
            $"url: 'http://{{slug}}.test:{frontPort}'\n"
            + "egress: {allow: {hosted: [127.0.0.1]}}\n"
            + "nodeProviders:\n"
            + $"  fixture: {{type: executable, command: python3, args: ['{script}', '{provider}', normal], timeoutSeconds: 10, tenancy: per-tenant}}\n";
        var owner = await cluster.StartAsync("owner", extraConfig: config);
        using (var warm = await owner.GetAsync(Slug))
            Assert.Equal(HttpStatusCode.Unauthorized, warm.StatusCode);
        var first = true;
        var edge = await cluster.StartAsync(
            "edge",
            extraConfig: config,
            samplePort: () =>
            {
                if (!first)
                    return ChildListenerPorts.Sample();
                first = false;
                return frontPort;
            }
        );
        Assert.Equal(frontPort, edge.FrontPort);
        Assert.Equal("owner", Foxwarm.Hosted.Lease.ReplicaRegistry.LogicalName((await cluster.OwnerAsync(Slug))!));
        var token = await cluster.SignInTokenAsync(Slug);
        using var http = Client(edge, token);

        var models =
            $"default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: {model.BaseUri}\n    models: [wire]\n";
        using (var saved = await http.PostAsJsonAsync("api/setup/models", new { yaml = models }))
            Assert.True(saved.IsSuccessStatusCode, await saved.Content.ReadAsStringAsync());
        using (var chosen = await http.PostAsJsonAsync("api/webui/settings", new { mode = "full" }))
            chosen.EnsureSuccessStatusCode();
        using (var created = await http.PostAsJsonAsync("api/sessions", new { agentId = "main", sessionId = "chat" }))
            Assert.True(created.IsSuccessStatusCode, await created.Content.ReadAsStringAsync());
        var empty = await http.GetFromJsonAsync<JsonObject>("api/sessions/chat/files");
        Assert.Null(empty!["cwd"]);
        using (var sent = await http.PostAsJsonAsync("api/sessions/chat/message", new { text = "Send the files." }))
            Assert.Equal(HttpStatusCode.Accepted, sent.StatusCode);

        JsonObject history = new();
        var end = DateTime.UtcNow.AddSeconds(90);
        while (!history.ToJsonString().Contains("Files are ready.", StringComparison.Ordinal))
        {
            Assert.True(DateTime.UtcNow < end, "the turn completes: " + history.ToJsonString());
            await Task.Delay(200);
            history = JsonNode.Parse(await http.GetStringAsync("api/sessions/chat/history"))!.AsObject();
        }
        var parts = history["messages"]!
            .AsArray()
            .OfType<JsonObject>()
            .SelectMany(message => message["parts"]?.AsArray().OfType<JsonObject>() ?? [])
            .ToArray();
        Assert.Contains(parts, part => (string?)part["toolUseId"] == "render" && part["inlineDataRef"] is JsonObject);
        var responses = parts
            .Select(part => part["functionResponse"] as JsonObject)
            .OfType<JsonObject>()
            .Where(response => SessionWait.Text(response["name"]) == "send_file")
            .ToDictionary(response => SessionWait.Text(response["tool_use_id"]) ?? SessionWait.Text(response["id"])!);
        JsonObject Receipt(string id)
        {
            var response = responses[id]["response"]!.AsObject();
            Assert.Null(response["fullPath"]);
            return response["fileDelivery"]!.AsObject();
        }
        var receipts = new[] { "report", "chart", "vector", "clip" }.ToDictionary(id => id, Receipt);
        foreach (var (id, receipt) in receipts)
        {
            Assert.Equal(2, (int)receipt["version"]!);
            Assert.Equal("chat", (string?)receipt["targetId"]);
            Assert.Equal("fixture/target", (string?)receipt["sourceNodeId"]);
            Assert.Null(receipt["downloadPath"]);
            Assert.Equal("main", (string?)receipt["location"]!["agent"]);
            Assert.StartsWith(".temp/sent-files/webui/", (string?)receipt["location"]!["path"]);
        }
        // Quota refusal: the copy for the WebUI is over the allowance, and nothing is delivered.
        Assert.Contains(
            "The file is larger than the 64 KiB limit for files delivered to the WebUI.",
            responses["large"]["response"]!.ToJsonString()
        );

        string PathOf(string id) => (string)receipts[id]["location"]!["path"]!;
        string Resource(string id, string agent = "main", string? extra = null) =>
            $"api/agents/{agent}/files?path={Uri.EscapeDataString(PathOf(id))}{extra}";

        var tasks = await http.GetFromJsonAsync<JsonObject>("api/tasks?sessionId=chat&limit=1&offset=1");
        Assert.Equal(2, (int)tasks!["total"]!);
        Assert.Equal(0, (int)tasks["omitted"]!);
        Assert.Single(tasks["tasks"]!.AsArray());
        var firstPage = await http.GetFromJsonAsync<JsonObject>("api/sessions/chat/files");
        var change = Assert.Single(firstPage!["changed"]!["items"]!.AsArray());
        Assert.Equal("/main/docs/copied.pdf", (string?)change!["path"]);
        Assert.Equal("@agent", (string?)change["nodeId"]);
        var memory = Assert.Single(firstPage!["memory"]!["items"]!.AsArray());
        Assert.Equal("/main/memory/report.txt", (string?)memory!["fullPath"]);
        Assert.Equal("@agent", (string?)memory["nodeId"]);
        var panel = await http.GetFromJsonAsync<JsonObject>("api/sessions/chat/files?group=sent&offset=1&limit=20");
        Assert.False((bool)panel!["sent"]!["more"]!);
        Assert.Equal(3, panel["sent"]!["items"]!.AsArray().Count);
        Assert.All(panel["sent"]!["items"]!.AsArray(), item => Assert.Equal("@agent", (string?)item!["nodeId"]));
        // Unsigned administrator downloads and previews: the physical route's rules.
        foreach (var mediaUrl in new[]
        {
            Resource("clip", extra: "&preview=1"),
            "api/vscode-web/fs/read-file?inline=1&agentFiles=" + Uri.EscapeDataString("/main/" + PathOf("clip")),
        })
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, mediaUrl);
            request.Headers.Range = new(1, 2);
            using var partial = await http.SendAsync(request);
            Assert.Equal(HttpStatusCode.PartialContent, partial.StatusCode);
            Assert.Equal("video/webm", partial.Content.Headers.ContentType!.MediaType);
            Assert.Equal("bytes 1-2/4", partial.Content.Headers.ContentRange!.ToString());
            Assert.Equal(new byte[] { 2, 3 }, await partial.Content.ReadAsByteArrayAsync());
        }
        using (var pdf = await http.GetAsync(Resource("report", extra: "&filename=report.pdf")))
        {
            Assert.Equal(HttpStatusCode.OK, pdf.StatusCode);
            Assert.Equal(report, await pdf.Content.ReadAsByteArrayAsync());
            Assert.Equal("application/octet-stream", pdf.Content.Headers.ContentType!.MediaType);
            Assert.Equal("attachment", pdf.Content.Headers.ContentDisposition!.DispositionType);
            Assert.Equal("report.pdf", pdf.Content.Headers.ContentDisposition.FileNameStar ?? pdf.Content.Headers.ContentDisposition.FileName);
            Assert.Equal("nosniff", string.Join(",", pdf.Headers.GetValues("X-Content-Type-Options")));
            Assert.True(pdf.Headers.CacheControl is { Private: true, NoCache: true });
        }
        using (var preview = await http.GetAsync(Resource("chart", extra: "&preview=1&filename=chart.png")))
        {
            Assert.Equal(Png, await preview.Content.ReadAsByteArrayAsync());
            Assert.Equal("image/png", preview.Content.Headers.ContentType!.MediaType);
            Assert.Equal("inline", preview.Content.Headers.ContentDisposition!.DispositionType);
        }
        using (var active = await http.GetAsync(Resource("vector", extra: "&preview=1")))
        {
            Assert.Equal(svg, await active.Content.ReadAsByteArrayAsync());
            Assert.Equal("application/octet-stream", active.Content.Headers.ContentType!.MediaType);
            Assert.Equal("attachment", active.Content.Headers.ContentDisposition!.DispositionType);
        }
        using (var head = await http.SendAsync(new HttpRequestMessage(HttpMethod.Head, Resource("report"))))
        {
            Assert.Equal(HttpStatusCode.OK, head.StatusCode);
            Assert.Equal(report.Length, head.Content.Headers.ContentLength);
            Assert.Equal("attachment", head.Content.Headers.ContentDisposition!.DispositionType);
            Assert.Empty(await head.Content.ReadAsByteArrayAsync());
        }
        using (var missing = await http.GetAsync("api/agents/main/files?path=.temp/sent-files/webui/absent.pdf"))
            Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        using (var directory = await http.GetAsync("api/agents/main/files?path=.temp/sent-files"))
            Assert.Equal(HttpStatusCode.BadRequest, directory.StatusCode);
        using (var traversal = await http.GetAsync("api/agents/main/files?path=../main/memory/MEMORY.md"))
            Assert.Equal(HttpStatusCode.BadRequest, traversal.StatusCode);
        using (var unknown = await http.GetAsync(Resource("report", agent: "nobody")))
            Assert.Equal(HttpStatusCode.NotFound, unknown.StatusCode);
        // The physical routes stay unregistered without master.
        using (var physical = await http.PostAsJsonAsync("api/download/sign", new { path = "/etc/hostname" }))
            Assert.Equal(HttpStatusCode.NotFound, physical.StatusCode);

        // Signed: issued to the administrator, then usable without credentials, bound to the
        // Agent, the path and the options.
        using var anonymous = Client(edge, null);
        using (var refused = await anonymous.GetAsync(Resource("report")))
            Assert.Equal(HttpStatusCode.Unauthorized, refused.StatusCode);
        using (var absent = await http.PostAsJsonAsync("api/agents/main/files/download", new { path = ".temp/sent-files/webui/absent.pdf" }))
            Assert.Equal(HttpStatusCode.NotFound, absent.StatusCode);
        using var issued = await http.PostAsJsonAsync(
            "api/agents/main/files/download",
            new { path = PathOf("report"), filename = "report.pdf" }
        );
        Assert.Equal(HttpStatusCode.OK, issued.StatusCode);
        Assert.Equal("no-store", issued.Headers.CacheControl!.ToString());
        var grant = (await issued.Content.ReadFromJsonAsync<JsonObject>())!;
        var url = (string)grant["url"]!;
        Assert.StartsWith("files?", url);
        var signed = "api/agents/main/" + url;
        using (var download = await anonymous.GetAsync(signed))
        {
            Assert.Equal(HttpStatusCode.OK, download.StatusCode);
            Assert.Equal(report, await download.Content.ReadAsByteArrayAsync());
            Assert.Equal("attachment", download.Content.Headers.ContentDisposition!.DispositionType);
        }
        using (var head = await anonymous.SendAsync(new HttpRequestMessage(HttpMethod.Head, signed)))
            Assert.Equal(HttpStatusCode.OK, head.StatusCode);
        foreach (var moved in new[]
        {
            "api/agents/reader/" + url,
            signed.Replace(Uri.EscapeDataString(PathOf("report")), Uri.EscapeDataString(PathOf("chart")), StringComparison.Ordinal),
            signed + "&preview=1",
        })
            using (var denied = await anonymous.GetAsync(moved))
                Assert.Equal(HttpStatusCode.Unauthorized, denied.StatusCode);
        using (var issuance = await anonymous.PostAsJsonAsync("api/agents/main/files/download", new { path = PathOf("report") }))
            Assert.Equal(HttpStatusCode.Unauthorized, issuance.StatusCode);

        // The original WebUI: cards, a reload, and a native signed download.
        if (HostedBrowserLauncher.Chromium is { } chromium && BrowserHost.FindNode() is { } node
            && Environment.GetEnvironmentVariable("FOXWARM_REPO_ROOT") is { Length: > 0 } repository)
        {
            var downloads = Directory.CreateDirectory(Path.Combine(temp.Path, "downloads")).FullName;
            var evidence = Environment.GetEnvironmentVariable("FOXWARM_TEST_EVIDENCE_DIR") ?? temp.Path;
            var input = Path.Combine(temp.Path, "browser.json");
            await File.WriteAllTextAsync(input, new JsonObject
            {
                ["chromium"] = chromium,
                ["profile"] = Path.Combine(temp.Path, "profile"),
                ["host"] = Slug + ".test",
                ["origin"] = $"http://{Slug}.test:{frontPort}",
                ["token"] = token,
                ["session"] = "chat",
                ["expected"] = 4,
                ["downloads"] = downloads,
                ["download"] = "report.pdf",
                ["screenshot"] = Path.Combine(evidence, "hosted-reply-files"),
            }.ToJsonString());
            var browser = await RunAsync(
                node,
                Path.Combine(repository, "dotnet", "Foxwarm.Tests", "Hosted", "Fixtures", "hosted-reply-files.browser.mjs"),
                input
            );
            await File.WriteAllTextAsync(Path.Combine(evidence, "hosted-reply-files.json"), browser.ToJsonString());
            var ids = receipts.Values.Select(receipt => (string)receipt["deliveryId"]!).Order().ToArray();
            foreach (var view in new[] { "before", "after" })
            {
                var tiles = browser[view]!.AsArray().Select(tile => tile!.AsObject()).ToArray();
                Assert.Equal(ids, tiles.Select(tile => (string)tile["id"]!).Order().ToArray());
                Assert.Contains(tiles, tile => (string?)tile["label"] == "Preview chart.png" && tile["thumbnail"]!.AsArray().Any(width => (int)width! > 0));
                Assert.Contains(tiles, tile => (string?)tile["label"] == "View vector.svg");
            }
            Assert.Equal(report, Convert.FromBase64String((string)browser["downloaded"]!));
            Assert.Empty(browser["errors"]!.AsArray());
            var requests = browser["downloadRequests"]!.AsArray().Select(request => request!.AsObject()).ToArray();
            Assert.Contains(requests, request => (string?)request["method"] == "POST" && (string?)request["path"] == "/api/agents/main/files/download");
            Assert.Contains(requests, request => request["download"] is not null && (string?)request["path"] == "/api/agents/main/files" && (bool)request["signed"]!);
        }

        // A scoped WebUI identity has no access to Agent files, as it has none to physical paths.
        const string scoped = "synthetic-scoped-file-access";
        using (var access = await http.PostAsJsonAsync(
            "api/setup/config",
            new { yaml = $"access: {{identities: {{viewer: {{token: {scoped}, surfaces: {{webui: {{sessions: [chat]}}}}}}}}}}\n" }
        ))
            Assert.True(access.IsSuccessStatusCode, await access.Content.ReadAsStringAsync());
        using var viewer = Client(edge, scoped);
        using (var history2 = await viewer.GetAsync("api/sessions/chat/history"))
            Assert.Equal(HttpStatusCode.OK, history2.StatusCode);
        using (var file = await viewer.GetAsync(Resource("report")))
            Assert.Equal(HttpStatusCode.Forbidden, file.StatusCode);
        using (var issuance = await viewer.PostAsJsonAsync("api/agents/main/files/download", new { path = PathOf("report") }))
            Assert.Equal(HttpStatusCode.Forbidden, issuance.StatusCode);
        using (var capability = await viewer.GetAsync(signed))
            Assert.Equal(HttpStatusCode.OK, capability.StatusCode);
    }

    private static HttpClient Client(ReplicaProcessHarness.Replica edge, string? token)
    {
        var http = new HttpClient(new SocketsHttpHandler { UseProxy = false, UseCookies = false })
        {
            BaseAddress = new Uri($"http://127.0.0.1:{edge.FrontPort}/"),
            Timeout = TimeSpan.FromSeconds(30),
        };
        http.DefaultRequestHeaders.Host = $"{Slug}.test:{edge.FrontPort}";
        if (token is not null)
            http.DefaultRequestHeaders.Authorization = new("Bearer", token);
        return http;
    }

    private static async Task<JsonObject> RunAsync(string node, string script, string input)
    {
        var info = new ProcessStartInfo(node)
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            WorkingDirectory = Path.GetDirectoryName(script)!,
        };
        info.ArgumentList.Add(script);
        info.ArgumentList.Add(input);
        using var process = Process.Start(info)!;
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(150));
        await process.WaitForExitAsync(limit.Token);
        Assert.True(process.ExitCode == 0, await error + await output);
        return JsonNode.Parse((await output).Trim().Split('\n')[^1])!.AsObject();
    }
}
