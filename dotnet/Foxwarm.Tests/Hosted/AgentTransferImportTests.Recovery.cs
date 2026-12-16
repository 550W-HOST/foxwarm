using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Transfer;
using Npgsql;
using static Foxwarm.Tests.AgentTransferHttpTests;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests.Hosted;

public sealed partial class AgentTransferImportTests
{
    [Theory]
    [InlineData("before-confirmation")]
    [InlineData("after-confirmation")]
    [InlineData("limits")]
    [InlineData("corrupt-stage")]
    [InlineData("corrupt-readback")]
    [InlineData("deadline")]
    public async Task Destination_races_never_publish_part_of_an_Agent(string failure)
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        var db = harness.Database;
        string path;
        await using (var owner = await Start(harness))
        {
            var client = owner.Client;
            var sessions = owner.Main.Sessions;
            await sessions.CreateNamedAsync("main", "retained", null, null);
            path = await Upload(client, await File.ReadAllBytesAsync(MainSample));
            var preview = await Plan(client, path, "previous");
            if (failure == "before-confirmation")
                await sessions.CreateAgentAsync("previous", false);
            var commit = Confirm(preview);
            var response = await client.PostAsJsonAsync(path + "/commit", commit);
            if (failure == "before-confirmation")
            {
                await Job(response, HttpStatusCode.Conflict);
                var blocked = await Plan(client, path, "previous");
                Assert.Null(blocked["planRevision"]);
                Assert.Equal(
                    "agent_conflict",
                    (string?)Assert.Single(blocked["report"]!["conflicts"]!.AsArray())!["code"]
                );
                return;
            }
            await Job(response);
            await AwaitHandoff(client, path);
            if (failure == "after-confirmation")
                await sessions.CreateAgentAsync("previous", false);
        }
        if (failure == "limits")
            await db.ExecuteOwnerAsync("UPDATE tenants SET limits='{\"agentImportBytes\":10}'");
        if (failure is "corrupt-stage" or "deadline")
        {
            var id = await db.TenantIdAsync();
            var injector = new TenantDb(
                db.OpenApp(db.SuperuserConnectionString),
                id,
                (long)
                    (
                        await db.ScalarAsync(
                            "SELECT epoch FROM tenant_leases WHERE tenant_id=$1",
                            id
                        )
                    )!
            );
            injector.Write(tx =>
                tx.Execute(
                    failure == "corrupt-stage"
                        ? "UPDATE agent_transfer_stage SET value='{}' WHERE kind='agent'"
                        : "UPDATE agent_transfer_jobs SET receipt=jsonb_set(receipt::jsonb,'{import,approval,startBy}','1')::text"
                )
            );
        }
        if (failure == "corrupt-readback")
            await db.ExecuteOwnerAsync(
                """
                CREATE FUNCTION transfer_corrupt_note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.text:='changed'; RETURN NEW; END $$;
                CREATE TRIGGER transfer_corrupt BEFORE INSERT ON task_notes FOR EACH ROW EXECUTE FUNCTION transfer_corrupt_note();
                """
            );
        await using var next = await Start(harness);
        var failed = await Job(await next.Client.GetAsync(path), HttpStatusCode.OK);
        Assert.True((string?)failed["state"] == "failed", failed.ToJsonString());
        if (failure is "corrupt-stage" or "corrupt-readback")
            Assert.Equal("publication_failed", (string?)failed["error"]!["code"]);
        var storage = (PostgresStorageContext)next.Main.Sessions.Storage;
        Assert.NotNull(next.Main.Sessions.Catalog.Get("retained"));
        Assert.Null(next.Main.Sessions.Catalog.Get("previous/work"));
        Assert.False(storage.AgentFiles.FileExists("previous", "docs/raw"));
        Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM agent_import_charges"));
        Assert.Equal(
            0L,
            await db.ScalarAsync(
                "SELECT count(*) FROM archive_branches WHERE session_id LIKE 'previous/%'"
            )
        );
        Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM tasks"));
        Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM session_id_reservations"));
        if (failure == "limits")
        {
            var retry = await Job(
                await next.Client.PostAsJsonAsync(path + "/retry", new { attempt = 1 })
            );
            Assert.Equal(2, (int)retry["attempt"]!);
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            do
            {
                await Task.Delay(50, limit.Token);
                retry = await Job(await next.Client.GetAsync(path), HttpStatusCode.OK);
            } while ((string?)retry["state"] == "validating");
            Assert.Contains(
                retry["report"]!["conflicts"]!.AsArray(),
                row => (string?)row!["code"] == "quota_exceeded"
            );
            Assert.Null(retry["planRevision"]);
        }
        await Job(await next.Client.DeleteAsync(path));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Revoking_the_confirming_login_stops_application_on_the_next_grant(
        bool removeMember
    )
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var front = await TenantFront.StartAsync();
        front.AccountsOrigin = new("https://accounts.test");
        string path;
        await using (
            var owner = await harness.StartAsync(
                PostgresServer.Tenant,
                front,
                restartForTransfer: () => Task.CompletedTask
            )
        )
        {
            var storage = (PostgresStorageContext)owner.Main.Sessions.Storage;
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
            using var client = front.Client(
                HostedRuntimeHarness.Host(PostgresServer.Tenant),
                login
            );
            path = await Upload(client, await File.ReadAllBytesAsync(MainSample));
            var preview = await Plan(client, path, "previous");
            await Job(await client.PostAsJsonAsync(path + "/commit", Confirm(preview)));
            await AwaitHandoff(client, path);
            using var revoke = removeMember
                ? await owner.Client.DeleteAsync("api/setup/members/" + account)
                : await client.PostAsync("api/auth/signout", null);
            revoke.EnsureSuccessStatusCode();
        }
        await using var next = await Start(harness);
        var failed = await Job(await next.Client.GetAsync(path), HttpStatusCode.OK);
        Assert.Equal("failed", (string?)failed["state"]);
        Assert.Equal("permission_denied", (string?)failed["error"]!["code"]);
        Assert.Null(next.Main.Sessions.Catalog.Get("previous/work"));
    }
}
