using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Export;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;

namespace Foxwarm.Tests.Hosted;

public sealed partial class CloudConnectionTests
{
    [Fact]
    public void DeploymentKeepsTheClientOutOfTenantSettings()
    {
        const string deployment = """
            url: 'https://{slug}.example.test'
            health: {port: 3081}
            blobs: {backend: postgres}
            accounts:
              url: 'https://example.test'
            """;
        Assert.Null(DeploymentConfiguration.Parse(deployment).Cloudflare);
        using var directory = new TempDirectory();
        var secret = Path.Combine(directory.Path, "client");
        var config = DeploymentConfiguration.Parse(deployment + $"\n  cloudflare: {{clientId: test, scopes: [workers-scripts.write, account-settings.read], clientSecretFile: '{secret}'}}");
        Assert.DoesNotContain("cloudflare", config.ForTenant("example").Root.ToJsonString());
        Assert.Equal("https://example.test/connections/cloudflare/callback", config.Cloudflare!.Callback);
        Assert.Throws<HostedBootstrapException>(() => DeploymentConfiguration.Parse(deployment + "\n  cloudflare: {clientId: test, scopes: ['workers:write']}"));
    }

    [Fact]
    public async Task BothBrowserBindingsAccountTenantAndTicketAreCheckedAcrossReplicas()
    {
        await using var f = await Fixture.OpenAsync();
        var (start, consent, callback) = await f.Begin();
        await f.Call("start", new() { ["ticket"] = start.Ticket }, status: 400, host: Apex);
        await f.Call("callback", callback, f.DifferentCookie + "; " + consent.Cookie, 400, Apex);
        await f.Call("callback", callback, f.SiteCookie, 400, Apex);
        var cookie = f.SiteCookie + "; " + consent.Cookie;
        var handoff = await f.Call("callback", callback, cookie, host: Apex);
        Assert.StartsWith("https://" + Host + "/mount/#connection=", handoff.Url);
        await f.Call("callback", callback, cookie, 400, Apex);
        var claim = new JsonObject { ["ticket"] = handoff.Ticket };
        await f.Call("complete", claim, status: 400);
        await f.Call("complete", claim, start.Cookie, 400, login: f.OtherBrowser);
        await f.TakeOverAsync("two", "second");
        await f.Call("complete", claim, start.Cookie, 400, Other);
        await f.TakeOverAsync("two");
        var candidate = await f.Call("complete", claim, start.Cookie);
        Assert.Equal(2, candidate.Data["accounts"]!.AsArray().Count);
        await f.Call("complete", claim, start.Cookie, 400);
        Assert.Equal(1, f.Peer.Exchanges);
        Assert.Empty((await f.Call("list")).Data["connections"]!.AsArray());
        var choice = new JsonObject { ["candidate"] = (string)candidate.Data["candidate"]!, ["accountId"] = Target, ["agents"] = new JsonArray(Agent) };
        await f.Call("confirm", choice, status: 403, login: f.OtherBrowser);
        choice["accountId"] = "unknown";
        await f.Call("confirm", choice, status: 400);
        choice["accountId"] = Target;
        var saved = await f.Call("confirm", choice);
        Assert.Equal(Target, (string?)saved.Data["accountId"]);
        Assert.Equal("invalid_candidate", (string?)(await f.Call("confirm", choice, status: 403)).Data["code"]);
        Assert.Equal(0L, await f.Db.ScalarAsync("SELECT count(*) FROM account_connection_flows"));
    }

