using System.Security.Cryptography;
using Amazon.S3;
using Amazon.S3.Model;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Blobs;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Transfer;
using static Foxwarm.Tests.Hosted.AgentTransferStorageTests;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Trait("Backend", "s3")]
public sealed class AgentTransferS3Tests
{
    [Fact]
    public async Task Retired_attempt_removes_all_versions_and_late_puts_only_under_its_exact_prefix()
    {
        using var temp = new TempDirectory();
        var server = await S3Server.SharedAsync(enableVersioning: true);
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var settings = new S3BlobSettings(
            server.Endpoint,
            S3Server.Region,
            S3Server.NewBucketName(),
            true,
            Path.Combine(temp.Path, "access"),
            Path.Combine(temp.Path, "secret")
        );
        await File.WriteAllTextAsync(settings.AccessKeyIdFile, server.AccessKey);
        await File.WriteAllTextAsync(settings.SecretAccessKeyFile, server.SecretKey);
        using var s3 = S3Blobs.Client(settings, server.AccessKey, server.SecretKey);
        var bucket = settings.Bucket;
        await s3.PutBucketAsync(new PutBucketRequest { BucketName = bucket });
        await s3.PutBucketVersioningAsync(
            new PutBucketVersioningRequest
            {
                BucketName = bucket,
                VersioningConfig = new() { Status = VersionStatus.Enabled },
            }
        );
        var op = new OperatorStore(
            db.OpenApp(db.OperatorConnectionString),
            HostedTestBackend.Kek,
            settings
        );
        await op.CreateAsync("exporting", "hosted", new("exporting.test"), default);
        var id = await db.TenantIdAsync("exporting");
        await using var storage = new PostgresStorageContext(
            new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id)),
            temp.Path
        );
        var identity = (string)
            (
                await db.ScalarAsync(
                    "SELECT coalesce(object_identity,name) FROM tenants WHERE tenant_id=$1",
                    id
                )
            )!;
        await storage.UseS3BlobsAsync(settings, identity, default);
        var store = new PgTransferStore(storage);
        Assert.True(store.Enabled);
        var job = StartJob();
        store.Save(job);
        var prefix = S3Blobs.TenantRoot(identity) + "agent-transfers/" + job.Prefix;
        var other = prefix.TrimEnd('/') + "0/0";
        var bytes = "immutable"u8.ToArray();
        await store.WritePartAsync(job, 0, bytes, SHA256.HashData(bytes), default);
        var readBack = new byte[bytes.Length];
        Assert.Equal(bytes.Length, await store.ReadPartAsync(job, 0, readBack, default));
        Assert.Equal(bytes, readBack);
        Assert.False(
            await storage.TransferObjects!.CreateAsync(
                job.Prefix + "0",
                "other"u8.ToArray(),
                true,
                default
            )
        );
        async Task Put(string key) =>
            await s3.PutObjectAsync(
                new PutObjectRequest
                {
                    BucketName = bucket,
                    Key = key,
                    ContentBody = "version",
                }
            );
        async Task<int> Count(string path) =>
            (
                await s3.ListVersionsAsync(
                    new ListVersionsRequest { BucketName = bucket, Prefix = path }
                )
            )
                .Versions
                ?.Count
            ?? 0;
        await Put(prefix + "0");
        await Put(other);
        await s3.DeleteObjectAsync(
            new DeleteObjectRequest { BucketName = bucket, Key = prefix + "0" }
        );
        Assert.True(await Count(prefix) >= 3);
        store.Save(job.End("cancelled"));
        for (int pass = 0; pass < 4 && store.Occupied() != null; pass++)
            await op.MaintainTransfersAsync(default);
        Assert.Null(store.Occupied());
        Assert.Equal(0, await Count(prefix));
        await Put(prefix + "0");
        await db.ExecuteOwnerAsync("UPDATE operator_transfers SET due=now() WHERE late");
        await op.MaintainTransfersAsync(default);
        await op.MaintainTransfersAsync(default);
        Assert.Equal(0, await Count(prefix));
        Assert.Equal(1, await Count(other));

        // A tenant can be deleted with a transfer still running. The ordinary namespace
        // sweep owns everything left, including the sibling the attempt sweep skipped.
        var active = StartJob();
        store.Save(active);
        await store.WritePartAsync(active, 0, bytes, SHA256.HashData(bytes), default);
        await db.ExecuteOwnerAsync(
            $"UPDATE tenant_leases SET state='released',owner_replica=NULL,expires_at=now() WHERE tenant_id={id}"
        );
        await op.SuspendAsync("exporting", default);
        await op.DeleteAsync("exporting", default);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var worker = op.RunDeletionLoopAsync(stop.Token);
        try
        {
            while (
                await db.ScalarAsync(
                    "SELECT settle_after IS NOT NULL FROM operator_deletions WHERE tenant_id=$1",
                    id
                )
                    is not true
            )
                await Task.Delay(100, stop.Token);
            Assert.Equal(0, await Count(S3Blobs.TenantRoot(identity)));
            Assert.Equal(
                0L,
                await db.ScalarAsync(
                    "SELECT count(*) FROM operator_transfers WHERE tenant_id=$1",
                    id
                )
            );
            Assert.Equal(
                0L,
                await db.ScalarAsync(
                    "SELECT count(*) FROM agent_transfer_parts WHERE tenant_id=$1",
                    id
                )
            );
        }
        finally
        {
            stop.Cancel();
            await worker;
        }
    }
}
