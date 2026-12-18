using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Postgres;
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
            context.Features.Set(BrowserPrincipal.Account(first));
            var sender = WebUiAccess.Sender(context.Request);
            Assert.Equal("administrator", (string?)sender["kind"]);
            Assert.Equal(first.ToString(), (string?)sender["accountId"]);
        }
        app.Write(tx => tx.Execute("UPDATE tenant_login_tokens SET last_used_at=now()-interval '2 hours'"));
        using (var login = await accounts.AuthenticateAsync(context)) Assert.NotNull(login);
        Assert.True(Activity() >= creation);
        app.Write(tx => tx.Execute("UPDATE tenant_login_tokens SET last_used_at=now()-interval '91 days'"));
        Assert.Null(await accounts.AuthenticateAsync(context));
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
