using System.Net;
using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Forwarding;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Secrets;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class CustomDomainTests
{
    private sealed class Dns(Func<string, string, Task<bool>> resolve) : IDnsTxtResolver
    {
        public Task<bool> ContainsAsync(string name, string value, CancellationToken token) => resolve(name, value).WaitAsync(token);
    }
    private static OperatorListener Listener(string origin = "https://ops.example", string suffix = "tenants.test") => OperatorListener.From(DeploymentConfiguration.Parse(
        $"url: 'https://{{slug}}.{suffix}'\nbot: {{httpHost: 127.0.0.1}}\nblobs: {{backend: postgres}}\noperator: {{url: '{origin}', port: 3003}}\nhealth: {{port: 3002}}"));

    [Theory]
    [InlineData("localhost")]
    [InlineData("127.0.0.1")]
    [InlineData("127.1")]
    [InlineData("[::1]")]
    [InlineData("*.example.net")]
    [InlineData("brand.example.net/abc")]
    [InlineData("brand.example.net:443")]
    [InlineData("example..net")]
    [InlineData(".example.net")]
    [InlineData("example.net..")]
    [InlineData("bad-.example.net")]
    [InlineData("_bad.example.net")]
    [InlineData("ɒ.example.net")]
    public void InvalidHostnamesAreRejected(string name) => Assert.Equal(400, Assert.Throws<OperatorProblem>(() => OperatorStore.DomainName(name)).Status);

    [Fact]
    public void DnsLabelAndWireLengthIncludeTheChallengePrefix()
    {
        var label = new string('a', 63);
        var name = string.Join('.', label, label, label, new string('b', 52));
        Assert.Equal(name, OperatorStore.DomainName(name + "."));
        Assert.Throws<OperatorProblem>(() => OperatorStore.DomainName(name + "b"));
        Assert.Throws<OperatorProblem>(() => OperatorStore.DomainName(label + "b.example"));
    }

    [Fact]
    public async Task RepeatedSlugReservesTheExpandedPrimaryAndItsBaseIndependently()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await using var op = new PgDatabase(db.OperatorConnectionString, "domain-template");
        using var root = new TempDirectory();
        var store = new OperatorStore(op, KeyEncryptionKey.From(InstanceKeys.OpenOrCreate(Path.Combine(root.Path, "kek"))));
        var listener = Listener(suffix: "region.{slug}.example");
        const string tenant = PostgresServer.Tenant;
        foreach (var name in new[] { "region.alpha.example", "alpha.region.alpha.example" })
        {
            var error = await Assert.ThrowsAsync<OperatorProblem>(() => store.AddDomainAsync(listener, tenant, name, default));
            Assert.Equal(400, error.Status);
        }
        Assert.Equal("pending", (string?)(await store.AddDomainAsync(listener, tenant, "chat.external.example", default))["status"]);
        var repeated = Listener(suffix: "region.{slug}.zone-{slug}.example");
        Assert.Equal(400, (await Assert.ThrowsAsync<OperatorProblem>(() => store.AddDomainAsync(repeated, tenant, "region.alpha.zone-alpha.example", default))).Status);
        Assert.Equal("pending", (string?)(await store.AddDomainAsync(repeated, tenant, "region.alpha.zone-beta.example", default))["status"]);
    }

    [Fact]
    public async Task ReservationsIncludePendingNamesAndLimitsAndProtectTheVerificationInFlight()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await using var op = new PgDatabase(db.OperatorConnectionString, "custom-domain");
        using var root = new TempDirectory();
        var queried = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var dns = new Dns((_, _) => { queried.SetResult(); return release.Task; });
        var store = new OperatorStore(op, KeyEncryptionKey.From(InstanceKeys.OpenOrCreate(Path.Combine(root.Path, "kek"))), dnsResolver: dns);
        var listener = Listener();
        async Task<int> Status(Func<Task> work) => (await Assert.ThrowsAsync<OperatorProblem>(work)).Status;
        await store.CreateAsync("alpha", "hosted", new("alpha.tenants.test"), default);
        await store.CreateAsync("beta", "hosted", new("beta.tenants.test"), default);
        foreach (var name in new[] { "OPS.example.", "ALPHA.tenants.test", "new.tenants.test", "tenants.test" })
            Assert.Equal(400, await Status(() => store.AddDomainAsync(listener, "alpha", name, default)));
        var pending = await store.AddDomainAsync(listener, "alpha", "BrAnD.example.", default);
        Assert.Equal("brand.example", (string?)pending["hostname"]);
        await Assert.ThrowsAsync<Npgsql.PostgresException>(() => store.AddDomainAsync(listener, "beta", "brand.example", default));
        var verifying = store.VerifyDomainAsync(listener, "alpha", "brand.example", default);
        await queried.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await store.RemoveDomainAsync("alpha", "brand.example", default);
        var next = await store.AddDomainAsync(listener, "alpha", "brand.example", default);
        Assert.NotEqual((string?)pending["txtValue"], (string?)next["txtValue"]);
        release.SetResult(true);
        Assert.Equal(409, await Status(() => verifying));
        Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM tenant_hostnames WHERE kind='custom'"));
        await db.ExecuteOwnerAsync("INSERT INTO tenant_hostnames(hostname,tenant_id,kind) SELECT 'live.example',tenant_id,'custom' FROM tenants WHERE name='alpha'");
        Assert.Equal(409, await Status(() => store.AddDomainAsync(listener, "beta", "live.example", default)));
        for (var i = 0; i < 13; i++) await store.AddDomainAsync(listener, "alpha", $"site{i}.example", default);
        async Task<bool> TryLast(string name)
        {
            try { await store.AddDomainAsync(listener, "alpha", name, default); return true; }
            catch (OperatorProblem e) when (e.Status == 409) { return false; }
        }
        Assert.Single(await Task.WhenAll(TryLast("first.example"), TryLast("second.example")), ok => ok);
        Assert.Equal(16, (await store.ReadDomainsAsync("alpha", default)).AsArray().Count);
        Assert.Equal(404, await Status(() => store.RemoveDomainAsync("alpha", "alpha.tenants.test", default)));
        Assert.Equal(404, await Status(() => store.RemoveDomainAsync("beta", "live.example", default)));
    }

    [Fact]
    public async Task CliChallengeControlsRoutingLoginAndCookieOriginsOnBothReplicaFronts()
    {
        const string alias = "brand.example", primary = "alpha.test";
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        await cluster.AddTenantAsync("alpha");
        await cluster.AddTenantAsync("beta");
        const string config = "url: 'https://{slug}.test'\n";
        var owner = await cluster.StartAsync("owner", extraConfig: config);
        using (var warm = await owner.GetAsync("alpha")) Assert.Equal(HttpStatusCode.Unauthorized, warm.StatusCode);
        var token = await cluster.SignInTokenAsync("alpha");
        var edge = await cluster.StartAsync("edge", extraConfig: config);
        await using var op = new PgDatabase(cluster.Database.OperatorConnectionString, "operator-domain");
        await using var db = new PgDatabase(cluster.Database.OwnerConnectionString, "domain-token");
        using var root = new TempDirectory();
        var credentialFile = Path.Combine(root.Path, "operator");
        await File.WriteAllTextAsync(credentialFile, await OperatorStore.IssueAsync(db, default));
        string? txt = null;
        var store = new OperatorStore(op, KeyEncryptionKey.From(InstanceKeys.OpenOrCreate(Path.Combine(root.Path, "kek"))),
            dnsResolver: new Dns((name, value) => Task.FromResult(name == "_foxwarm." + alias && txt == value)));
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseKestrel(o => o.Listen(IPAddress.Loopback, 0));
        await using var app = builder.Build();
        OperatorListener listener = null!;
        app.Run(context => OperatorServer.Dispatch(context, store, listener));
        await app.StartAsync();
        var origin = app.Urls.Single();
        listener = Listener(origin, "test");
        async Task<JsonNode> Cli(int expectedCode, params string[] args)
        {
            using var output = new StringWriter();
            using var error = new StringWriter();
            var code = await OperatorCli.RunAsync(["operator", "--url", origin, "--token-file", credentialFile, ..args], output, error);
            Assert.True(code == expectedCode, $"{code}: {error}");
            return JsonNode.Parse((code == 0 ? output : error).ToString())!;
        }
        using var client = new HttpClient(new SocketsHttpHandler { UseProxy = false, UseCookies = false });
        async Task<HttpStatusCode> Request(ReplicaProcessHarness.Replica replica, string host, string path = "api/auth/session", string? browserOrigin = null, JsonObject? body = null)
        {
            using var req = new HttpRequestMessage(body is null ? HttpMethod.Get : HttpMethod.Post, $"http://127.0.0.1:{replica.FrontPort}/{path}");
            req.Headers.Host = host;
            if (path != "api/auth") req.Headers.Add("Cookie", "foxwarm_token=" + token);
            if (browserOrigin is not null) req.Headers.Add("Origin", "https://" + browserOrigin);
            if (body is not null) req.Content = new StringContent(body.ToJsonString(), System.Text.Encoding.UTF8, "application/json");
            using var response = await client.SendAsync(req);
            return response.StatusCode;
        }
        async Task Observe(ReplicaProcessHarness.Replica replica, HttpStatusCode expected)
        {
            using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10)); // less than the periodic directory refresh
            while (await Request(replica, alias) != expected) await Task.Delay(50, stop.Token);
        }
        var pending = await Cli(0, "domains", "add", "alpha", alias);
        Assert.Equal("_foxwarm." + alias, (string?)pending["txtName"]);
        Assert.Equal("pending", (string?)(await Cli(0, "domains", "list", "alpha"))[0]!["status"]);
        var summary = (await Cli(0, "tenant", "get", "alpha"))["customDomains"]![0]!.AsObject();
        Assert.Equal(alias, (string?)summary["hostname"]);
        Assert.Equal("pending", (string?)summary["status"]);
        Assert.False(summary.ContainsKey("txtValue"));
        await Cli(1, "domains", "verify", "alpha", alias);
        await Cli(1, "domains", "add", "beta", alias);
        foreach (var replica in new[] { owner, edge }) Assert.Equal(HttpStatusCode.NotFound, await Request(replica, alias));
        txt = (string)pending["txtValue"]!;
        Assert.Equal("active", (string?)(await Cli(0, "domains", "verify", "alpha", alias))["status"]);
        foreach (var replica in new[] { owner, edge })
        {
            await Observe(replica, HttpStatusCode.OK);
            foreach (var host in new[] { primary, alias })
            {
                Assert.Equal(HttpStatusCode.OK, await Request(replica, host, "api/auth", body: new() { ["token"] = token }));
                Assert.Equal(HttpStatusCode.OK, await Request(replica, host));
                var body = new JsonObject { ["sessionId"] = Guid.NewGuid().ToString("N") };
                Assert.Equal(HttpStatusCode.Forbidden, await Request(replica, host, "api/sessions", "beta.test", body));
                var sameTenantOrigin = host == primary ? alias : primary;
                Assert.InRange((int)await Request(replica, host, "api/sessions", sameTenantOrigin, body), 200, 299);
            }
        }
        using var socket = new ClientWebSocket();
        using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        socket.Options.SetRequestHeader("Host", alias);
        socket.Options.SetRequestHeader("Origin", "https://" + alias);
        socket.Options.SetRequestHeader("Cookie", "foxwarm_token=" + token);
        await socket.ConnectAsync(new Uri($"ws://127.0.0.1:{edge.FrontPort}/api/webui/stream"), bound.Token);
        var frame = new ArraySegment<byte>(new byte[8192]);
        Assert.Equal(WebSocketMessageType.Text, (await socket.ReceiveAsync(frame, bound.Token)).MessageType);
        await Cli(0, "domains", "remove", "alpha", alias);
        foreach (var replica in new[] { owner, edge })
        {
            await Observe(replica, HttpStatusCode.NotFound);
            Assert.Equal(HttpStatusCode.Forbidden, await Request(replica, primary, "api/sessions", alias, new()));
        }
        Assert.Empty((await Cli(0, "domains", "list", "alpha")).AsArray());
        await socket.SendAsync("""{"type":"set-subscriptions","revision":7,"sessionIds":[],"sessionListIds":[],"sessionListActive":false}"""u8.ToArray(), WebSocketMessageType.Text, true, bound.Token);
        while (true)
        {
            using var message = new MemoryStream();
            WebSocketReceiveResult read;
            do
            {
                read = await socket.ReceiveAsync(frame, bound.Token);
                Assert.Equal(WebSocketMessageType.Text, read.MessageType);
                message.Write(frame.Array!, 0, read.Count);
            } while (!read.EndOfMessage);
            var reply = JsonNode.Parse(message.ToArray());
            if ((string?)reply?["type"] == "subscriptions-applied" && (int?)reply["revision"] == 7) break;
        }
        await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", bound.Token);
    }
}
