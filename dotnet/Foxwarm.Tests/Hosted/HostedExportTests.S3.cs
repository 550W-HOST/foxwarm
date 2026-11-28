using Foxwarm.Hosted;
using Foxwarm.Hosted.Blobs;
using Foxwarm.Hosted.Export;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Secrets;
using Xunit;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Trait("Backend", "s3")]
public sealed class HostedExportS3Tests
{
    [Fact]
    public async Task Pending_S3_delete_claim_refuses_export_until_collection_finishes()
    {
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await using var bucket = await S3TestBucket.CreateAsync();
        var s3 = await S3Server.SharedAsync();
        var key = InstanceKeys.OpenOrCreate(Path.Combine(temp.Path, "kek"));
        var settings = bucket.Settings;
        var access = Path.Combine(temp.Path, "id");
        var secret = Path.Combine(temp.Path, "secret");
        await File.WriteAllTextAsync(access, s3.AccessKey);
        await File.WriteAllTextAsync(secret, s3.SecretKey);
        var deployment = Path.Combine(temp.Path, "deployment.yaml");
        await File.WriteAllTextAsync(deployment, $"""
            health:
              port: 39001
            blobs:
              backend: s3
              s3:
                endpoint: {s3.Endpoint}
                region: {S3Server.Region}
                bucket: {settings.Bucket}
                pathStyle: true
                accessKeyIdFile: {access}
                secretAccessKeyFile: {secret}
            """);
        var id = await db.TenantIdAsync();
        await db.ExecuteOwnerAsync($"""
            UPDATE tenants SET state='suspended' WHERE tenant_id={id};
            INSERT INTO operator_blob_gc(tenant_id,destination,store,key,token,deleting_version)
                VALUES ({id}, 'bucket', 'images', 'image.png', 'image', 'dispatched-version');
            """);
        var root = Path.Combine(temp.Path, "export");
        var error = new StringWriter();
        Task<int> Export() => HostedCli.RunAsync(["hosted", "export", "--tenant", PostgresServer.Tenant, "--data-root", root, "--deployment-config", deployment],
            TextWriter.Null, error, new Dictionary<string, string>
            {
                ["FOXWARM_DATABASE_URL"] = db.AppConnectionString, ["FOXWARM_MIGRATE_DATABASE_URL"] = db.OwnerConnectionString, ["FOXWARM_KEK_FILE"] = key.FilePath,
            });
        Assert.Equal(78, await Export());
        Assert.Contains("Finish the pending blob collection before exporting the tenant.", error.ToString());
        Assert.False(Path.Exists(root));
        await db.ExecuteOwnerAsync($"DELETE FROM operator_blob_gc WHERE tenant_id={id}");
        Assert.Equal(0, await Export());
        Assert.True(File.Exists(InstanceKeys.DefaultPath(root)));
    }

    [Fact]
    public async Task Exports_only_the_tenants_namespace_including_S3_backed_Agent_files()
    {
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var fixture = await ImportFixture.BuildAsync(temp.Path);
        var large = new byte[PgAgentFileStore.InlineBytes + 1];
        new Random(15).NextBytes(large);
        await File.WriteAllBytesAsync(Path.Combine(fixture.DataRoot, "agents/main/large"), large);
        await using var bucket = await S3TestBucket.CreateAsync();
        var server = await S3Server.SharedAsync();
        var settings = bucket.Settings with { AccessKeyIdFile = Path.Combine(temp.Path, "id"), SecretAccessKeyFile = Path.Combine(temp.Path, "secret") };
        await File.WriteAllTextAsync(settings.AccessKeyIdFile, server.AccessKey);
        await File.WriteAllTextAsync(settings.SecretAccessKeyFile, server.SecretKey);
        var backend = new BlobSettings(BlobBackend.S3, settings);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        using var stop = new CancellationTokenSource();
        var op = new OperatorStore(db.OpenApp(db.OperatorConnectionString), HostedTestBackend.Kek, settings);
        var loop = op.RunDeletionLoopAsync(stop.Token);
        try
        {
            var imported = await HostedImportTests.RunAsync(db, fixture.DataRoot, PostgresServer.Tenant, temp.Path, o => o with { Blobs = backend });
            Assert.True(imported.Exit == 0, imported.Report.ToJsonString());
        }
        finally { stop.Cancel(); try { await loop; } catch (OperationCanceledException) { } }
        await bucket.Store("artifacts", false, tenant: "other").CreateAsync("other/1.json", new byte[1], false, default);
        await db.ExecuteOwnerAsync("UPDATE tenants SET state='suspended'");
        var target = Path.Combine(temp.Path, "new");
        await HostedExport.RunAsync(db.OpenApp(), db.OpenOwner(), HostedTestBackend.Kek, null, PostgresServer.Tenant, target, false, backend, null, TextWriter.Null, timeout.Token);
        Assert.Equal(large, await File.ReadAllBytesAsync(Path.Combine(target, "agents/main/large")));
        Assert.Equal(ImportFixture.ImageContent, await File.ReadAllBytesAsync(Path.Combine(target, "state/image-blobs", fixture.ImageKey[..2], fixture.ImageKey)));
        Assert.Equal(ImportFixture.ArtifactContent, await File.ReadAllBytesAsync(Path.Combine(target, "state/artifacts", fixture.ArtifactKey)));
        Assert.False(Directory.Exists(Path.Combine(target, "state/artifacts/other")));
    }
}
