using System.Buffers.Binary;
using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Content-hashed bundler output is immutable; the HTML, unhashed files and missing files keep
// their revalidating or uncached policy. Covers loose and packed WebUI resources and Code.
public sealed class HttpAssetCacheTests
{
    private const string Immutable = "public, max-age=31536000, immutable";
    private const string Hashed = "assets/App-D11Jecom.js";
    private const string Unhashed = "assets/fixture.js";

    private sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal SessionManager Manager = null!;
        internal HttpServer Server = null!;
        internal Foxwarm.Terminal.TerminalRegistry Terminals = null!;
        internal HttpClient Client = null!;
        internal string Resources => Path.Combine(Temp.Path, "resources");

        internal static async Task<Fixture> Create(Action<string> prepareResources)
        {
            var f = new Fixture();
            var data = Path.Combine(f.Temp.Path, "data");
            var work = Path.Combine(f.Temp.Path, "work");
            Directory.CreateDirectory(data);
            Directory.CreateDirectory(work);
            Directory.CreateDirectory(f.Resources);
            prepareResources(f.Resources);
            var config = new ModelConfiguration(
                HostPaths.ForDataRoot(data, resourceRoot: f.Resources)
            );
            var options = new ResponsesClientOptions(
                new Uri("http://127.0.0.1:1"),
                "local",
                "fixture",
                "",
                "",
                1000
            );
            f.Manager = new(data, work, options, config.Models);
            await f.Manager.LoadAsync();
            f.Terminals = new(data, CancellationToken.None);
            f.Server = new(
                [],
                0,
                "fixture-cache-token",
                Path.Combine(f.Resources, "webui-dist"),
                f.Manager,
                f.Terminals,
                webUiEnabled: true
            );
            await f.Server.App.StartAsync();
            f.Client = new HttpClient(new HttpClientHandler { UseCookies = false })
            {
                BaseAddress = new Uri(f.Server.App.Urls.Single()),
            };
            f.Client.DefaultRequestHeaders.Authorization = new("Bearer", "fixture-cache-token");
            return f;
        }

