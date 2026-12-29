using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http;
using Xunit;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class TenantAccountsTests
{
    [Fact]
    public async Task AccountSessionCannotClaimAReassignedHandleAndMembershipSurvivesProfileEdits()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var tenant = await db.TenantIdAsync();
        var app = new TenantDb(db.OpenApp(), tenant, await db.TakeLeaseAsync(tenant));
        var service = new AccountStore(db.OpenApp(db.AccountsConnectionString), new(new("https://example.test"), "https://{slug}.example.test", null, null));
        var profile = new AccountProfile("github", "123", "Owner", false, "Somebody", null);
        var session = AccountSecrets.New();
        var first = await service.SignInAsync(profile, session, default);
        var invite = app.Write(tx => (Guid)tx.Scalar("SELECT foxwarm_invite_member('github','owner',NULL)")!);
        Assert.Null(await service.SessionAsync(session, "github", default));
        Assert.Equal(first, await service.SessionAsync(session, null, default));
        Assert.Equal(first, await service.SignInAsync(profile with { Handle = "renamed" }, AccountSecrets.New(), default));
        Assert.Empty((await service.MeAsync(first, default))["spaces"]!.AsArray());
        var second = await service.SignInAsync(profile with { Subject = "456" }, AccountSecrets.New(), default);
        Assert.NotEqual(first, second);
        Assert.False(app.Write(tx => (bool)tx.Scalar("SELECT foxwarm_cancel_invite($1)", invite)!));
        Assert.Equal(second, await service.SignInAsync(profile with { Subject = "456", Handle = "changed" }, AccountSecrets.New(), default));
        Assert.Single((await service.MeAsync(second, default))["spaces"]!.AsArray());
        app.Write(tx => tx.Scalar("SELECT foxwarm_invite_member('github','renamed',$1)", second));
        await db.ExecuteOwnerAsync("UPDATE tenant_member_invites SET expires_at=now()-interval '1 minute'");
        await service.SignInAsync(profile with { Handle = "renamed" }, AccountSecrets.New(), default);
        Assert.Empty((await service.MeAsync(first, default))["spaces"]!.AsArray());
    }

    [Fact]
    public async Task DemotionAndRemovalShareLastAdministratorProtectionEvenWithGuests()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var tenant = await db.TenantIdAsync();
        var app = new TenantDb(db.OpenApp(), tenant, await db.TakeLeaseAsync(tenant));
        var first = Guid.NewGuid();
        var second = Guid.NewGuid();
        var guest = Guid.NewGuid();
        await db.ExecuteOwnerAsync($"""
            INSERT INTO accounts(account_id,display_name) VALUES ('{first}','first'),('{second}','second'),('{guest}','guest');
            INSERT INTO tenant_members(tenant_id,account_id,role) VALUES ({tenant},'{first}','admin'),({tenant},'{second}','admin'),({tenant},'{guest}','guest')
            """);
        Task<string> Change(Guid id, string? role) => app.WriteAsync(async (tx, ct) =>
        {
            await using var command = tx.Command("SELECT foxwarm_change_member($1,$2,ARRAY['main/*'],NULL)", id, role);
            return (string)(await command.ExecuteScalarAsync(ct))!;
        });
        var outcomes = await Task.WhenAll(Change(first, "guest"), Change(second, null));
        Assert.Single(outcomes, outcome => outcome == "last");
        var members = JsonNode.Parse(app.Write(tx => (string)tx.Scalar("SELECT foxwarm_members()::text")!))!["members"]!.AsArray();
        var remaining = Assert.Single(members, item => (string?)item!["role"] == "admin");
        Assert.Equal("last", await Change(Guid.Parse((string)remaining!["account"]!["id"]!), "guest"));
    }

    [Fact]
    public async Task SharingAddsOnlyTheNewSessionToTheCurrentGrant()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var tenant = await db.TenantIdAsync();
        var app = new TenantDb(db.OpenApp(), tenant, await db.TakeLeaseAsync(tenant));
        var account = Guid.NewGuid();
        var admin = Guid.NewGuid();
        await db.ExecuteOwnerAsync($"""
            INSERT INTO accounts(account_id,display_name) VALUES ('{account}','Guest'),('{admin}','Admin');
            INSERT INTO tenant_members(tenant_id,account_id) VALUES ({tenant},'{account}'),({tenant},'{admin}')
            """);
        string Share(string id) => app.Write(tx => (string)tx.Scalar("SELECT foxwarm_change_member($1,NULL,NULL,NULL,$2)", account, id)!);
        Assert.Equal("unchanged", Share("first"));
        app.Write(tx => tx.Scalar("SELECT foxwarm_change_member($1,'guest',ARRAY['first','second'],NULL)", account));
        app.Write(tx => tx.Scalar("SELECT foxwarm_change_member($1,'guest',ARRAY['second'],NULL)", account));
        Assert.Equal("changed", Share("third"));
        Assert.Equal("unchanged", Share("third"));
        Assert.Equal(["second", "third"], app.Write(tx => (string[])tx.Scalar("SELECT sessions FROM foxwarm_member_access($1)", account)!));
    }

    [Fact]
    public async Task TokenActivityIsHourlyIdleExpiryIsAuthoritativeAndConcurrentRemovalsKeepOneAdmin()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var tenant = await db.TenantIdAsync();
        var app = new TenantDb(db.OpenApp(), tenant, await db.TakeLeaseAsync(tenant));
        var accounts = new TenantAccounts(app, new Uri("https://example.test"), "default", 443);
        var first = Guid.NewGuid();
        var second = Guid.NewGuid();
        await db.ExecuteOwnerAsync($"""
            INSERT INTO accounts(account_id,display_name) VALUES ('{first}','first'),('{second}','second');
            INSERT INTO tenant_members(tenant_id,account_id) VALUES ({tenant},'{first}'),({tenant},'{second}')
            """);
        var token = "fwlogin_" + AccountSecrets.New();
        app.Write(tx => tx.Execute("INSERT INTO tenant_login_tokens(account_id,digest) VALUES ($1,$2)", first, AccountSecrets.Hash(token)));
        DateTime Activity() => app.Read(tx => (DateTime)tx.Scalar("SELECT last_used_at FROM tenant_login_tokens")!);
        var context = new DefaultHttpContext();
        context.Request.Headers.Authorization = "Bearer " + token;
        var creation = Activity();
        using (var live = await accounts.AuthenticateAsync(context))
        {
            Assert.Equal(first, live!.Account);
            Assert.Equal(creation, Activity());
            context.Features.Set(live.Principal);
            var sender = WebUiAccess.Sender(context.Request);
            Assert.Equal("administrator", (string?)sender["kind"]);
            Assert.Equal(first.ToString(), (string?)sender["accountId"]);
            context.Features.Set(live.Principal with { DisplayName = "person@example.test" });
            var author = WebUiAccess.Author(context.Request)!;
            Assert.Equal("admin", (string?)author["fallback"]);
            Assert.Null(author["displayName"]);
            Assert.Contains("sender=\"Administrator\"", (string)SessionBoundary.ChannelInput([], "webui", author: author)[0]["system"]!);
        }
        app.Write(tx => tx.Execute("UPDATE tenant_login_tokens SET last_used_at=now()-interval '2 hours'"));
        var idle = Activity();
        Assert.Equal("account:" + first, (await accounts.PushPrincipalAsync(AccountSecrets.Hash(token), default))?.Viewer);
        Assert.Equal(idle, Activity());
        using (var login = await accounts.AuthenticateAsync(context)) Assert.NotNull(login);
        Assert.True(Activity() >= creation);
        app.Write(tx => tx.Execute("UPDATE tenant_login_tokens SET last_used_at=now()-interval '91 days'"));
        Assert.Null(await accounts.PushPrincipalAsync(AccountSecrets.Hash(token), default));
        Assert.Null(await accounts.AuthenticateAsync(context));
        app.Write(tx => tx.Execute("UPDATE tenant_login_tokens SET last_used_at=now()"));
        Assert.NotNull(await accounts.PushPrincipalAsync(AccountSecrets.Hash(token), default));
        app.Write(tx => tx.Execute("DELETE FROM tenant_login_tokens WHERE digest=$1", AccountSecrets.Hash(token)));
        Assert.Null(await accounts.PushPrincipalAsync(AccountSecrets.Hash(token), default));
        Task<string> Remove(Guid account) => app.WriteAsync(async (tx, ct) =>
        {
            await using var command = tx.Command("SELECT foxwarm_remove_member($1)", account);
            return (string)(await command.ExecuteScalarAsync(ct))!;
        });
        Assert.Equal(["last", "removed"], (await Task.WhenAll(Remove(first), Remove(second))).Order());
        var data = JsonNode.Parse(app.Write(tx => (string)tx.Scalar("SELECT foxwarm_members()::text")!));
        Assert.Single(data!["members"]!.AsArray());
    }
}
