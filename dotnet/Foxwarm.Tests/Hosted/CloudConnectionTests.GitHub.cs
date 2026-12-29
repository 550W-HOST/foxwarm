using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Microsoft.AspNetCore.WebUtilities;

namespace Foxwarm.Tests.Hosted;

public sealed partial class CloudConnectionTests
{
    [Fact]
    public void GitHubAppIsSeparateFromSignInAndTenantConfiguration()
    {
        const string deployment = """
            url: 'https://{slug}.example.test'
            health: {port: 3081}
            blobs: {backend: postgres}
            accounts:
              url: 'https://example.test'
              githubApp: {clientId: Iv23Example}
            """;
        var config = DeploymentConfiguration.Parse(deployment);
        Assert.Null(config.Cloudflare);
        Assert.Equal("https://example.test/connections/github/callback", config.GitHubApp!.Callback);
        Assert.DoesNotContain("Iv23Example", config.ForTenant("example").Root.ToJsonString());
        Assert.Throws<HostedBootstrapException>(() => DeploymentConfiguration.Parse(deployment.Replace("Iv23Example", "Iv23Example, privateKeyFile: relative")));
    }

    private static async Task<JsonObject> GitHubChoice(Fixture f, bool personal = false, JsonObject? prior = null)
    {
        var start = await f.Call("authorize", prior, provider: "github");
        var ticket = new JsonObject { ["ticket"] = start.Ticket };
        await f.Call("start", ticket, status: 400, host: Apex);
        var consent = await f.Call("start", ticket, host: Apex, provider: "github");
        var callback = f.GitHub!.Authorize(new Uri(consent.Url));
        var fields = QueryHelpers.ParseQuery(new Uri(Client.Origin, callback).Query);
        var handoff = await f.Call("callback", new() { ["code"] = fields["code"].ToString(), ["state"] = fields["state"].ToString() },
            f.SiteCookie + "; " + consent.Cookie, host: Apex, provider: "github");
        Assert.StartsWith("https://" + Host + "/mount/#github-connection=", handoff.Url);
        ticket["ticket"] = handoff.Ticket;
        await f.Call("complete", ticket, start.Cookie!.Replace("_github", "_cloudflare"), 400);
        var candidate = await f.Call("complete", ticket, start.Cookie, provider: "github");
        await f.Call("complete", ticket, start.Cookie, 400, provider: "github");
        Assert.StartsWith("https://github.com/apps/", (string?)candidate.Data["installUrl"]);
        return new()
        {
            ["candidate"] = (string)candidate.Data["candidate"]!, ["installationId"] = personal ? "9302" : "9301",
            ["repositoryIds"] = new JsonArray(personal ? "9202" : "9201"), ["agents"] = new JsonArray(Agent),
        };
    }

    [Fact]
    public async Task GitHubCanBeSavedWithoutGrantingAnyAgentAccess()
    {
        await using var f = await Fixture.OpenAsync(github: true);
        var choice = await GitHubChoice(f);
        choice["agents"] = new JsonArray();
        var saved = await f.Call("confirm", choice, provider: "github");
        Assert.Empty(saved.Data["agents"]!.AsArray());
        Assert.Empty(f.Connections.Available(Agent, "github")["connections"]!.AsArray());
        var error = await Assert.ThrowsAsync<AccountError>(() => f.Connections.GitHubAccessAsync(saved.Id, saved.Version, Agent, "9201", "read", default));
        Assert.Equal("not_allowed", error.Message);
        Assert.Empty(f.GitHub!.TokenRequests);
    }

    [Fact]
    public async Task GitHubConfirmationChecksLiveScopeAndOwnershipAndKeepsOnlyTheChosenSubset()
    {
        await using var f = await Fixture.OpenAsync(github: true);
        var mock = f.GitHub!;
        mock.Hidden = true;
        var choice = await GitHubChoice(f);
        await f.Call("repositories", choice, status: 409, provider: "github");
        mock.Hidden = false;
        Assert.Equal(2, (await f.Call("installations", choice, provider: "github")).Data["installations"]!.AsArray().Count);
        mock.ExtraRepositories = 100;
        Assert.Equal(101, (await f.Call("repositories", choice, provider: "github")).Data["repositories"]!.AsArray().Count);
        await f.Call("confirm", choice, status: 403, login: f.OtherBrowser, provider: "github");
        mock.Role = "member";
        await f.Call("confirm", choice, status: 403, provider: "github");
        mock.Role = "admin";
        choice["repositoryIds"] = new JsonArray("9201", "9202");
        await f.Call("confirm", choice, status: 409, provider: "github");
        choice["repositoryIds"] = new JsonArray("10100");
        var saved = await f.Call("confirm", choice, provider: "github");
        Assert.Equal("10100", (string?)Assert.Single(saved.Data["repositories"]!.AsArray())!["id"]);
        await f.Call("confirm", choice, status: 403, provider: "github");
        Assert.Empty((await f.Call("list")).Data["connections"]!.AsArray());
        await f.Call("disconnect", saved.Reference, status: 404);
        var pending = await GitHubChoice(f, prior: saved.Reference);
        var patch = saved.Reference;
        patch["paused"] = true;
        var paused = await f.Call("update", patch, provider: "github");
        await f.Call("confirm", pending, status: 409, provider: "github");
        await f.Call("cancel", pending, provider: "github");
        Assert.Empty((await f.Call("disconnect", paused.Reference, provider: "github")).Data);
    }

