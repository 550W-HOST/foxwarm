using System.Net;
using System.Net.Http.Json;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Transfer;
using Npgsql;
using static Foxwarm.Tests.AgentTransferHttpTests;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests.Hosted;

public sealed partial class AgentTransferImportTests
{
    [Theory]
    [InlineData("claim")]
    [InlineData("commit")]
    [InlineData("lost-reply")]
    [InlineData("lost-connection")]
    public async Task Tenant_takeover_resolves_an_interrupted_publication_from_the_receipt(
        string point
    )
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        string path;
        await using (var owner = await Start(harness))
        {
            path = await Upload(owner.Client, await File.ReadAllBytesAsync(MainSample));
            var preview = await Plan(owner.Client, path, "previous");
            await Job(await owner.Client.PostAsJsonAsync(path + "/commit", Confirm(preview)));
            await AwaitHandoff(owner.Client, path);
        }
        var db = harness.Database;
        var id = await db.TenantIdAsync();
        var epoch = await db.TakeLeaseAsync(id, "incoming");
        await using var proxy = PgTcpProxy.For(db.AppConnectionString);
        var app = db.OpenApp(
            new NpgsqlConnectionStringBuilder(proxy.Route(db.AppConnectionString))
            {
                Pooling = false,
                Timeout = 3,
                CommandTimeout = 5,
            }.ConnectionString
        );
        using var temp = new TempDirectory();
        await using var boot = new PostgresStorageContext(new TenantDb(app, id, epoch), temp.Path);
        var store = new PgTransferStore(boot);
        // Block at the actual database boundary. Deferred triggers run after PostgreSQL
        // has received COMMIT, allowing the relay to cut only the reply. The database
        // lock is released through an independent administrator connection.
        var before = point == "claim";
        var lost = point is "lost-reply" or "lost-connection";
        const int key = 241532;
        await db.ExecuteOwnerAsync(
            $"""
            CREATE FUNCTION transfer_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
                PERFORM pg_advisory_xact_lock({key}); RETURN NEW;
            END $$;
            CREATE {(lost ? "CONSTRAINT" : "")} TRIGGER barrier AFTER INSERT ON {(
                before ? "agent_files" : "agent_import_charges"
            )}
                {(lost ? "DEFERRABLE INITIALLY DEFERRED" : "")} FOR EACH ROW
                WHEN ({(
                before ? "NEW.agent='previous'" : "NEW.job_id IS NOT NULL"
            )}) EXECUTE FUNCTION transfer_barrier();
            """
        );
        await using var block = new NpgsqlConnection(db.SuperuserConnectionString);
        await block.OpenAsync();
        await new NpgsqlCommand($"SELECT pg_advisory_lock({key})", block).ExecuteNonQueryAsync();
        using var until = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        using var lifetime = new CancellationTokenSource();
        var activation = Task.Run(() => store.ActivateAsync(lifetime.Token));
        int? pid;
        while (
            (
                pid =
                    await db.ScalarAsync(
                        $"SELECT pid FROM pg_locks WHERE locktype='advisory' AND NOT granted AND objid={key}"
                    ) as int?
            ) == null
        )
        {
            if (activation.IsCompleted)
            {
                await activation;
                Assert.Fail("Activation exited before the database boundary.");
            }
            await Task.Delay(50, until.Token);
        }
        Assert.Equal(
            0L,
            await db.ScalarAsync("SELECT count(*) FROM agent_files WHERE agent='previous'")
        );
        if (lost)
        {
            if (point == "lost-connection")
                proxy.Partition();
            else
                proxy.HoldExisting(toServer: false, toClient: true);
        }
        else
        {
            boot.Database.Close();
            Assert.True((bool)(await db.ScalarAsync("SELECT pg_terminate_backend($1)", pid))!);
            lifetime.Cancel();
        }
        await new NpgsqlCommand($"SELECT pg_advisory_unlock({key})", block).ExecuteNonQueryAsync();
        if (lost)
        {
            while (
                await db.ScalarAsync("SELECT receipt::jsonb->>'state' FROM agent_transfer_jobs")
                    is not "complete"
            )
                await Task.Delay(30, until.Token);
            proxy.SeverAll();
            if (point == "lost-connection")
                await Assert.ThrowsAsync<CommitOutcomeUnknownException>(() =>
                    activation.WaitAsync(until.Token)
                );
            else
                await activation.WaitAsync(until.Token);
        }
        else
            await Assert.ThrowsAnyAsync<Exception>(() => activation.WaitAsync(until.Token));
        proxy.Heal();
        await using var next = await Start(harness);
        var status = await Job(await next.Client.GetAsync(path), HttpStatusCode.OK);
        Assert.Equal(lost ? "complete" : "failed", (string?)status["state"]);
        Assert.Equal(lost, next.Main.Sessions.Catalog.Get("previous/work") != null);
        Assert.Equal(
            lost ? 1L : 0L,
            await db.ScalarAsync("SELECT count(*) FROM agent_import_charges")
        );
        Assert.Equal(lost ? 1L : 0L, await db.ScalarAsync("SELECT count(*) FROM tasks"));
    }
}
