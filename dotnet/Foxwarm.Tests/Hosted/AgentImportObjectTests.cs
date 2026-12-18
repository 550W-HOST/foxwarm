using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Transfer;
using static Foxwarm.Tests.AgentTransferHttpTests;
using static Foxwarm.Tests.Hosted.AgentTransferImportTests;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Trait("Backend", "s3")]
[Collection("Transfer process environment")]
public sealed partial class AgentImportObjectTests
{
    private static async Task<Foxwarm.Hosted.Blobs.S3BlobSettings> ConfigureAsync(
        TempDirectory temp,
        S3TestBucket bucket
    )
    {
        var gateway = await S3Server.SharedAsync();
        var settings = bucket.Settings with
        {
            AccessKeyIdFile = Path.Combine(temp.Path, "access"),
            SecretAccessKeyFile = Path.Combine(temp.Path, "secret"),
        };
        File.WriteAllText(settings.AccessKeyIdFile, gateway.AccessKey);
        File.WriteAllText(settings.SecretAccessKeyFile, gateway.SecretKey);
        return settings;
    }

    [Fact]
    public async Task Aborted_objects_release_import_allowance_and_reuse_the_verified_inline_spill()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var bucket = await S3TestBucket.CreateAsync();
        using var temp = new TempDirectory();
        var settings = await ConfigureAsync(temp, bucket);
        var db = harness.Database;
        var admin = db.OpenApp(db.OperatorConnectionString);
        var id = await db.TenantIdAsync();
        var maintenance = new AgentBlobMaintenance(admin, settings);
        var png = ImageCodecTests.Raster(SkiaSharp.SKEncodedImageFormat.Png);
        var image = new PortableMedia(Hash(png) + ".png", "image/png", png.Length);
        var audioBytes = AudioClipTests.Wav(1);
        var audio = new PortableMedia(Hash(audioBytes) + ".wav", "audio/wav", audioBytes.Length);
        var small = new byte[PgAgentFileStore.InlineBytes];
        var large = new byte[2 * TransferReadStream.PartBytes + 17];
        new Random(12).NextBytes(small);
        new Random(13).NextBytes(large);
        var visible = JsonNode
            .Parse(
                $$"""
                {"role":"model","parts":[{"imageMeta":{"origin":"generated"},"inlineDataRef":{
                "blobId":"{{image.BlobId}}","sha256":"{{Hash(
                    png
                )}}","mimeType":"image/png","byteLength":{{png.Length}},"width":3,"height":2} }]}
                """
            )!
            .AsObject();
        var old = JsonNode
            .Parse(
                $$"""
                {"role":"user","parts":[{"audioRef":{"blobId":"{{audio.BlobId}}","sha256":"{{Hash(
                    audioBytes
                )}}",
                "mimeType":"audio/wav","sizeBytes":{{audioBytes.Length}},"durationMs":1000} }]}
                """
            )!
            .AsObject();
        async IAsyncEnumerable<PortableEntry> Input()
        {
            await foreach (
                var entry in Entries([
                    Agent,
                    new PortableMember("a", "main", [], null, null, false, false, null),
                    new PortableMessage("a", "main", 1, 1, "user", old),
                    new PortableMessage("a", "main", 2, 2, "model", visible),
                    new PortableAuthority("a", "main", 1, 1, 2, 3, 1, null, null, null, null),
                    new PortableHistory("a", 0, visible),
                ])
            )
                yield return entry;
            for (int i = 0; i < 129; i++)
                yield return new(
                    new PortableFile("file-" + i.ToString("D3"), small.Length),
                    new MemoryStream(small)
                );
            yield return new(new PortableFile("large", large.Length), new MemoryStream(large));
            yield return new(audio, new MemoryStream(audioBytes));
            yield return new(image, new MemoryStream(png));
        }
        var package = Path.Combine(temp.Path, "media.fwagent");
        await using (var output = File.Create(package))
            await PortablePackage.WriteAsync(output, Header, Input());
        string path;
        JsonObject firstConfirmation;
        const string tenant = PostgresServer.Tenant;
        Task<HostedRuntimeHarness.Runtime> Start() =>
            harness.StartAsync(
                tenant,
                restartForTransfer: () => Task.CompletedTask,
                objects: settings
            );
        await using (var owner = await Start())
        {
            var context = (PostgresStorageContext)owner.Main.Sessions.Storage;
            await maintenance.AdvanceAsync(new(admin, id, context.Database.Epoch), tenant, default);
            path = await HostedStartupTests.UploadReference(owner.Client, package);
            var preview = await Plan(owner.Client, path, "previous");
            Assert.Equal(0, (int)preview["report"]!["conflictCount"]!);
            await DuringPreparation(
                db,
                owner.Client,
                path,
                Confirm(preview),
                () => harness.InstallModelsAsync(owner)
            );
            var parked = await WaitForPhase(owner.Client, path, "preview");
            Assert.Equal("stale_plan", (string?)parked["error"]!["code"]);
            Task<object?> Claims() =>
                db.ScalarAsync(
                    "SELECT string_agg(xmin::text,',' ORDER BY object_key) FROM agent_blob_reservations WHERE claim IS NOT NULL"
                );
            var before = await Claims();
            Assert.NotNull(before);
            firstConfirmation = Confirm(parked);
            Task<long> MediaRoots() =>
                admin.ClusterAsync(
                    (tx, ct) =>
                        Task.FromResult(
                            (long)
                                tx.Scalar(
                                    "SELECT count(*) FROM foxwarm_blob_roots($1) r WHERE r=ANY($2)",
                                    id,
                                    new[] { Hash(png), Hash(audioBytes) }
                                )!
                        ),
                    default
                );
            Assert.Equal(2L, await MediaRoots());
            await Job(await owner.Client.PostAsJsonAsync(path + "/commit", firstConfirmation));
            await AwaitHandoff(owner.Client, path);
            Assert.Equal(before, await Claims());
            Assert.Equal(2L, await MediaRoots());
        }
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
            var status = await Job(await retry.Client.GetAsync(path), HttpStatusCode.OK);
            Assert.Equal("failed", (string?)status["state"]);
            var storage = (PostgresStorageContext)retry.Main.Sessions.Storage;
            Assert.False(storage.AgentFiles.FileExists("previous", "large"));
            Assert.Equal(png, await storage.ImageBlobs.ReadAllAsync(image.BlobId, default));
            Assert.Equal(audioBytes, await storage.ImageBlobs.ReadAllAsync(audio.BlobId, default));
            Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM agent_import_charges"));
            Assert.Equal(
                0L,
                await db.ScalarAsync(
                    "SELECT count(*) FROM agent_blob_reservations WHERE claim IS NOT NULL"
                )
            );
            await db.ExecuteOwnerAsync("DROP TRIGGER transfer_break ON agent_files");
            var fresh = await Job(
                await retry.Client.PostAsJsonAsync(path + "/retry", new { attempt = 1 })
            );
            using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(1));
            do
            {
                await Task.Delay(100, timeout.Token);
                fresh = await Job(await retry.Client.GetAsync(path), HttpStatusCode.OK);
            } while ((string?)fresh["state"] == "validating");
            Assert.True((string?)fresh["state"] == "preview", fresh.ToJsonString());
            Assert.Equal(
                "preview",
                (string?)
                    (
                        await Job(
                            await retry.Client.PostAsJsonAsync(path + "/commit", firstConfirmation)
                        )
                    )["state"]
            );
            firstConfirmation["planRevision"] = fresh["planRevision"]!.DeepClone();
            var duplicate = await Job(
                await retry.Client.PostAsJsonAsync(path + "/commit", firstConfirmation),
                HttpStatusCode.Conflict
            );
            Assert.Equal("request_conflict", (string?)duplicate["code"]);
            await Job(await retry.Client.PostAsJsonAsync(path + "/commit", Confirm(fresh)));
            await AwaitHandoff(retry.Client, path);
        }
        await using (var next = await Start())
        {
            var storage = (PostgresStorageContext)next.Main.Sessions.Storage;
            var status = await Job(await next.Client.GetAsync(path), HttpStatusCode.OK);
            Assert.True((string?)status["state"] == "complete", status.ToJsonString());
            Assert.Equal(
                128L,
                await db.ScalarAsync(
                    "SELECT count(*) FROM agent_files WHERE agent='previous' AND inline IS NOT NULL"
                )
            );
            Assert.Equal(
                2L,
                await db.ScalarAsync(
                    "SELECT count(*) FROM agent_files WHERE agent='previous' AND blob_key IS NOT NULL"
                )
            );
            Assert.Equal(1L, await db.ScalarAsync("SELECT count(*) FROM agent_import_charges"));
            Assert.True(
                (long)(await db.ScalarAsync("SELECT bytes FROM agent_import_charges"))!
                    > 129L * small.Length + large.Length
            );
            Assert.Equal(
                small,
                (await storage.AgentFiles.ReadAsync("previous", "file-128", default)).Bytes
            );
            Assert.Equal(
                large,
                (await storage.AgentFiles.ReadAsync("previous", "large", default)).Bytes
            );
            Assert.Equal(png, await storage.ImageBlobs.ReadAllAsync(image.BlobId, default));
        }
    }
}
