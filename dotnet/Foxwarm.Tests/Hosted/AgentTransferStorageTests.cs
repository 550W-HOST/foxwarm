using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Autonomous;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Runtimes;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Transfer;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class AgentTransferStorageTests
{
    internal static TransferJob StartJob() =>
        new(
            Guid.NewGuid(),
            Guid.NewGuid(),
            "instance:",
            "main",
            "backup",
            1,
            TransferJob.Now,
            TransferJob.Now,
            null,
            "exporting",
            new("writing")
        );

    internal static OperatorStore Maintenance(HostedTestDatabase db) =>
        new(db.OpenApp(db.OperatorConnectionString), HostedTestBackend.Kek);

    [Fact]
    public async Task Reservation_shrinks_only_on_seal_and_outstanding_cleanup_stays_charged()
    {
        using var root = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var jobs =
            new List<(PostgresStorageContext Context, PgTransferStore Store, TransferJob Job)>();
        for (int i = 0; i < 5; i++)
        {
            var name = "space" + i;
            await db.ExecuteOwnerAsync(
                $"INSERT INTO tenants(name) VALUES ('{name}'); INSERT INTO tenant_leases(tenant_id) SELECT tenant_id FROM tenants WHERE name='{name}'"
            );
            var id = await db.TenantIdAsync(name);
            var tenant = new PostgresStorageContext(
                new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id)),
                Path.Combine(root.Path, name)
            );
            jobs.Add((tenant, new(tenant), StartJob()));
        }
        try
        {
            foreach (var pair in jobs.Take(4))
                pair.Store.Save(pair.Job);
            var first = jobs.First();
            var fifth = jobs.Last();
            Assert.Equal(
                "job_occupied",
                Assert.Throws<TransferError>(() => first.Store.Save(StartJob())).Code
            );
            Assert.Equal(
                "capacity",
                Assert.Throws<TransferError>(() => fifth.Store.Save(fifth.Job)).Code
            );
            first.Store.Save(first.Job.End("failed"));
            Assert.Equal(
                "capacity",
                Assert.Throws<TransferError>(() => fifth.Store.Save(fifth.Job)).Code
            );
            await Maintenance(db).MaintainTransfersAsync(default);
            fifth.Store.Save(fifth.Job);
            fifth.Store.Save(
                fifth.Job with
                {
                    State = "ready",
                    Bytes = 187,
                    ExpiresAt = TransferJob.Now + 240000,
                }
            );
            Assert.Equal(
                187L,
                await db.ScalarAsync(
                    "SELECT reserved FROM operator_transfers WHERE job_id=$1",
                    fifth.Job.Id
                )
            );
            Assert.Null(jobs[2].Store.Get(fifth.Job.Id));
        }
        finally
        {
            foreach (var pair in jobs)
                await pair.Context.DisposeAsync();
        }
    }

    [Theory]
    [InlineData("sleeping")]
    [InlineData("suspended")]
    [InlineData("takeover")]
    public async Task Operator_cleanup_runs_without_waking_the_serving_owner(string scenario)
    {
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await db.TenantIdAsync();
        await using var storage = new PostgresStorageContext(
            new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id)),
            temp.Path
        );
        var store = new PgTransferStore(storage);
        var job = StartJob();
        store.Save(job);
        var bytes = "payload"u8.ToArray();
        await store.WritePartAsync(job, 0, bytes, SHA256.HashData(bytes), default);
        store.Details(
            job,
            0,
            new JsonArray(new JsonObject { ["kind"] = "secret", ["name"] = "label" })
        );
        var op = Maintenance(db);
        await op.MaintainTransfersAsync(default);
        var readBack = new byte[bytes.Length];
        Assert.Equal(bytes.Length, await store.ReadPartAsync(job, 0, readBack, default));
        Assert.Equal(bytes, readBack);
        if (scenario == "takeover")
        {
            await db.TakeLeaseAsync(id, "next-owner");
            Assert.Throws<TenantFencedException>(() => store.Save(job));
        }
        else
        {
            store.Save(
                job with
                {
                    State = "ready",
                    Bytes = bytes.Length,
                    ExpiresAt = TransferJob.Now - 100,
                }
            );
            await db.ExecuteOwnerAsync(
                "UPDATE tenant_leases SET owner_replica=NULL,state='released',expires_at=clock_timestamp()"
            );
            if (scenario == "suspended")
                await db.ExecuteOwnerAsync("UPDATE tenants SET state='suspended'");
        }
        await op.MaintainTransfersAsync(default);
        await op.MaintainTransfersAsync(default);
        var observed = await db.OpenOwner()
            .ClusterAsync(
                async (tx, ct) =>
                {
                    await tx.ExecuteAsync(
                        "SELECT set_config('foxwarm.tenant',$1,true)",
                        ct,
                        id.ToString()
                    );
                    return (
                        Job: TransferJob.Parse(
                            (string)tx.Scalar("SELECT receipt FROM agent_transfer_jobs")!
                        ),
                        Parts: tx.Scalar("SELECT count(*) FROM agent_transfer_parts"),
                        Details: tx.Scalar("SELECT count(*) FROM agent_transfer_details")
                    );
                },
                default
            );
        Assert.Equal(scenario == "takeover" ? "failed" : "expired", observed.Job.State);
        Assert.True(observed.Job.Retryable);
        Assert.Null(observed.Job.Report);
        Assert.Equal(0L, observed.Parts);
        Assert.Equal(0L, observed.Details);
        if (scenario != "takeover")
            Assert.Equal(
                "released",
                await db.ScalarAsync("SELECT state FROM tenant_leases WHERE tenant_id=$1", id)
            );
    }

    [Fact]
    public async Task Overdue_cleanup_preserves_the_crashed_owner_for_autonomous_recovery()
    {
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await db.RegisterBootsAsync("replacement/boot");
        var app = db.OpenApp();
        var id = await db.TenantIdAsync();
        await using var storage = new PostgresStorageContext(
            new TenantDb(app, id, await db.TakeLeaseAsync(id)),
            temp.Path
        );
        var store = new PgTransferStore(storage);
        var job = StartJob();
        store.Save(job);
        store.Save(job.End("failed"));
        await db.ExecuteOwnerAsync(
            "UPDATE tenant_leases SET expires_at=now()-interval '1 minute'; UPDATE operator_transfers SET due=now()-interval '1 minute'"
        );
        var scanner = new Wakeups(
            app,
            TimeSpan.FromMinutes(1),
            "general",
            2,
            (_, _, _) => Task.FromResult(true),
            (_, _, _) => Task.CompletedTask,
            Assert.Fail
        );
        var candidate = Assert.Single(await scanner.ReadAsync(ActivationCause.Recovery, default));
        var op = Maintenance(db);
        await op.MaintainTransfersAsync(default);
        Assert.Equal(
            candidate,
            Assert.Single(await scanner.ReadAsync(ActivationCause.Recovery, default))
        );
        var usage = (await op.PlacementAsync(default))["transfers"]!;
        Assert.Equal(1, (int)usage["overdueJobs"]!);
        Assert.Equal(512L << 20, (long)usage["reservedBytes"]!);
        Assert.True((long)usage["oldestOverdueSeconds"]! >= 60);
        await db.TakeLeaseAsync(id, "replacement/boot");
        await op.MaintainTransfersAsync(default);
        var cleared = (await op.PlacementAsync(default))["transfers"]!;
        foreach (var field in new[] { "reservedBytes", "overdueJobs", "oldestOverdueSeconds" })
            Assert.Equal(0L, (long)cleared[field]!);
    }
}
