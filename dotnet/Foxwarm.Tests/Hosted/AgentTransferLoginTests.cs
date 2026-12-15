using System.Net;
using System.Net.Http.Json;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Postgres;
using static Foxwarm.Tests.AgentTransferHttpTests;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class AgentTransferLoginTests
{
    [Theory]
    [InlineData("signout")]
    [InlineData("member")]
    [InlineData("rotate")]
    public async Task Losing_the_current_login_interrupts_a_live_download(string reason)
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var front = await TenantFront.StartAsync();
        front.AccountsOrigin = new("https://accounts.test");
        await using var one = await harness.StartAsync(PostgresServer.Tenant, front);
        var storage = Assert.IsType<PostgresStorageContext>(one.Main.Sessions.Storage);
        var id = storage.Database.TenantId;
        var account = Guid.NewGuid();
        var another = Guid.NewGuid();
        await harness.Database.ExecuteOwnerAsync(
            $"""
            INSERT INTO accounts(account_id,display_name) VALUES ('{account}','first'),('{another}','second');
            INSERT INTO tenant_members(tenant_id,account_id) VALUES ({id},'{account}'),({id},'{another}');
            """
        );
        var login = "fwlogin_" + AccountSecrets.New();
        storage.Database.Write(tx =>
            tx.Execute(
                "INSERT INTO tenant_login_tokens(account_id,digest) VALUES($1,$2)",
                account,
                AccountSecrets.Hash(login)
            )
        );
        using var client = front.Client(HostedRuntimeHarness.Host(PostgresServer.Tenant), login);
        // Keep more than the loopback socket can buffer so revocation crosses an active send.
        var bytes = new byte[16 * 1024 * 1024];
        new Random(91).NextBytes(bytes);
        await storage.AgentFiles!.WriteAsync("main", "large", bytes, null, default);
        var ready = await Finish(
            client,
            await Job(await client.PostAsJsonAsync(Endpoint, Request("main")))
        );
        var url = Endpoint + "/" + ready["id"] + "/content";
        var reading = reason == "rotate" ? one.Client : client;
        using var response = await reading.GetAsync(url, HttpCompletionOption.ResponseHeadersRead);
        response.EnsureSuccessStatusCode();
        if (reason == "rotate")
            Assert.IsType<PgInstanceCredentials>(storage.Credentials).RevokeStreams();
        else
        {
            using var revoked =
                reason == "signout"
                    ? await client.PostAsync("api/auth/signout", null)
                    : await one.Client.DeleteAsync("api/setup/members/" + account);
            revoked.EnsureSuccessStatusCode();
            Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(url)).StatusCode);
        }
        using var body = await response.Content.ReadAsStreamAsync();
        await Assert.ThrowsAnyAsync<IOException>(() => body.CopyToAsync(Stream.Null));
        var unaffected = reason == "rotate" ? client : one.Client;
        using var head = await unaffected.SendAsync(new(HttpMethod.Head, url));
        head.EnsureSuccessStatusCode();
    }
}
