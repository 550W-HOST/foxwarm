using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class WebUiDownloadTests
{
    internal sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal const string Token = "synthetic-download-contract";
        internal SessionManager Manager = null!;
        internal HttpServer Server = null!;
        private Foxwarm.Terminal.TerminalRegistry terminals = null!;
        internal HttpClient Admin = null!;
        internal HttpClient Native = null!;
        internal string Work => Path.Combine(Temp.Path, "work");

        internal static async Task<Fixture> Create(Action<Fixture>? configure = null)
        {
            var f = new Fixture();
            var data = Path.Combine(f.Temp.Path, "data");
            Directory.CreateDirectory(f.Work);
            var options = new ResponsesClientOptions(
                new Uri("http://127.0.0.1:1"),
                "wire",
                "a",
                "",
                "",
                713
            );
            f.Manager = new(data, f.Work, options, HostModels.ForTest(options));
            await f.Manager.LoadAsync();
            f.terminals = new(data, CancellationToken.None);
            var address = new PublicWebAddress(
                "http://127.0.0.1:0",
                new PathString("/nested/app"),
                "/nested/app/",
                false
            );
            f.Server = new([], 0, Token, null, f.Manager, f.terminals, address, true);
            var runtime = new SessionRuntime(f.Manager);
            new WebUIChannel(
                f.Manager,
                runtime,
                new MessageRouter(runtime),
                f.terminals,
                f.Server.Downloads
            ).Register(f.Server.App);
            configure?.Invoke(f);
            await f.Server.App.StartAsync();
            var root = new Uri(f.Server.App.Urls.Single() + "/nested/app/");
            f.Admin = new(new HttpClientHandler { UseCookies = false, AllowAutoRedirect = false })
            {
                BaseAddress = root,
            };
            f.Admin.DefaultRequestHeaders.Authorization = new("Bearer", Token);
            f.Native = new(new HttpClientHandler { UseCookies = false, AllowAutoRedirect = false })
            {
                BaseAddress = root,
            };
            return f;
        }

        internal async Task<JsonObject> Sign(string route, object options)
        {
            var response = await Admin.PostAsJsonAsync(route, options);
            Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
            Assert.Equal("no-store", response.Headers.CacheControl!.ToString());
            return (await response.Content.ReadFromJsonAsync<JsonObject>())!;
        }

        public async ValueTask DisposeAsync()
        {
            Admin.Dispose();
            Native.Dispose();
            await Server.App.StopAsync();
            await Server.App.DisposeAsync();
            await terminals.DisposeAsync();
            await Manager.DisposeAsync();
            Temp.Dispose();
        }
    }

    [Fact]
    public async Task Native_path_GET_HEAD_uses_resource_gate_with_prefix_names_preview_and_credentials_OR_signature()
    {
        await using var f = await Fixture.Create();
        var path = Path.Combine(f.Work, "picture🦊.png");
        await File.WriteAllBytesAsync(path, [1, 2, 3, 4]);
        var issued = await f.Sign(
            "api/download/sign",
            new
            {
                path,
                filename = "../original\r\n.png",
                preview = "1",
            }
        );
        var url = issued["url"]!.GetValue<string>();
        Assert.StartsWith("download?", url);
        Assert.InRange(
            issued["expiresAt"]!.GetValue<long>() - DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
            895,
            900
        );
        var response = await f.Native.GetAsync(url);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(new byte[] { 1, 2, 3, 4 }, await response.Content.ReadAsByteArrayAsync());
        Assert.Equal("image/png", response.Content.Headers.ContentType!.MediaType);
        Assert.Equal("inline", response.Content.Headers.ContentDisposition!.DispositionType);
        Assert.Contains(
            ".._original__.png",
            response.Content.Headers.ContentDisposition.ToString()
        );
        Assert.Equal("nosniff", response.Headers.GetValues("X-Content-Type-Options").Single());
        var head = await f.Native.SendAsync(new(HttpMethod.Head, url));
        Assert.Equal(HttpStatusCode.OK, head.StatusCode);
        Assert.Equal(4, head.Content.Headers.ContentLength);
        Assert.Empty(await head.Content.ReadAsByteArrayAsync());
        foreach (
            var bad in new[]
            {
                url.Replace("preview=1", "preview=0"),
                url + "&filename=other",
                url.Replace("expires=", "expires=1"),
                url.Replace("signature=", "signature=0"),
            }
        )
        {
            Assert.Equal(HttpStatusCode.Unauthorized, (await f.Native.GetAsync(bad)).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await f.Admin.GetAsync(bad)).StatusCode);
        }
        using var cookie = new HttpRequestMessage(HttpMethod.Get, url + "&signature=invalid");
        cookie.Headers.Add("Cookie", "foxwarm_token=" + Fixture.Token);
        Assert.Equal(HttpStatusCode.OK, (await f.Native.SendAsync(cookie)).StatusCode);
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await f.Native.PostAsJsonAsync("api/download/sign", new { path })).StatusCode
        );
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await f.Native.GetAsync("api/sessions?" + url.Split('?')[1])).StatusCode
        );
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await f.Native.PostAsJsonAsync(url, new { })).StatusCode
        );
        Assert.Equal(
            HttpStatusCode.BadRequest,
            (
                await f.Admin.PostAsJsonAsync("api/download/sign", new { path = "relative" })
            ).StatusCode
        );
        Assert.Equal(
            HttpStatusCode.NotFound,
            (
                await f.Admin.PostAsJsonAsync("api/download/sign", new { path = path + "absent" })
            ).StatusCode
        );
        foreach (var extension in new[] { ".svg", ".html", ".unknown" })
        {
            var active = Path.Combine(f.Work, "unsafe" + extension);
            await File.WriteAllTextAsync(active, "<script>active</script>");
            var grant = await f.Sign("api/download/sign", new { path = active, preview = "1" });
            var file = await f.Native.GetAsync(grant["url"]!.GetValue<string>());
            Assert.Equal("application/octet-stream", file.Content.Headers.ContentType!.MediaType);
            Assert.Equal("attachment", file.Content.Headers.ContentDisposition!.DispositionType);
        }
    }

    [Fact]
    public void Agent_file_grants_bind_the_Agent_and_store_path_in_their_own_namespace()
    {
        long clock = 1700000000;
        var signer = new WebUiDownloadSignatures("tenant-key", () => clock);
        const string path = ".temp/sent-files/webui/report.pdf";
        var issued = signer.Issue("agent-file", path, new JsonObject { ["filename"] = "report.pdf" }, "main");
        var query = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(issued.Query);
        Assert.Equal(path, query["path"]);
        var parsed = new QueryCollection(query);
        Assert.True(signer.Verify("agent-file", path, parsed, "main"));
        Assert.False(signer.Verify("agent-file", path, parsed, "reader"));
        Assert.False(signer.Verify("agent-file", path, parsed));
        Assert.False(signer.Verify("agent-file", ".temp/sent-files/webui/other.pdf", parsed, "main"));
        // Neither a path grant nor a Session blob grant with the same values.
        Assert.False(signer.Verify("path", path, parsed));
        Assert.False(signer.Verify("blob", path, parsed, "main"));
        var physical = new QueryCollection(
            Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(
                signer.Issue("path", path, new JsonObject { ["filename"] = "report.pdf" }).Query
            )
        );
        Assert.False(signer.Verify("agent-file", path, physical, "main"));
        clock = issued.ExpiresAt;
        Assert.False(signer.Verify("agent-file", path, parsed, "main"));
    }

    [Fact]
    public async Task Path_download_serves_byte_ranges_and_inline_media_previews()
    {
        await using var f = await Fixture.Create();
        var bytes = Enumerable.Range(0, 4096).Select(index => (byte)(index * 7)).ToArray();
        var clip = Path.Combine(f.Work, "clip.webm");
        await File.WriteAllBytesAsync(clip, bytes);
        var url = "download" + QueryString.Create("path", clip).Add("preview", "1");

        using var range = new HttpRequestMessage(HttpMethod.Get, url);
        range.Headers.Add("Range", "bytes=1000-1999");
        using var partial = await f.Admin.SendAsync(range);
        Assert.Equal(HttpStatusCode.PartialContent, partial.StatusCode);
        Assert.Equal("bytes", partial.Headers.AcceptRanges.Single());
        Assert.Equal("bytes 1000-1999/4096", partial.Content.Headers.ContentRange!.ToString());
        Assert.Equal(bytes[1000..2000], await partial.Content.ReadAsByteArrayAsync());
        Assert.Equal("video/webm", partial.Content.Headers.ContentType!.MediaType);
        Assert.Equal("inline", partial.Content.Headers.ContentDisposition!.DispositionType);
        Assert.Equal("nosniff", partial.Headers.GetValues("X-Content-Type-Options").Single());

        // A signed download takes ranges too.
        var grant = await f.Sign("api/download/sign", new { path = clip });
        using var signedRange = new HttpRequestMessage(
            HttpMethod.Get,
            grant["url"]!.GetValue<string>()
        );
        signedRange.Headers.Add("Range", "bytes=4000-");
        using var signedPartial = await f.Native.SendAsync(signedRange);
        Assert.Equal(HttpStatusCode.PartialContent, signedPartial.StatusCode);
        Assert.Equal(bytes[4000..], await signedPartial.Content.ReadAsByteArrayAsync());
        Assert.Equal(
            "application/octet-stream",
            signedPartial.Content.Headers.ContentType!.MediaType
        );
        Assert.Equal(
            "attachment",
            signedPartial.Content.Headers.ContentDisposition!.DispositionType
        );

        foreach (
            var (name, type) in new[]
            {
                ("a.mp4", "video/mp4"),
                ("a.m4v", "video/mp4"),
                ("a.mov", "video/quicktime"),
                ("a.mp3", "audio/mpeg"),
                ("a.m4a", "audio/mp4"),
                ("a.opus", "audio/ogg"),
                ("a.flac", "audio/flac"),
                ("a.wav", "audio/wav"),
            }
        )
        {
            var path = Path.Combine(f.Work, name);
            await File.WriteAllBytesAsync(path, [0, 1, 2]);
            using var preview = await f.Admin.GetAsync(
                "download" + QueryString.Create("path", path).Add("preview", "1")
            );
            Assert.Equal(type, preview.Content.Headers.ContentType!.MediaType);
            Assert.Equal("inline", preview.Content.Headers.ContentDisposition!.DispositionType);
        }
    }
}