        internal async Task<HttpResponseMessage> Get(string path, string? etag = null)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, path);
            request.Headers.Add("Accept-Encoding", "br");
            if (etag is not null)
                request.Headers.TryAddWithoutValidation("If-None-Match", etag);
            return await Client.SendAsync(request);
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

    private static string? CacheControl(HttpResponseMessage response) =>
        response.Headers.NonValidated.TryGetValues("Cache-Control", out var values)
            ? values.ToString()
            : null;

    private static readonly Dictionary<string, string> Dist = new()
    {
        ["index.html"] = "<html><head></head><body><div id=\"root\"></div></body></html>",
        [Hashed] = string.Concat(Enumerable.Repeat("export const app = 'hashed';\n", 200)),
        [Unhashed] = "export const fixture = true;",
        ["favicon.svg"] = "<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
    };

    private static void Loose(string resources)
    {
        foreach (var (name, text) in Dist)
        {
            var path = Path.Combine(resources, "webui-dist", name);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, text);
        }
    }

    // A minimal FWASSET1 pack; the hashed chunk is stored Brotli-encoded as release packs do.
    private static void Packed(string resources)
    {
        var entries = new JsonObject();
        using var payload = new MemoryStream();
        foreach (var (name, text) in Dist)
        {
            var original = Encoding.UTF8.GetBytes(text);
            var brotli = name == Hashed;
            var stored = original;
            if (brotli)
            {
                using var compressed = new MemoryStream();
                using (var encoder = new BrotliStream(compressed, CompressionLevel.Optimal, true))
                    encoder.Write(original);
                stored = compressed.ToArray();
            }
            var entry = new JsonObject
            {
                ["offset"] = payload.Length,
                ["length"] = stored.Length,
                ["originalLength"] = original.Length,
                ["sha256"] = Convert.ToHexStringLower(SHA256.HashData(original)),
                ["contentType"] =
                    name.EndsWith(".js") ? "text/javascript"
                    : name.EndsWith(".svg") ? "image/svg+xml"
                    : "text/html",
            };
            if (brotli)
                entry["encoding"] = "br";
            entries["webui-dist/" + name] = entry;
            payload.Write(stored);
        }
        var index = Encoding.UTF8.GetBytes(new JsonObject { ["entries"] = entries }.ToJsonString());
        using var file = File.Create(Path.Combine(resources, "foxwarm.assets"));
        file.Write("FWASSET1"u8);
        Span<byte> length = stackalloc byte[8];
        BinaryPrimitives.WriteUInt64LittleEndian(length, (ulong)index.Length);
        file.Write(length);
        file.Write(index);
        file.Write(payload.ToArray());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Hashed_WebUI_assets_are_immutable_and_the_rest_keep_their_policy(bool packed)
    {
        await using var f = await Fixture.Create(packed ? Packed : Loose);

        using var hashed = await f.Get("/" + Hashed);
        Assert.Equal(HttpStatusCode.OK, hashed.StatusCode);
        Assert.Equal(Immutable, CacheControl(hashed));
        if (packed)
            Assert.Equal("br", Assert.Single(hashed.Content.Headers.ContentEncoding));
        // A conditional request still answers 304 and renews the same lifetime.
        using var revalidated = await f.Get("/" + Hashed, hashed.Headers.ETag!.ToString());
        Assert.Equal(HttpStatusCode.NotModified, revalidated.StatusCode);
        Assert.Equal(Immutable, CacheControl(revalidated));

        if (!packed)
        {
            // Raw entries support Range; an unsatisfiable range is not cacheable for a year.
            using var range = new HttpRequestMessage(HttpMethod.Get, "/" + Hashed);
            range.Headers.Range = new(1_000_000, null);
            using var unsatisfiable = await f.Client.SendAsync(range);
            Assert.Equal(HttpStatusCode.RequestedRangeNotSatisfiable, unsatisfiable.StatusCode);
            Assert.Null(CacheControl(unsatisfiable));
            using var partial = new HttpRequestMessage(HttpMethod.Get, "/" + Hashed);
            partial.Headers.Range = new(0, 9);
            using var part = await f.Client.SendAsync(partial);
            Assert.Equal(HttpStatusCode.PartialContent, part.StatusCode);
            Assert.Equal(Immutable, CacheControl(part));
        }

        using var unhashed = await f.Get("/" + Unhashed);
        Assert.Equal(HttpStatusCode.OK, unhashed.StatusCode);
        Assert.Null(unhashed.Headers.CacheControl);
        Assert.NotNull(unhashed.Headers.ETag);

        using var html = await f.Get("/");
        Assert.Equal(HttpStatusCode.OK, html.StatusCode);
        Assert.True(html.Headers.CacheControl!.NoStore);

        using var icon = await f.Get("/favicon.svg");
        Assert.Equal(HttpStatusCode.OK, icon.StatusCode);
        Assert.Equal("private, no-cache", CacheControl(icon));

        // Not yet deployed, or wrong: a miss must not be cached for a year.
        using var missing = await f.Get("/assets/Missing-Ab12Cd34.js");
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.Null(missing.Headers.CacheControl);

        // Without a session the asset route answers with the sign-in page, uncached.
        using var anonymous = new HttpClient { BaseAddress = f.Client.BaseAddress };
        using var signIn = await anonymous.GetAsync("/" + Hashed);
        Assert.True(signIn.Headers.CacheControl!.NoStore);
    }

    [Fact]
    public async Task Code_extension_resources_are_immutable_only_when_content_hashed()
    {
        await using var f = await Fixture.Create(resources =>
        {
            Loose(resources);
            var dist = Path.Combine(resources, "packages", "vscode-web", "foxwarm-fs", "dist");
            Directory.CreateDirectory(dist);
            File.WriteAllText(Path.Combine(dist, "extension.js"), "module.exports = {};");
            File.WriteAllText(Path.Combine(dist, "chunk-R6TTN2K4.js"), "export {};");
        });
        using var hashed = await f.Get("/vscode-web/extensions/foxwarm-fs/dist/chunk-R6TTN2K4.js");
        Assert.Equal(HttpStatusCode.OK, hashed.StatusCode);
        Assert.Equal(Immutable, CacheControl(hashed));
        using var entry = await f.Get("/vscode-web/extensions/foxwarm-fs/dist/extension.js");
        Assert.Equal(HttpStatusCode.OK, entry.StatusCode);
        Assert.Null(entry.Headers.CacheControl);
    }

    [Theory]
    [InlineData("assets/App-D11Jecom.js", true)]
    [InlineData("assets/KaTeX_Caligraphic-Regular-Di6jR-x-.woff2", true)]
    [InlineData("assets/index-BigtD0mS.css", true)]
    [InlineData("assets/zh-CN-BDueZfxH.js", true)]
    [InlineData("markdown-preview-out/chunk-R6TTN2K4.js", true)]
    [InlineData("media/codicon-R6HEZFPR.ttf", true)]
    [InlineData("assets/fixture.js", false)]
    [InlineData("lib/addon-progress.js", false)]
    [InlineData("icons/kebab-vertical.svg", false)]
    [InlineData("out/vs/workbench/workbench.web.main.internal.js", false)]
    [InlineData("favicon-32x32.png", false)]
    [InlineData("assets/-Ab12Cd34.js", false)]
    public void Content_hash_detection_follows_bundler_names(string path, bool hashed) =>
        Assert.Equal(hashed, HttpAssets.ContentHashed(path));
}
