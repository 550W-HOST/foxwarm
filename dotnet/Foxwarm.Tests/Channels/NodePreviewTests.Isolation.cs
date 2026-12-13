using System.Net;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.Code;

namespace Foxwarm.Tests;

public sealed partial class NodePreviewTests
{
    [Fact]
    public async Task A_preview_host_is_never_a_credentialed_origin_of_the_installation()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var preview = await f.Create("master", f.Service.Port);
        var origin = ((string)preview["url"]!).TrimEnd('/');
        using var browser = f.Browser();

        // The negative CSRF case: a cookie-authenticated write and upgrade to the WebUI host
        // whose Origin is a preview host fail the cookie Origin check.
        foreach (var from in new[] { origin, $"http://unknown.{Domain}:{f.Port}", $"http://{Domain}:{f.Port}" })
        {
            using var write = new HttpRequestMessage(HttpMethod.Post, f.Origin + "/api/previews")
            {
                Content = JsonContent.Create(new JsonObject { ["node"] = "master", ["port"] = 1 }),
            };
            write.Headers.Add("Cookie", "foxwarm_token=" + Token);
            write.Headers.Add("Origin", from);
            using var refused = await browser.SendAsync(write);
            Assert.Equal(HttpStatusCode.Forbidden, refused.StatusCode);
            Assert.Equal("Cross-origin request refused.", await refused.Content.ReadAsStringAsync());
        }
        // The same request from the WebUI's own origin passes that check.
        using (var write = new HttpRequestMessage(HttpMethod.Post, f.Origin + "/api/previews")
        {
            Content = JsonContent.Create(new JsonObject { ["node"] = "master", ["port"] = f.Service.Port }),
        })
        {
            write.Headers.Add("Cookie", "foxwarm_token=" + Token);
            write.Headers.Add("Origin", f.Origin);
            using var allowed = await browser.SendAsync(write);
            Assert.Equal(HttpStatusCode.OK, allowed.StatusCode);
        }

