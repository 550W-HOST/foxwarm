using System.Diagnostics;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Postgres.Authority;
using Foxwarm.Sessions;
using Xunit.Abstractions;
using static Foxwarm.Tests.AgentTransferHttpTests;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Trait("Backend", "s3")]
public sealed class AgentTransferCapacityTests(ITestOutputHelper output)
{
    [Fact]
    public async Task Large_cold_Session_and_a_multi_hundred_MiB_package_stream_to_object_storage()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var bucket = await S3TestBucket.CreateAsync();
        await using var runtime = await harness.StartAsync(PostgresServer.Tenant);
        var storage = Assert.IsType<PostgresStorageContext>(runtime.Main.Sessions.Storage);
        using var temp = new TempDirectory();
        var gateway = await S3Server.SharedAsync();
        var settings = bucket.Settings with
        {
            AccessKeyIdFile = Path.Combine(temp.Path, "access"),
            SecretAccessKeyFile = Path.Combine(temp.Path, "secret"),
        };
        File.WriteAllText(settings.AccessKeyIdFile, gateway.AccessKey);
        File.WriteAllText(settings.SecretAccessKeyFile, gateway.SecretKey);
        await storage.UseS3BlobsAsync(settings, PostgresServer.Tenant, default);
        var admin = harness.Database.OpenApp(harness.Database.OperatorConnectionString);
        await new AgentBlobMaintenance(admin, settings).AdvanceAsync(
            new(admin, storage.Database.TenantId, storage.Database.Epoch),
            PostgresServer.Tenant,
            default
        );
        var sessionBytes = await SeedColdAgentAsync(storage);
        await MeasureExportAsync(runtime, bucket, sessionBytes);
    }

    internal static async Task<int> SeedColdAgentAsync(
        PostgresStorageContext storage,
        bool distinctFiles = false
    )
    {
        const int MiB = 1 << 20;
        var raw = JsonNode
            .Parse(
                """
                {"id":"book","agent":"main","sessionStateVersion":1,"history":null,"busy":false,
                 "queue":[],"nextMessageSeq":17,"nextBlockId":1,"meta":{"lastMessageTime":16,"messageCount":16}}
                """
            )!
            .AsObject();
        var input = Enumerable
            .Range(1, 16)
            .Select(seq => new SessionSegmentPiece(
                1,
                JsonData.SerializeToUtf8Bytes(
                    new JsonArray(
                        new JsonObject
                        {
                            ["role"] = "user",
                            ["parts"] = new JsonArray(
                                new JsonObject { ["text"] = new string('a', 1_000_000) }
                            ),
                            ["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = seq },
                        }
                    )
                )
            ))
            .ToArray();
        await storage.Database.WriteAsync(
            async (tx, token) =>
                await PgSessionRows.CommitAsync(
                    tx,
                    "book",
                    null,
                    0,
                    input,
                    PgSessionEnvelope.Encode(raw),
                    Guid.NewGuid(),
                    true,
                    token
                )
        );
        Assert
            .IsType<PgSessionCatalog>(storage.Catalog)
            .Upsert([new JsonObject { ["id"] = "book", ["agent"] = "main" }]);
        var file = new byte[8 * MiB];
        new Random(7).NextBytes(file);
        for (int i = 0; i < 40; i++)
        {
            if (distinctFiles)
                file[0] = (byte)i;
            await storage.AgentFiles!.WriteAsync("main", "data-" + i, file, null, default);
        }
        return input.Sum(item => item.Records.Length);
    }

    private async Task MeasureExportAsync(
        HostedRuntimeHarness.Runtime runtime,
        S3TestBucket bucket,
        int sessionBytes
    )
    {
        const int MiB = 1 << 20;
        var clock = Stopwatch.StartNew();
        using var process = Process.GetCurrentProcess();
        var baseline = process.WorkingSet64;
        var peak = baseline;
        var bytes = 0L;
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(10));
        var job = await Job(await runtime.Client.PostAsJsonAsync(Endpoint, Request("main")));
        var path = Endpoint + "/" + job["id"];
        while (job["state"]!.ToString() is "queued" or "exporting")
        {
            await Task.Delay(200, timeout.Token);
            process.Refresh();
            peak = Math.Max(peak, process.WorkingSet64);
            job = await Job(
                await runtime.Client.GetAsync(path, timeout.Token),
                System.Net.HttpStatusCode.OK
            );
        }
        Assert.True((string?)job["state"] == "ready", job.ToJsonString());
        using var body = await runtime.Client.GetStreamAsync(path + "/content", timeout.Token);
        var buffer = new byte[65536];
        int size;
        while ((size = await body.ReadAsync(buffer, timeout.Token)) != 0)
        {
            bytes += size;
            if (bytes % MiB < size)
            {
                process.Refresh();
                peak = Math.Max(peak, process.WorkingSet64);
            }
        }
        output.WriteLine(
            $"Session: {sessionBytes} bytes; package: {bytes} bytes; elapsed: {clock.Elapsed}; test host RSS before: {baseline / MiB} MiB, peak during export and download: {peak / MiB} MiB."
        );
        Assert.Equal((long)job["bytes"]!, bytes);
        Assert.True(bytes > 320L * MiB);
        Assert.True(
            await bucket.Client.GetObjectMetadataAsync(
                bucket.Name,
                $"t/{PostgresServer.Tenant}/agent-transfers/{job["id"]}/1/0"
            )
                is { ContentLength: MiB }
        );
    }
}