    [Fact]
    public async Task DenialBadVerifierAndLostAdministratorTenureCannotCreateAGrant()
    {
        await using var f = await Fixture.OpenAsync();
        var (start, consent, callback) = await f.Begin();
        callback.Remove("code");
        callback["error"] = "access_denied";
        var result = await f.Call("callback", callback, f.SiteCookie + "; " + consent.Cookie, host: Apex);
        var denied = await f.Call("complete", new() { ["ticket"] = result.Ticket }, start.Cookie, 400);
        Assert.Equal("authorization_denied", (string?)denied.Data["code"]);
        Assert.Equal(0, f.Peer.Exchanges);
        f.Peer.RejectVerifier = true;
        await f.Candidate(status: 502);
        f.Peer.RejectVerifier = false;
        f.Peer.Scopes = "account-settings.read";
        await f.Candidate(status: 403);
        f.Peer.Scopes = string.Join(' ', Client.Scopes);
        var candidate = await f.Candidate();
        var second = await f.Begin();
        await f.Db.ExecuteOwnerAsync($"UPDATE tenant_members SET role='guest' WHERE account_id='{f.Admin}'");
        await f.Call("callback", second.Callback, f.SiteCookie + "; " + second.Consent.Cookie, 400, Apex);
        await f.Db.ExecuteOwnerAsync($"UPDATE tenant_members SET role='admin' WHERE account_id='{f.Admin}'");
        await f.Call("confirm", new() { ["candidate"] = (string)candidate.Data["candidate"]!, ["accountId"] = Target, ["agents"] = new JsonArray(Agent) }, status: 403);
        Assert.Empty((await f.Call("list")).Data["connections"]!.AsArray());
    }

    [Fact]
    public async Task ReconnectPauseAgentRecreationAndRevocationUseTheCurrentVersion()
    {
        await using var f = await Fixture.OpenAsync();
        f.Peer.Expires = 3600;
        var saved = await f.Confirm(await f.Candidate());
        var pending = await f.Candidate(saved.Reference);
        var patch = saved.Reference;
        patch["paused"] = true;
        var paused = await f.Call("update", patch);
        Assert.Equal("paused", (string?)paused.Data["status"]);
        await Assert.ThrowsAsync<AccountError>(() => f.Connections.AccessAsync(paused.Id, paused.Version, Agent, default));
        await f.Call("confirm", new() { ["candidate"] = (string)pending.Data["candidate"]!, ["accountId"] = Target, ["agents"] = new JsonArray(Agent) }, status: 409);
        var active = await f.Confirm(await f.Candidate(paused.Reference));
        Assert.Equal(saved.Id, active.Id);
        Assert.NotEqual(saved.Version, active.Version);
        Assert.Equal(Target, (await f.Connections.AccessAsync(active.Id, active.Version, Agent, default)).AccountId);
        f.Tenant.Write(tx => tx.Execute("UPDATE agent_files SET generation=2 WHERE agent=$1", Agent));
        await Assert.ThrowsAsync<AccountError>(() => f.Connections.AccessAsync(active.Id, active.Version, Agent, default));
        Assert.Empty((await f.Call("list")).Data["connections"]![0]!["agents"]!.AsArray());
        await f.Call("disconnect", saved.Reference, status: 409);
        Assert.True((bool)(await f.Call("disconnect", active.Reference)).Data["revoked"]!);
        Assert.Equal(2, f.Peer.Revocations);
        Assert.Empty((await f.Call("list")).Data["connections"]!.AsArray());
    }