    [Theory]
    [InlineData("read", "{\"contents\":\"read\",\"pull_requests\":\"read\"}")]
    [InlineData("push", "{\"contents\":\"write\"}")]
    [InlineData("pr", "{\"contents\":\"read\",\"pull_requests\":\"write\"}")]
    [InlineData("push_pr", "{\"contents\":\"write\",\"pull_requests\":\"write\"}")]
    public async Task GitHubChecksTheOwnerBeforeMintingOneExactCommandToken(string access, string permissions)
    {
        await using var f = await Fixture.OpenAsync(github: true);
        var saved = await f.Call("confirm", await GitHubChoice(f), provider: "github");
        var mock = f.GitHub!;
        mock.OmitTokenRepositories = true;
        Task Issue() => f.Connections.GitHubAccessAsync(saved.Id, saved.Version, Agent, "9201", access, default);
        await Issue();
        Assert.Equal(2, mock.TokenRequests.Count);
        Assert.True(JsonNode.DeepEquals(JsonNode.Parse("{\"repository_ids\":[9201],\"permissions\":{\"members\":\"read\"}}"), mock.TokenRequests[0]));
        Assert.True(JsonNode.DeepEquals(JsonNode.Parse("{\"repository_ids\":[9201],\"permissions\":" + permissions + "}"), mock.TokenRequests[1]));
        if (access == "push") mock.OwnerUserId++;
        else mock.Role = "member";
        Assert.Equal("github_owner_required", (await Assert.ThrowsAsync<AccountError>(Issue)).Message);
        Assert.Equal(3, mock.TokenRequests.Count);
        Assert.Equal("reconnect", (string?)(await f.Call("list", provider: "github")).Data["connections"]![0]!["status"]);
    }

    [Fact]
    public async Task GitHubPersonalGrantSurvivesMixedRotationAndRejectsExcessScopeOrSuspension()
    {
        await using var f = await Fixture.OpenAsync(github: true);
        var saved = await f.Call("confirm", await GitHubChoice(f, personal: true), provider: "github");
        var cf = await f.Confirm(await f.Candidate());
        await using var op = new PgDatabase(f.Db.OperatorConnectionString, "operator");
        await new OperatorStore(op, HostedTestBackend.Kek).RotateDekAsync("default", default);
        await f.TakeOverAsync("second");
        Assert.Equal(cf.Id.ToString(), (string?)(await f.Call("list")).Data["connections"]![0]!["id"]);
        Task Issue(string repo = "9202") => f.Connections.GitHubAccessAsync(saved.Id, saved.Version, Agent, repo, "read", default);
        var mock = f.GitHub!;
        await Assert.ThrowsAsync<AccountError>(() => Issue("9201"));
        Assert.Empty(mock.TokenRequests);
        mock.Status = System.Net.HttpStatusCode.TooManyRequests;
        Assert.Equal("github_rate_limited", (await Assert.ThrowsAsync<AccountError>(() => Issue())).Message);
        mock.Status = null;
        mock.ExtraPermissions = true;
        await Assert.ThrowsAsync<AccountError>(() => Issue());
        mock.ExtraPermissions = false;
        mock.ExtraRepository = true;
        await Assert.ThrowsAsync<AccountError>(() => Issue());
        mock.ExtraRepository = false;
        await Issue();
        Assert.Equal(3, mock.TokenRequests.Count);
        mock.Removed = true;
        Assert.Equal("github_repository_unavailable", (await Assert.ThrowsAsync<AccountError>(() => Issue())).Message);
        mock.Removed = false;
        mock.Suspended = true;
        Assert.Equal("github_installation_suspended", (await Assert.ThrowsAsync<AccountError>(() => Issue())).Message);
        mock.Suspended = false;
        mock.MissingPermission = true;
        Assert.Equal("github_permissions_required", (await Assert.ThrowsAsync<AccountError>(() => Issue())).Message);
        mock.MissingPermission = false;
        await Issue();
    }
}
