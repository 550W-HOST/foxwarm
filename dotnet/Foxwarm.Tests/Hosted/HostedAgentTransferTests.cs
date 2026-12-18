using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Postgres.Authority;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Sessions;
using Foxwarm.Transfer;
using static Foxwarm.Tests.AgentTransferHttpTests;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class HostedAgentTransferTests
{
    [Fact]
    public async Task A_deferred_report_still_blocks_migration_after_the_owner_changes()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using (var initial = await harness.StartAsync(PostgresServer.Tenant))
        {
            var sessions = initial.Main.Sessions;
            await sessions.CreateAgentAsync("previous", false);
            var (waiter, report) = await WaitForReports(sessions);
            Assert.True(await waiter.Entry.SaveLane.AdmitAsync(report, SaveKind.Strict));
            Assert.Empty(waiter.Entry.Snapshot().Queue);
        }
        await using var next = await harness.StartAsync(PostgresServer.Tenant);
        var job = await Finish(
            next.Client,
            await Job(await next.Client.PostAsJsonAsync(Endpoint, Request(mode: "migrate"))),
            "failed"
        );
        Assert.Equal("busy", (string?)job["error"]!["code"]);
        Assert.Equal(
            "previous/waiter",
            (string?)Assert.Single(job["error"]!["sessionIds"]!.AsArray())
        );
        Assert.DoesNotContain("early report", job.ToJsonString());
        Assert.True(await Frozen(next.Client, "previous"));
        var source = await next.Main.Sessions.RequiredAsync("previous/waiter");
        var deferred = source.Entry.Snapshot().Meta["wait"]!["waitAll"]![
            "deferredQueue"
        ]!.AsArray();
        Assert.Contains("early report", Assert.Single(deferred)!.ToJsonString());
    }

    [Theory]
    [InlineData("stored")]
    [InlineData("shared-part")]
    [InlineData("segments")]
    public async Task Authority_limits_identify_the_cold_Session(string limit)
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var runtime = await harness.StartAsync(PostgresServer.Tenant);
        var storage = Assert.IsType<PostgresStorageContext>(runtime.Main.Sessions.Storage);
        var raw = JsonNode
            .Parse(
                """
                {"id":"book","agent":"main","sessionStateVersion":1,"history":null,"busy":false,"queue":[]}
                """
            )!
            .AsObject();
        SessionSegmentPiece[] pieces = [];
        if (limit == "segments")
        {
            // Each segment fits a single record. Together they exceed the authority token budget.
            var numbers = string.Join(',', Enumerable.Repeat("0", 85_000));
            var segment = Encoding.UTF8.GetBytes(
                "[{\"role\":\"user\",\"parts\":[{\"text\":\"note\"}],\"values\":[" + numbers + "]}]"
            );
            pieces = [new(1, segment), new(1, segment), new(1, segment)];
        }
        else if (limit == "stored")
            raw["persistentMemorySnapshot"] = new string('x', PortableBounds.Authority);
        else
        {
            // One stored part is referenced twice in the reconstructed envelope.
            var text = new string('x', 9 * PortableBounds.MiB);
            raw["persistentMemorySnapshot"] = text;
            raw["systemPrompt"] = text;
        }
        await storage.Database.WriteAsync(
            async (tx, token) =>
                await PgSessionRows.CommitAsync(
                    tx,
                    "book",
                    null,
                    0,
                    pieces,
                    PgSessionEnvelope.Encode(raw),
                    Guid.NewGuid(),
                    true,
                    token
                )
        );
        Assert
            .IsType<PgSessionCatalog>(storage.Catalog)
            .Upsert([new JsonObject { ["id"] = "book", ["agent"] = "main" }]);
        var job = await Finish(
            runtime.Client,
            await Job(await runtime.Client.PostAsJsonAsync(Endpoint, Request("main"))),
            "failed"
        );
        var error = job["error"]!;
        Assert.Equal("invalid_package", (string?)error["code"]);
        Assert.Equal("book", (string?)Assert.Single(error["sessionIds"]!.AsArray()));
        Assert.Contains(limit == "segments" ? "250,000" : "16 MiB", (string?)error["error"]);
        Assert.False(await Frozen(runtime.Client, "main"));
    }

    [Fact]
    public async Task A_file_replaced_between_passes_even_with_identical_bytes_invalidates_the_snapshot()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var one = await harness.StartAsync(PostgresServer.Tenant);
        var storage = Assert.IsType<PostgresStorageContext>(one.Main.Sessions.Storage);
        var input = "revision"u8.ToArray();
        Task Write() => storage.AgentFiles!.WriteAsync("main", "notes", input, null, default);
        await Write();
        var store = new PgTransferStore(storage);
        var job = AgentTransferStorageTests.StartJob();
        store.Save(job);
        var failure = await Assert.ThrowsAsync<TransferError>(() =>
            one.Main.Sessions.ExportPortableAsync(
                job,
                store,
                progress =>
                {
                    if (progress.Phase == "checking")
                        Write().GetAwaiter().GetResult();
                },
                TimeSpan.Zero,
                default
            )
        );
        Assert.Equal("source_changed", failure.Code);
        Assert.False(await Frozen(one.Client, "main"));
    }

    [Fact]
    public async Task Export_a_serving_tenant_then_boot_its_standalone_Sessions()
    {
        using var temp = new TempDirectory();
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var one = await harness.StartAsync(PostgresServer.Tenant);
        await harness.InstallModelsAsync(one);
        await HostedRuntimeHarness.TurnsAsync(one.Client, "writing", 1);
        var data = new byte[TransferReadStream.PartBytes + 100];
        new Random(1).NextBytes(data);
        var storage = Assert.IsType<PostgresStorageContext>(one.Main.Sessions.Storage);
        await storage.AgentFiles!.WriteAsync("main", "notes", data, null, default);
        var request = Request("main", "migrate");
        var start = await Job(await one.Client.PostAsJsonAsync(Endpoint, request));
        var ready = await Finish(one.Client, start);
        Assert.True(await Frozen(one.Client, "main"));
        await CheckFrozenRoutes(one.Client, "main", "writing");
        var id = Endpoint + "/" + ready["id"];
        await using (var other = await harness.StartAsync("unrelated"))
            Assert.Equal(HttpStatusCode.NotFound, (await other.Client.GetAsync(id)).StatusCode);
        var path = Path.Combine(temp.Path, "received.fwagent");
        File.WriteAllBytes(path, await one.Client.GetByteArrayAsync(id + "/content"));
        var root = Path.Combine(temp.Path, "installation");
        await StandaloneTransfer.ConvertAsync(path, root, "incoming");
        await using var next = await StandaloneTransferTests.Boot(root);
        var owner = await next.Sessions.RequiredAsync("incoming/writing");
        Assert.Contains(
            "Turn 0",
            owner.Entry.Snapshot().History.Materialize().First().ToJsonString()
        );
        Assert.Equal(data, File.ReadAllBytes(Path.Combine(root, "agents", "incoming", "notes")));
        await Job(await one.Client.DeleteAsync(id));
        var maintenance = new OperatorStore(
            harness.Database.OpenApp(harness.Database.OperatorConnectionString),
            HostedTestBackend.Kek
        );
        await maintenance.MaintainTransfersAsync(default);
        await maintenance.MaintainTransfersAsync(default);
        Assert.Null(new PgTransferStore(storage).Occupied());
        Assert.True(await Frozen(one.Client, "main"));
    }
}