    [Fact]
    public async Task ConcurrentRenewalRotatesOnceAndSurvivesDekRotationWithoutExportingCredentials()
    {
        await using var f = await Fixture.OpenAsync();
        var saved = await f.Confirm(await f.Candidate());
        var prior = f.Tenant.Read(tx => (byte[])tx.Scalar("SELECT data FROM tenant_connections")!);
        Cloudflare.Safe(Encoding.UTF8.GetString(prior));
        f.Peer.Block = new(TaskCreationOptions.RunContinuationsAsynchronously);
        f.Peer.Expires = 3600;
        Task<(string, string, DateTimeOffset)> Get(CancellationToken ct = default) => f.Connections.AccessAsync(saved.Id, saved.Version, Agent, ct);
        var first = Get();
        await f.Peer.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var other = Get();
        using var cancel = new CancellationTokenSource();
        var cancelled = Get(cancel.Token);
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => cancelled);
        f.Peer.Block.SetResult();
        Assert.Equal(await first, await other);
        Assert.Equal(1, f.Peer.Renewals);
        var renewed = f.Tenant.Read(tx => (byte[])tx.Scalar("SELECT data FROM tenant_connections")!);
        await using var op = new PgDatabase(f.Db.OperatorConnectionString, "operator");
        await new OperatorStore(op, HostedTestBackend.Kek).RotateDekAsync("default", default);
        await f.TakeOverAsync("two");
        var rotated = f.Tenant.Read(tx => (byte[])tx.Scalar("SELECT data FROM tenant_connections")!);
        Assert.NotEqual(renewed, rotated);
        Assert.Equal(Cloudflare.Access + "1", (await Get()).Item2);
        var exportedGrant = f.Tenant.Read(tx => (byte[])tx.Scalar("SELECT data FROM tenant_connections")!);
        await f.Db.ExecuteOwnerAsync("UPDATE tenants SET state='suspended'; UPDATE tenant_leases SET state='released'");
        using var dir = new TempDirectory();
        var root = Path.Combine(dir.Path, "export");
        using var output = new StringWriter();
        await HostedExport.RunAsync(f.Db.OpenApp(), f.Db.OpenOwner(), HostedTestBackend.Kek, null, "default", root, true, null, null, output);
        Cloudflare.Safe(output.ToString());
        foreach (var path in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            var bytes = await File.ReadAllBytesAsync(path);
            Cloudflare.Safe(Encoding.UTF8.GetString(bytes));
            Assert.True(bytes.AsSpan().IndexOf(exportedGrant) < 0);
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task AnUnknownRefreshOutcomeIsNeverReplayed(bool takeover)
    {
        await using var f = await Fixture.OpenAsync();
        var saved = await f.Confirm(await f.Candidate());
        f.Peer.Block = new(TaskCreationOptions.RunContinuationsAsynchronously);
        f.Peer.DropResponse = !takeover;
        var pending = f.Connections.AccessAsync(saved.Id, saved.Version, Agent, default);
        await f.Peer.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        if (takeover) await f.TakeOverAsync("two");
        f.Peer.Block.SetResult();
        if (takeover) await Assert.ThrowsAsync<TenantFencedException>(() => pending);
        else Cloudflare.Safe((await Assert.ThrowsAsync<AccountError>(() => pending)).ToString());
        Assert.Equal("reconnect", (string?)(await f.Call("list")).Data["connections"]![0]!["status"]);
        await Assert.ThrowsAsync<AccountError>(() => f.Connections.AccessAsync(saved.Id, saved.Version, Agent, default));
        Assert.Equal(1, f.Peer.Renewals);
    }

    [Fact]
    public async Task ARefreshWithoutReplacementDoesNotReuseTheSpentCredential()
    {
        await using var f = await Fixture.OpenAsync();
        var saved = await f.Confirm(await f.Candidate());
        f.Peer.IssueRefresh = false;
        f.Peer.Expires = 3600;
        for (var index = 0; index < 2; index++)
            Assert.Equal(Cloudflare.Access + "1", (await f.Connections.AccessAsync(saved.Id, saved.Version, Agent, default)).AccessToken);
        Assert.Equal(1, f.Peer.Renewals);
        Assert.False((bool)(await f.Call("list")).Data["connections"]![0]!["refreshable"]!);
    }

    [Fact]
    public async Task WithoutRefreshTheGrantIsUsableOnlyUntilExpiry()
    {
        await using var f = await Fixture.OpenAsync();
        f.Peer.IssueRefresh = false;
        f.Peer.Expires = 3600;
        var saved = await f.Confirm(await f.Candidate());
        Assert.False((bool)saved.Data["refreshable"]!);
        Assert.Equal(Target, (await f.Connections.AccessAsync(saved.Id, saved.Version, Agent, default)).AccountId);
        f.Peer.Expires = 2;
        var shortLived = await f.Confirm(await f.Candidate(saved.Reference));
        await Task.Delay(TimeSpan.FromSeconds(2));
        await Assert.ThrowsAsync<AccountError>(() => f.Connections.AccessAsync(saved.Id, shortLived.Version, Agent, default));
        Assert.Equal("reconnect", (string?)(await f.Call("list")).Data["connections"]![0]!["status"]);
        Assert.Equal(0, f.Peer.Renewals);
    }
}
