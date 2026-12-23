using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Net;

namespace Foxwarm.Tests.Hosted;

public sealed partial class CloudConnectionTests
{
    [Fact]
    public void MissingUnreadableOrEmptySecretDisablesOnlyConnections()
    {
        using var dir = new TempDirectory();
        var path = Path.Combine(dir.Path, "client");
        var configuration = Client with { SecretFile = path };
        List<string> log = [];
        Assert.Null(CloudflareClient.Open(Client, EgressPolicy.Hosted(), log.Add));
        Assert.Null(CloudflareClient.Open(configuration, EgressPolicy.Hosted(), log.Add));
        File.WriteAllText(path, " ");
        Assert.Null(CloudflareClient.Open(configuration, EgressPolicy.Hosted(), log.Add));
        File.WriteAllText(path, Cloudflare.Secret);
        using var active = CloudflareClient.Open(configuration, EgressPolicy.Hosted(), log.Add);
        Assert.NotNull(active);
        Assert.Equal(3, log.Count);
        Assert.All(log, line => { Assert.Contains("accounts.cloudflare.clientSecretFile", line); Cloudflare.Safe(line); });
    }

    [Fact]
    public async Task AnExpiredAccountSessionAsksForNewSignInAtBothHops()
    {
        await using var f = await Fixture.OpenAsync();
        var flow = await f.Begin();
        await f.Db.ExecuteOwnerAsync("DELETE FROM account_sessions");
        var start = await f.Call("start", new() { ["ticket"] = flow.Start.Ticket }, status: 401, host: Apex);
        var callback = await f.Call("callback", flow.Callback, f.SiteCookie + "; " + flow.Consent.Cookie, 401, Apex);
        foreach (var reply in new[] { start, callback })
            Assert.Equal("connection_signin_required", (string?)reply.Data["code"]);
        Assert.Equal(0, f.Peer.Exchanges);
    }

    [Fact]
    public async Task TwoFlowsInOneBrowserCannotMix()
    {
        await using var f = await Fixture.OpenAsync();
        var one = await f.Begin();
        var two = await f.Begin();
        await f.Call("callback", one.Callback, f.SiteCookie + "; " + two.Consent.Cookie, 400, Apex);
        var handoff = await f.Call("callback", two.Callback, f.SiteCookie + "; " + two.Consent.Cookie, host: Apex);
        var claim = new JsonObject { ["ticket"] = handoff.Ticket };
        await f.Call("complete", claim, one.Start.Cookie, 400);
        await f.Call("complete", claim, two.Start.Cookie);
        Assert.Equal(1, f.Peer.Exchanges);
    }

    [Fact]
    public async Task PauseDuringRenewalKeepsTheRotatedGrantButRefusesTheWaitingCaller()
    {
        await using var f = await Fixture.OpenAsync();
        var saved = await f.Confirm(await f.Candidate());
        f.Peer.Expires = 3600;
        f.Peer.Block = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var pending = f.Connections.AccessAsync(saved.Id, saved.Version, Agent, default);
        await f.Peer.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var patch = saved.Reference;
        patch["paused"] = true;
        var paused = await f.Call("update", patch);
        f.Peer.Block.SetResult();
        await Assert.ThrowsAsync<AccountError>(() => pending);
        var resume = paused.Reference;
        resume["paused"] = false;
        var live = await f.Call("update", resume);
        Assert.Equal(Cloudflare.Access + "1", (await f.Connections.AccessAsync(live.Id, live.Version, Agent, default)).AccessToken);
        Assert.Equal(1, f.Peer.Renewals);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RotationRequiresConnectionAwareReplicasOnlyForTenantsWithGrants(bool connected)
    {
        await using var f = await Fixture.OpenAsync();
        if (connected) await f.Confirm(await f.Candidate());
        await f.Db.RegisterBootsAsync("older");
        await f.Db.ExecuteOwnerAsync("UPDATE replicas SET binary_level=1306 WHERE replica_id='older'");
        await using var op = new PgDatabase(f.Db.OperatorConnectionString, "operator");
        var store = new OperatorStore(op, HostedTestBackend.Kek);
        if (connected)
        {
            await Assert.ThrowsAsync<OperatorProblem>(() => store.RotateDekAsync("default", default));
            Assert.Equal(0L, await f.Db.ScalarAsync("SELECT dek_request FROM tenants WHERE name='default'"));
            await f.Db.ExecuteOwnerAsync("UPDATE replicas SET binary_level=1307 WHERE replica_id='older'");
        }
        Assert.Equal("requested", (string?)(await store.RotateDekAsync("default", default))["dekRotation"]);
    }

    private sealed class RefreshFailure(HttpMessageHandler inner) : DelegatingHandler(inner)
    {
        internal string? Fault;
        internal int Attempts;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Attempts++;
            if (Fault is null) return base.SendAsync(request, token);
            if (Fault == "dns") throw new HttpRequestException(HttpRequestError.NameResolutionError, Cloudflare.Secret);
            if (Fault == "timeout") throw new TaskCanceledException(Cloudflare.Secret);
            var status = int.TryParse(Fault, out var number) ? (HttpStatusCode)number : HttpStatusCode.BadRequest;
            return Task.FromResult(new HttpResponseMessage(status)
            {
                Content = new StringContent(Fault == "200" ? "{" : new JsonObject { ["error"] = Fault, ["description"] = Cloudflare.Refresh }.ToJsonString()),
            });
        }
    }

    [Theory]
    [InlineData("dns", true)]
    [InlineData("429", true)]
    [InlineData("401", true)]
    [InlineData("invalid_client", true)]
    [InlineData("invalid_grant", false)]
    [InlineData("503", false)]
    [InlineData("timeout", false)]
    [InlineData("200", false)]
    public async Task RetryOnlyWhenTheRefreshWasNotConsumed(string fault, bool retry)
    {
        await using var f = await Fixture.OpenAsync();
        var saved = await f.Confirm(await f.Candidate());
        f.Peer.Expires = 3600;
        var keys = new HostedKeyRing(f.Tenant, HostedTestBackend.Kek).OpenOrCreate();
        var handler = new RefreshFailure(f.Peer) { Fault = fault };
        using var connections = new TenantConnections(f.Tenant, keys, new(Client, Cloudflare.Secret, new HttpClient(handler, false)));
        Task Access() => connections.AccessAsync(saved.Id, saved.Version, Agent, default);
        var error = await Assert.ThrowsAsync<AccountError>(Access);
        Cloudflare.Safe(error.ToString());
        if (fault == "invalid_client") Assert.Equal("cloudflare_invalid_client", error.Message);
        handler.Fault = null;
        if (retry) await Access();
        else
        {
            await Assert.ThrowsAsync<AccountError>(Access);
            var reason = fault == "invalid_grant" ? "grant_rejected" : "refresh_unknown";
            Assert.Equal(reason, (string?)connections.Available(Agent)["reconnectReason"]);
            Assert.Equal(reason, (string?)(await f.Call("list")).Data["connections"]![0]!["reconnectReason"]);
        }
        Assert.Equal(retry ? 2 : 1, handler.Attempts);
        Assert.Equal(retry ? 1 : 0, f.Peer.Renewals);
    }
}