        // A preview host serves no Foxwarm route, with any Foxwarm credential.
        foreach (var path in new[] { "/api/nodes", "/api/previews", "/", "/preview-enter?host=x", "/login.html", "/assets/index.js", "/vscode-web", "/mcp", "/node_ws", "/api/auth/session" })
        {
            using var request = Get(origin + path);
            request.Headers.Authorization = new("Bearer", Token);
            request.Headers.Add("Cookie", "foxwarm_token=" + Token);
            using var response = await browser.SendAsync(request);
            Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
            Assert.Equal(0, (await response.Content.ReadAsByteArrayAsync()).Length);
        }
        // Unknown or malformed preview hosts are 404, never the WebUI.
        foreach (var host in new[] { $"abcdefghij.{Domain}", Domain, $"x.y.{Domain}", $"{((string)preview["id"]!)}--alpha.{Domain}" })
        {
            using var request = Get($"http://{host}:{f.Port}/api/nodes");
            request.Headers.Authorization = new("Bearer", Token);
            using var response = await browser.SendAsync(request);
            Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        }
        // With a valid preview cookie, Foxwarm paths are the dev server's own.
        var cookie = await f.Enter((string)preview["id"]!);
        using (var proxied = await browser.SendAsync(Get(origin + "/api/nodes", cookie)))
        {
            Assert.Equal(HttpStatusCode.NotFound, proxied.StatusCode);
            Assert.Equal("upstream 404", await proxied.Content.ReadAsStringAsync());
        }
    }

    [Fact]
    public async Task Cookie_authenticated_writes_and_upgrades_need_the_previews_exact_origin()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var preview = await f.Create("master", f.Service.Port);
        var sibling = await f.Create("fixture/svc", f.Service.Port);
        var origin = ((string)preview["url"]!).TrimEnd('/');
        var siblingOrigin = ((string)sibling["url"]!).TrimEnd('/');
        var cookie = await f.Enter((string)preview["id"]!);
        using var browser = f.Browser();
        foreach (var sent in new string?[] { siblingOrigin, null, "null", f.Origin, origin.ToUpperInvariant() + ".evil.example" })
        {
            using var post = new HttpRequestMessage(HttpMethod.Post, origin + "/echo") { Content = new StringContent("x") };
            post.Headers.Add("Cookie", cookie);
            if (sent is not null)
                post.Headers.Add("Origin", sent);
            using var refused = await browser.SendAsync(post);
            Assert.Equal(HttpStatusCode.Forbidden, refused.StatusCode);

            var upgrade = await Assert.ThrowsAnyAsync<WebSocketException>(() => Connect(f, origin, cookie, sent));
            Assert.Contains("403", upgrade.Message);
        }
        // GET and HEAD don't need one; the exact origin (case-insensitively) passes.
        using (var get = await browser.SendAsync(Get(origin + "/echo", cookie)))
            Assert.Equal(HttpStatusCode.OK, get.StatusCode);
        using (var socket = await Connect(f, origin, cookie, origin.ToUpperInvariant()))
            Assert.Contains("localhost", await Receive(socket));
    }

    [Fact]
    public async Task Grants_are_single_use_bound_to_their_host_and_expire()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var first = await f.Create("master", f.Service.Port);
        var second = await f.Create("fixture/svc", f.Service.Port);
        using var browser = f.Browser();
        var grant = await f.Grant((string)first["id"]!, "/echo");
        using (var used = await browser.GetAsync(grant))
            Assert.Equal(HttpStatusCode.SeeOther, used.StatusCode);
        using (var again = await browser.GetAsync(grant))
        {
            Assert.Equal(HttpStatusCode.Forbidden, again.StatusCode);
            Assert.False(again.Headers.Contains("Set-Cookie"));
        }
        // A grant for one preview on another preview's host.
        var other = await f.Grant((string)first["id"]!);
        var moved = other.Replace((string)first["id"]!, (string)second["id"]!);
        using (var wrongHost = await browser.GetAsync(moved))
            Assert.Equal(HttpStatusCode.Forbidden, wrongHost.StatusCode);
        // A cookie for one preview doesn't open another.
        var cookie = await f.Enter((string)first["id"]!);
        using (var cross = await browser.SendAsync(Get(((string)second["url"]!) + "echo", cookie)))
            Assert.Equal(HttpStatusCode.Unauthorized, cross.StatusCode);
        // Paths leaving the preview host are refused when the grant is requested.
        foreach (var path in new[] { "//evil.example/", "https://evil.example/", "/\\evil", "relative" })
        {
            var refused = await f.Api.PostAsJsonAsync($"/api/previews/{first["id"]}/grant", new JsonObject { ["path"] = path });
            Assert.Equal(HttpStatusCode.BadRequest, refused.StatusCode);
        }
        Assert.Equal(HttpStatusCode.NotFound, (await f.Api.PostAsJsonAsync("/api/previews/grant", new JsonObject { ["host"] = "aaaaaaaaaa." + Domain })).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await f.Api.PostAsJsonAsync("/api/previews/grant", new JsonObject { ["host"] = "foxwarm.example.test" })).StatusCode);

        // Expiry, with a controlled clock.
        var clock = new ManualClock(DateTimeOffset.UtcNow);
        var tickets = new Foxwarm.Previews.PreviewTickets("key", "file", 0, clock);
        var host = "abcdefghij." + Domain;
        var expiring = tickets.Grant("abcdefghij", host, "/");
        clock.Advance(TimeSpan.FromSeconds(61));
        Assert.Null(tickets.Consume(expiring, "abcdefghij", host));
        var session = tickets.Cookie("abcdefghij", host);
        Assert.True(tickets.VerifyCookie(session, "abcdefghij", host, out _));
        // A credential rotation (a new version) or another key invalidates it.
        Assert.False(new Foxwarm.Previews.PreviewTickets("key", "file", 1, clock).VerifyCookie(session, "abcdefghij", host, out _));
        Assert.False(new Foxwarm.Previews.PreviewTickets("other", "file", 0, clock).VerifyCookie(session, "abcdefghij", host, out _));
        Assert.False(new Foxwarm.Previews.PreviewTickets("key", "tenant-2", 0, clock).VerifyCookie(session, "abcdefghij", host, out _));
        clock.Advance(Foxwarm.Previews.PreviewTickets.Lifetime);
        Assert.False(tickets.VerifyCookie(session, "abcdefghij", host, out _));
    }

    private sealed class ManualClock(DateTimeOffset now) : TimeProvider
    {
        private DateTimeOffset now = now;
        public override DateTimeOffset GetUtcNow() => now;
        internal void Advance(TimeSpan by) => now += by;
    }

    [Fact]
    public async Task Master_previews_never_reach_this_servers_own_listeners()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var refused = await f.Api.PostAsJsonAsync("/api/previews", new JsonObject { ["node"] = "master", ["port"] = f.Port });
        Assert.Equal(HttpStatusCode.Forbidden, refused.StatusCode);
        Assert.Equal("PortUnavailable", (string?)(await refused.Content.ReadFromJsonAsync<JsonObject>())!["code"]);
        Assert.Empty((await f.Api.GetFromJsonAsync<JsonObject>("/api/previews"))!["previews"]!.AsArray());
        // Checked again at connect time, whatever the stored record says.
        var connect = await Assert.ThrowsAsync<CodeServiceException>(() =>
            f.Manager.Previews!.Tunnels.OpenAsync("master", f.Port, default));
        Assert.Equal("PortUnavailable", connect.Code);
        // The list of master's ports leaves them out as well.
        var ports = (await f.Api.GetFromJsonAsync<JsonObject>("/api/nodes/master/ports"))!["ports"]!.AsArray();
        Assert.DoesNotContain(ports, item => (int)item!["port"]! == f.Port);
        // A Node without the tunnel service is refused, and so is an invalid port.
        var plain = await f.Api.PostAsJsonAsync("/api/previews", new JsonObject { ["node"] = "fixture/fsonly", ["port"] = f.Service.Port });
        Assert.Equal(HttpStatusCode.NotImplemented, plain.StatusCode);
        Assert.Equal("UnsupportedService", (string?)(await plain.Content.ReadFromJsonAsync<JsonObject>())!["code"]);
        Assert.Equal(HttpStatusCode.BadRequest, (await f.Api.PostAsJsonAsync("/api/previews", new JsonObject { ["node"] = "master", ["port"] = 70000 })).StatusCode);
        Assert.True((bool)(await f.Api.GetFromJsonAsync<JsonObject>("/api/nodes"))!["previews"]!);
    }

    [Fact]
    public async Task Scoped_identities_get_no_preview_routes()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create(
            new JsonObject
            {
                ["identities"] = new JsonObject
                {
                    ["viewer"] = new JsonObject
                    {
                        ["token"] = "synthetic-preview-viewer",
                        ["surfaces"] = new JsonObject
                        {
                            ["webui"] = new JsonObject { ["sessions"] = new JsonArray("selected") },
                        },
                    },
                },
            }
        );
        var preview = await f.Create("master", f.Service.Port);
        using var scoped = new HttpClient(Fixture.Handler(f.Port)) { BaseAddress = new Uri(f.Origin) };
        scoped.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-preview-viewer");
        Assert.Equal(HttpStatusCode.OK, (await scoped.GetAsync("/api/auth/session")).StatusCode);
        foreach (var response in new[]
        {
            await scoped.GetAsync("/api/previews"),
            await scoped.GetAsync("/api/nodes/master/ports"),
            await scoped.PostAsJsonAsync("/api/previews", new JsonObject { ["node"] = "master", ["port"] = f.Service.Port }),
            await scoped.PostAsJsonAsync($"/api/previews/{preview["id"]}/grant", new JsonObject { ["path"] = "/" }),
            await scoped.PostAsJsonAsync("/api/previews/grant", new JsonObject { ["host"] = $"{preview["id"]}.{Domain}" }),
            await scoped.DeleteAsync($"/api/previews/{preview["id"]}"),
        })
            Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
    }
}
