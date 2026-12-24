using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class CodeRoutesTests
{
    private sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal SessionManager Manager = null!;
        internal HttpServer Server = null!;
        internal HttpClient Client = null!;
        internal Foxwarm.Terminal.TerminalRegistry Terminals = null!;
        internal string Data => Path.Combine(Temp.Path, "data literal%20 space 雪");
        internal string Work => Path.Combine(Temp.Path, "work");

        internal static async Task<Fixture> Create(bool withMember = false)
        {
            var f = new Fixture();
            Directory.CreateDirectory(f.Data);
            Directory.CreateDirectory(f.Work);
            var resources = Directory.CreateDirectory(Path.Combine(f.Temp.Path, "resources"));
            if (withMember)
            {
                Directory.CreateDirectory(Path.Combine(f.Data, "state"));
                await File.WriteAllTextAsync(Path.Combine(f.Data, "state", "models.yaml"), """
                    {"default":"local","providers":{"local":{"providerType":"openai-responses","baseUrl":"http://127.0.0.1:1","models":["local"]}}}
                    """);
                await File.WriteAllTextAsync(Path.Combine(f.Data, "state", "config.yaml"), """
                    access:
                      identities:
                        member:
                          token: fixture-member-token
                          surfaces:
                            webui: {role: member, agents: [main]}
                    """);
            }
            var config = new ModelConfiguration(
                HostPaths.ForDataRoot(f.Data, resourceRoot: resources.FullName)
            );
            var options = new ResponsesClientOptions(
                new Uri("http://127.0.0.1:1"),
                "local",
                "fixture",
                "",
                "",
                1000
            );
            f.Manager = new(f.Data, f.Work, options, config.Models);
            await f.Manager.LoadAsync();
            f.Terminals = new(f.Data, CancellationToken.None);
            f.Server = new([], 0, "fixture-code-token", null, f.Manager, f.Terminals);
            await f.Server.App.StartAsync();
            f.Client = new HttpClient
            {
                BaseAddress = new Uri(f.Server.App.Urls.Single()),
                Timeout = TimeSpan.FromSeconds(60),
            };
            f.Client.DefaultRequestHeaders.ExpectContinue = true;
            f.Client.DefaultRequestHeaders.Authorization = new("Bearer", "fixture-code-token");
            return f;
        }

        internal string Fs(string operation, string path) =>
            "/api/vscode-web/fs/" + operation + "?path=" + Uri.EscapeDataString(path);

        internal async Task<JsonObject> Json(HttpResponseMessage response)
        {
            Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
            return JsonNode.Parse(await response.Content.ReadAsStringAsync())!.AsObject();
        }

        public async ValueTask DisposeAsync()
        {
            Client.Dispose();
            await Server.App.StopAsync();
            await Server.App.DisposeAsync();
            await Terminals.DisposeAsync();
            await Manager.DisposeAsync();
            Temp.Dispose();
        }
    }

    [Fact]
    public async Task Member_launch_probe_requires_installed_Code_but_preserves_terminal_access()
    {
        await using var f = await Fixture.Create(withMember: true);
        var session = await f.Manager.CreateNamedAsync("main", "work", null, null);
        f.Client.DefaultRequestHeaders.Authorization = new("Bearer", "fixture-member-token");
        var launch = await f.Json(await f.Client.GetAsync($"/api/sessions/{Uri.EscapeDataString(session.Id)}/node-access"));
        Assert.Equal("master", launch["nodeId"]?.ToString());
        Assert.False(launch["code"]!.GetValue<bool>());
        Assert.Equal(Foxwarm.Terminal.TerminalRegistry.IsSupported, launch["terminal"]!.GetValue<bool>());
    }

    [Fact]
    public async Task Auth_origin_no_fake_remote_or_PTY_and_missing_asset_truth()
    {
        await using var f = await Fixture.Create();
        var file = Path.Combine(f.Work, "auth.bin");
        await File.WriteAllTextAsync(file, "untouched");
        using var anonymous = new HttpClient { BaseAddress = f.Client.BaseAddress };
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await anonymous.GetAsync(f.Fs("read-file", file))).StatusCode
        );
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await anonymous.GetAsync("/vscode-web/static/out/nls.messages.js")).StatusCode
        );
        using var hostile = new HttpRequestMessage(
            HttpMethod.Put,
            f.Fs("write-file", file) + "&overwrite=1"
        )
        {
            Content = new ByteArrayContent([1]),
        };
        hostile.Headers.Add("Origin", "http://foreign.invalid");
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.SendAsync(hostile)).StatusCode);
        Assert.Equal("untouched", await File.ReadAllTextAsync(file));
        var remote = await f.Client.GetAsync(f.Fs("read-file", file) + "&nodeId=future");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, remote.StatusCode);
        Assert.Equal(
            "NodeUnavailable",
            JsonNode.Parse(await remote.Content.ReadAsStringAsync())!["code"]!.ToString()
        );
        var nodes = await f.Json(await f.Client.GetAsync("/api/nodes"));
        var services = nodes["nodes"]![0]!["services"]!.AsObject();
        Assert.Equal(1, services["vscode-fs"]!.GetValue<int>());
        Assert.Equal(2, services["vscode-git"]!.GetValue<int>());
        Assert.Equal(
            Foxwarm.Terminal.TerminalRegistry.IsSupported,
            services.ContainsKey("vscode-pty")
        );
        var missing = await f.Client.GetAsync("/vscode-web/");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, missing.StatusCode);
        Assert.Contains("no-store", missing.Headers.CacheControl!.ToString());
        // The page is outside the WebUI bundle: it carries both languages and picks one itself.
        var placeholder = await missing.Content.ReadAsStringAsync();
        Assert.Contains(
            "<span lang=\"en\">Code is not installed</span><span lang=\"zh-CN\">Code 未安装</span>",
            placeholder
        );
        Assert.Contains("foxwarm_locale_v1", placeholder);
        Assert.Equal(
            HttpStatusCode.NotFound,
            (await f.Client.GetAsync("/vscode-web/static/missing.js")).StatusCode
        );
    }

    [Fact]
    public async Task Inline_read_serves_a_sandboxed_document_typed_by_extension()
    {
        await using var f = await Fixture.Create();
        var html = Path.Combine(f.Work, "report.html");
        await File.WriteAllTextAsync(html, "<script>document.title='x'</script>");
        var pdf = Path.Combine(f.Work, "paper.pdf");
        await File.WriteAllTextAsync(pdf, "%PDF-1.4");
        var fakePdf = Path.Combine(f.Work, "fake.pdf");
        await File.WriteAllTextAsync(fakePdf, "<h1>not a pdf</h1>");
        var notes = Path.Combine(f.Work, "notes.unknownext");
        await File.WriteAllTextAsync(notes, "plain words");
        var binary = Path.Combine(f.Work, "data.bin");
        await File.WriteAllBytesAsync(binary, [1, 0, 2, 3]);
        using var anonymous = new HttpClient { BaseAddress = f.Client.BaseAddress };
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await anonymous.GetAsync(f.Fs("read-file", html) + "&inline=1")).StatusCode
        );

        async Task<HttpResponseMessage> Inline(string path)
        {
            var response = await f.Client.GetAsync(f.Fs("read-file", path) + "&inline=1");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("nosniff", response.Headers.GetValues("X-Content-Type-Options").Single());
            return response;
        }

        using var page = await Inline(html);
        Assert.Equal("text/html", page.Content.Headers.ContentType!.MediaType);
        Assert.Equal("inline", page.Content.Headers.ContentDisposition!.DispositionType);
        Assert.StartsWith("sandbox", page.Headers.GetValues("Content-Security-Policy").Single());
        Assert.DoesNotContain(
            "allow-same-origin",
            page.Headers.GetValues("Content-Security-Policy").Single()
        );
        using var document = await Inline(pdf);
        Assert.Equal("application/pdf", document.Content.Headers.ContentType!.MediaType);
        Assert.False(document.Headers.Contains("Content-Security-Policy"));
        using var fake = await Inline(fakePdf);
        Assert.Equal("application/octet-stream", fake.Content.Headers.ContentType!.MediaType);
        Assert.Equal("attachment", fake.Content.Headers.ContentDisposition!.DispositionType);
        Assert.StartsWith("sandbox", fake.Headers.GetValues("Content-Security-Policy").Single());
        using var text = await Inline(notes);
        Assert.Equal("text/plain", text.Content.Headers.ContentType!.MediaType);
        Assert.Equal("inline", text.Content.Headers.ContentDisposition!.DispositionType);
        using var other = await Inline(binary);
        Assert.Equal("application/octet-stream", other.Content.Headers.ContentType!.MediaType);
        Assert.Equal("attachment", other.Content.Headers.ContentDisposition!.DispositionType);
        Assert.Equal([1, 0, 2, 3], await other.Content.ReadAsByteArrayAsync());
        using var plain = await f.Client.GetAsync(f.Fs("read-file", html));
        Assert.Equal("application/octet-stream", plain.Content.Headers.ContentType!.MediaType);
        Assert.Null(plain.Content.Headers.ContentDisposition);
    }

    [Fact]
    public async Task Read_serves_byte_ranges_for_media_players()
    {
        await using var f = await Fixture.Create();
        var clip = Path.Combine(f.Work, "clip.mov");
        var bytes = Enumerable.Range(0, 1000).Select(index => (byte)index).ToArray();
        await File.WriteAllBytesAsync(clip, bytes);

        async Task<HttpResponseMessage> Read(string query, string? range)
        {
            using var request = new HttpRequestMessage(
                HttpMethod.Get,
                f.Fs("read-file", clip) + query
            );
            if (range is not null)
                request.Headers.Add("Range", range);
            return await f.Client.SendAsync(request);
        }

        using var whole = await Read("&inline=1", null);
        Assert.Equal(HttpStatusCode.OK, whole.StatusCode);
        Assert.Equal("bytes", whole.Headers.AcceptRanges.Single());
        Assert.Equal("video/quicktime", whole.Content.Headers.ContentType!.MediaType);
        Assert.Equal(1000, whole.Content.Headers.ContentLength);

        using var middle = await Read("&inline=1", "bytes=100-199");
        Assert.Equal(HttpStatusCode.PartialContent, middle.StatusCode);
        Assert.Equal("bytes 100-199/1000", middle.Content.Headers.ContentRange!.ToString());
        Assert.Equal(bytes[100..200], await middle.Content.ReadAsByteArrayAsync());
        Assert.Equal("video/quicktime", middle.Content.Headers.ContentType!.MediaType);
        Assert.Equal("inline", middle.Content.Headers.ContentDisposition!.DispositionType);
        Assert.Equal("no-store", middle.Headers.CacheControl!.ToString());

        using var tail = await Read("", "bytes=-10");
        Assert.Equal(HttpStatusCode.PartialContent, tail.StatusCode);
        Assert.Equal(bytes[990..], await tail.Content.ReadAsByteArrayAsync());
        Assert.Equal("application/octet-stream", tail.Content.Headers.ContentType!.MediaType);

        using var outside = await Read("&inline=1", "bytes=5000-");
        Assert.Equal(HttpStatusCode.RequestedRangeNotSatisfiable, outside.StatusCode);
        Assert.Equal("bytes */1000", outside.Content.Headers.ContentRange!.ToString());
    }
}
