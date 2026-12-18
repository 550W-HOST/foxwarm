using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Transfer;
using static Foxwarm.Tests.AgentTransferHttpTests;
using static Foxwarm.Tests.Hosted.AgentTransferImportTests;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests.Hosted;

public sealed partial class AgentImportObjectTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Replanning_a_rolled_back_S3_import_under_a_new_name_charges_one_logical_copy(
        bool skipGrant
    )
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var bucket = await S3TestBucket.CreateAsync();
        using var temp = new TempDirectory();
        var settings = await ConfigureAsync(temp, bucket);
        var db = harness.Database;
        var admin = db.OpenApp(db.OperatorConnectionString);
        var id = await db.TenantIdAsync();
        var maintenance = new AgentBlobMaintenance(admin, settings);
        var large = new byte[3 * TransferReadStream.PartBytes + 5];
        new Random(5).NextBytes(large);
        var small = new byte[100];
        new Random(99).NextBytes(small);
        async IAsyncEnumerable<PortableEntry> Input()
        {
            await foreach (var row in Entries([Agent]))
                yield return row;
            yield return new(new PortableFile("f-00000", small.Length), new MemoryStream(small));
            yield return new(new PortableFile("large", large.Length), new MemoryStream(large));
        }
        var package = Path.Combine(temp.Path, "rename.fwagent");
        await using (var output = File.Create(package))
            await PortablePackage.WriteAsync(output, Header, Input());
        var bytes = new FileInfo(package).Length;
        await db.ExecuteOwnerAsync(
            $"UPDATE tenants SET limits=jsonb_build_object('agentImportBytes',{bytes})"
        );
        Task<HostedRuntimeHarness.Runtime> Start() =>
            harness.StartAsync(
                PostgresServer.Tenant,
                restartForTransfer: () => Task.CompletedTask,
                objects: settings
            );
        string path;
        async Task Commit(HttpClient client, JsonObject preview)
        {
            Assert.True(preview["planRevision"] != null, preview.ToJsonString());
            await Job(await client.PostAsJsonAsync(path + "/commit", Confirm(preview)));
            await AwaitHandoff(client, path);
        }
        await using (var owner = await Start())
        {
            var storage = (PostgresStorageContext)owner.Main.Sessions.Storage;
            await maintenance.AdvanceAsync(
                new(admin, id, storage.Database.Epoch),
                PostgresServer.Tenant,
                default
            );
            path = await HostedStartupTests.UploadReference(owner.Client, package);
            await Commit(owner.Client, await Plan(owner.Client, path, "previous"));
            Assert.Equal(
                1L,
                await db.ScalarAsync(
                    "SELECT count(*) FROM agent_blob_reservations r JOIN agent_transfer_jobs j ON r.claim=j.id"
                )
            );
            Assert.Equal(
                0L,
                await db.ScalarAsync("SELECT count(*) FROM agent_files WHERE agent='previous'")
            );
        }
        if (skipGrant)
        {
            var epoch = await db.TakeLeaseAsync(id, "skipped");
            var maintenanceDb = new TenantDb(admin, id, epoch);
            // Collection runs between grants, while the armed object is still
            // unreferenced by any Agent. It cannot become a deletion candidate.
            for (int i = 0; i < 2; i++)
                await maintenance.AdvanceAsync(maintenanceDb, PostgresServer.Tenant, default);
            Assert.Equal(
                1L,
                await db.ScalarAsync(
                    "SELECT count(*) FROM agent_blob_reservations WHERE claim IS NOT NULL AND gc_attempt IS NULL"
                )
            );
        }
        else
            await db.ExecuteOwnerAsync(
                """
                CREATE FUNCTION transfer_break_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
                    IF NEW.agent='previous' THEN RAISE EXCEPTION 'Simulate an aborted publication'; END IF; RETURN NEW;
                END $$;
                CREATE TRIGGER transfer_break BEFORE INSERT ON agent_files FOR EACH ROW EXECUTE FUNCTION transfer_break_publication();
                """
            );
        await using (var retry = await Start())
        {
            var failed = await Job(await retry.Client.GetAsync(path), HttpStatusCode.OK);
            Assert.Equal("failed", (string?)failed["state"]);
            Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM agent_import_charges"));
            Assert.Equal(
                0L,
                await db.ScalarAsync(
                    "SELECT count(*) FROM agent_blob_reservations WHERE claim IS NOT NULL"
                )
            );
            if (!skipGrant)
                await db.ExecuteOwnerAsync("DROP TRIGGER transfer_break ON agent_files");
            var fresh = await Job(
                await retry.Client.PostAsJsonAsync(path + "/retry", new { attempt = 1 })
            );
            using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(1));
            while ((string?)fresh["state"] == "validating")
            {
                await Task.Delay(80, timeout.Token);
                fresh = await Job(await retry.Client.GetAsync(path), HttpStatusCode.OK);
            }
            await Commit(retry.Client, await Plan(retry.Client, path, "other"));
        }
        await using var next = await Start();
        var status = await Job(await next.Client.GetAsync(path), HttpStatusCode.OK);
        Assert.True((string?)status["state"] == "complete", status.ToJsonString());
        Assert.Equal(1L, await db.ScalarAsync("SELECT count(*) FROM agent_import_charges"));
        var total = (long)
            (await db.ScalarAsync("SELECT sum(bytes)::bigint FROM agent_import_charges"))!;
        Console.Error.WriteLine($"[transfer] renamed: package={bytes}; total charged={total}.");
        Assert.InRange(total, large.Length + small.Length, bytes);
        var files = ((PostgresStorageContext)next.Main.Sessions.Storage).AgentFiles;
        Assert.Equal(large, (await files.ReadAsync("other", "large", default)).Bytes);
        Assert.False(files.FileExists("previous", "large"));
    }
}
