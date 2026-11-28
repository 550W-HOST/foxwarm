using System.Text;
using Amazon.S3;
using Amazon.S3.Model;
using Foxwarm.Hosted.Blobs;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class BlobGcTests
{
    [Theory]
    [InlineData("14", 14)]
    [InlineData("0", 0)]
    [InlineData("1.5", 0)]
    public void RetentionUsesDeploymentYaml(string value, int expected)
    {
        var yaml =
            "health: {port: 3081}\nblobs: {backend: postgres, gcRetentionDays: " + value + "}\n";
        if (expected > 0)
            Assert.Equal(
                expected,
                Foxwarm.Hosted.DeploymentConfiguration.Parse(yaml).Blobs.GcRetentionDays
            );
        else
            Assert.Throws<Foxwarm.Hosted.HostedBootstrapException>(() =>
                Foxwarm.Hosted.DeploymentConfiguration.Parse(yaml)
            );
    }

    [Fact]
    public async Task LargeSessionPartWithNulCanBeMarkedReplacedAndUnlinked()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await db.TenantIdAsync();
        var tenant = new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id));
        await using var op = new PgDatabase(db.OperatorConnectionString, "gc");
        var gc = new OperatorStore(op, HostedTestBackend.Kek);
        var referenced = new string('c', 64) + ".png";
        var orphan = new string('b', 64) + ".png";
        var blobs = new PgBlobStore(tenant, "images");
        foreach (var key in new[] { referenced, orphan })
            await blobs.CreateAsync(key, "image"u8.ToArray(), true, default);
        var part = Encoding.UTF8.GetBytes(new string('π', 4096) + "\0" + referenced + "\0");
        tenant.Write(tx =>
            tx.Execute(
                "INSERT INTO session_envelope_parts(lifetime_id,sha256,value) VALUES(gen_random_uuid(),'hash',$1)",
                part
            )
        );
        await gc.CollectBlobsAsync(PostgresServer.Tenant, default, markOnly: true);
        Assert.Equal(orphan, await db.ScalarAsync("SELECT key FROM operator_blob_gc"));
        // The runtime replaces immutable parts by deleting old ones. Also run the
        // UPDATE trigger as schema owner with the same fenced tenant context.
        await db.ExecuteOwnerAsync(
            $"SET foxwarm.tenant='{id}'; SET foxwarm.epoch='{tenant.Epoch}'; UPDATE session_envelope_parts SET value=value"
        );
        tenant.Write(tx => tx.Execute("DELETE FROM session_envelope_parts"));
        await gc.CollectBlobsAsync(PostgresServer.Tenant, default, markOnly: true);
        Assert.Equal(2L, await db.ScalarAsync("SELECT count(*) FROM operator_blob_gc"));
    }

    [Fact]
    public async Task SweepRequiresSuspensionAndAFreshWindowAfterLastUnlink()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await db.TenantIdAsync();
        var tenant = new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id));
        await using var op = new PgDatabase(db.OperatorConnectionString, "gc");
        var gc = new OperatorStore(op, HostedTestBackend.Kek);
        var pg = new PgBlobStore(tenant, "images");
        string retained = new string('a', 64) + ".png",
            transitory = new string('b', 64) + ".png",
            expired = new string('c', 64) + ".png",
            young = new string('d', 64) + ".png";
        foreach (var key in new[] { retained, transitory, expired, young })
            await pg.CreateAsync(key, "image"u8.ToArray(), true, default);
        var artifacts = new PgBlobStore(tenant, "artifacts");
        var live = "art_" + new string('1', 32);
        var dead = "art_" + new string('2', 32);
        foreach (var art in new[] { live, dead })
            await artifacts.CreateAsync(
                art + "/1.json",
                Encoding.UTF8.GetBytes(
                    $$$"""{"receipt":{"artifactId":"{{{art}}}"},"document":{"source":"{{{retained}}}"}}"""
                ),
                false,
                default
            );
        tenant.Write(tx =>
            tx.Execute(
                "INSERT INTO archive_blocks(session_id,id,agent,level,source_kind,source_start,source_end,raw_start_seq,raw_end_seq,summary,created_at) VALUES('s',1,'a',1,'message',1,1,1,1,$1,0)",
                live
            )
        );
        Assert.Equal(
            409,
            (
                await Assert.ThrowsAsync<OperatorProblem>(() =>
                    gc.CollectBlobsAsync(PostgresServer.Tenant, default)
                )
            ).Status
        );
        await gc.CollectBlobsAsync(PostgresServer.Tenant, default, markOnly: true);
        await db.ExecuteOwnerAsync(
            $"SET foxwarm.tenant='{id}'; SET foxwarm.epoch='{tenant.Epoch}'; UPDATE blob_objects SET created_at=now()-interval '40 days' WHERE key<>'{young}'; UPDATE operator_blob_gc SET observed_at=now()-interval '40 days'"
        );
        // The reference both appears and disappears between scans; first-observed age
        // alone would delete it even though yesterday's PITR snapshot still needs it.
        tenant.Write(tx =>
            tx.Execute(
                "INSERT INTO session_envelope_parts(lifetime_id,sha256,value) VALUES(gen_random_uuid(),'hash',$1)",
                Encoding.UTF8.GetBytes(transitory)
            )
        );
        tenant.Write(tx => tx.Execute("DELETE FROM session_envelope_parts"));
        await db.ExecuteOwnerAsync(
            "UPDATE tenants SET state='suspended'; UPDATE tenant_leases SET state='released',owner_replica=NULL"
        );
        var result = await gc.CollectBlobsAsync(PostgresServer.Tenant, default);
        Assert.Equal(2, (int?)result["deleted"]);
        Assert.True(pg.Exists(retained));
        Assert.True(pg.Exists(transitory));
        Assert.True(pg.Exists(young));
        Assert.False(pg.Exists(expired));
        Assert.True(artifacts.Exists(live + "/1.json"));
        Assert.False(artifacts.Exists(dead + "/1.json"));
        Assert.Equal(
            0L,
            await db.ScalarAsync("SELECT count(*) FROM blob_chunks WHERE key=$1", expired)
        );
    }
}

[Trait("Backend", "s3")]
public sealed class BlobGcTestsS3
{
    [Fact]
    public async Task DelayedManifestProtectsResourceThroughSuspensionAndReconciliation()
    {
        var gateway = await S3Server.SharedAsync(enableVersioning: true);
        await using var proxy = await S3ConditionalProxy.StartAsync(
            gateway.Endpoint,
            S3ConditionalProxy.ConditionalMode.Delay
        );
        using var dir = new TempDirectory();
        var user = Path.Combine(dir.Path, "access");
        var secret = Path.Combine(dir.Path, "secret");
        File.WriteAllText(user, gateway.AccessKey);
        File.WriteAllText(secret, gateway.SecretKey);
        var settings = new S3BlobSettings(
            proxy.Endpoint,
            S3Server.Region,
            S3Server.NewBucketName(),
            true,
            user,
            secret
        );
        using var client = S3Blobs.Client(settings, gateway.AccessKey, gateway.SecretKey);
        await client.PutBucketAsync(new PutBucketRequest { BucketName = settings.Bucket });
        await client.PutBucketVersioningAsync(
            new PutBucketVersioningRequest
            {
                BucketName = settings.Bucket,
                VersioningConfig = new S3BucketVersioningConfig { Status = VersionStatus.Enabled },
            }
        );
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await db.TenantIdAsync();
        var identity = (string)
            (
                await db.ScalarAsync(
                    "SELECT coalesce(object_identity,name) FROM tenants WHERE tenant_id=$1",
                    id
                )
            )!;
        var tenant = new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id));
        await using var op = new PgDatabase(db.OperatorConnectionString, "gc");
        var gc = new OperatorStore(op, HostedTestBackend.Kek, settings);
        string art = "art_" + new string('a', 32),
            digest = new string('c', 64),
            resource = art + "/resources/" + digest;
        var root = S3Blobs.TenantRoot(identity) + "artifacts/";
        var uploaded = await client.PutObjectAsync(
            new PutObjectRequest
            {
                BucketName = settings.Bucket,
                Key = root + resource,
                ContentBody = "image",
            }
        );
        await gc.CollectBlobsAsync(PostgresServer.Tenant, default, markOnly: true);
        await db.ExecuteOwnerAsync(
            "UPDATE operator_blob_gc SET observed_at=now()-interval '31 days'"
        );
        using var sender = S3Blobs.Client(
            settings,
            gateway.AccessKey,
            gateway.SecretKey,
            singleAttempt: true
        );
        var store = new S3BlobStore(client, settings.Bucket, identity, "artifacts", true)
        {
            ManifestUploads = (tenant, sender),
        };
        var body =
            "{\"receipt\":{\"artifactId\":\""
            + art
            + "\"},\"resources\":{\"image\":{\"sha256\":\""
            + digest
            + "\"}}}";
        var pending = store.CreateAsync(
            art + "/1.json",
            Encoding.UTF8.GetBytes(body),
            false,
            default
        );
        var sameBytes = store.CreateAsync(
            art + "/1.json",
            Encoding.UTF8.GetBytes(body),
            false,
            default
        );
        try
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            while (proxy.ConditionalPuts < 2)
                await Task.Delay(10, deadline.Token);
            await db.ExecuteOwnerAsync(
                "UPDATE tenants SET state='suspended'; UPDATE tenant_leases SET state='released',owner_replica=NULL"
            );
            Assert.Equal(
                0,
                (int?)(await gc.CollectBlobsAsync(PostgresServer.Tenant, default))["deleted"]
            );
        }
        finally
        {
            proxy.ReleasePut.TrySetResult();
        }
        await Assert.ThrowsAsync<TenantFencedException>(() => pending);
        await Assert.ThrowsAsync<TenantFencedException>(() => sameBytes);
        Assert.Equal(2, proxy.ConditionalPuts);
        Assert.Equal(2L, await db.ScalarAsync("SELECT count(*) FROM blob_manifest_intents"));
        // Only the UUID in the single successful version proves which dispatch is finished.
        // Equal bytes are not evidence about the second dispatch's uncertain outcome.
        await gc.CollectBlobsAsync(PostgresServer.Tenant, default);
        Assert.Equal(1L, await db.ScalarAsync("SELECT count(*) FROM blob_manifest_intents"));
        var versions = (
            await client.ListVersionsAsync(
                new ListVersionsRequest { BucketName = settings.Bucket, Prefix = root }
            )
        ).Versions;
        Assert.Equal(2, versions.Count);
        foreach (var obj in versions)
            await client.DeleteObjectAsync(settings.Bucket, obj.Key, obj.VersionId);
        await client.DeleteBucketAsync(settings.Bucket);
    }

    [Fact]
    public async Task RetryingPhysicalSweepCannotDeleteAReplacementVersion()
    {
        var s3 = await S3Server.SharedAsync(enableVersioning: true);
        using var dir = new TempDirectory();
        var access = Path.Combine(dir.Path, "access");
        var secret = Path.Combine(dir.Path, "secret");
        File.WriteAllText(access, s3.AccessKey);
        File.WriteAllText(secret, s3.SecretKey);
        var settings = new S3BlobSettings(
            s3.Endpoint,
            S3Server.Region,
            S3Server.NewBucketName(),
            true,
            access,
            secret
        );
        using var client = S3Blobs.Client(settings, s3.AccessKey, s3.SecretKey);
        await client.PutBucketAsync(new PutBucketRequest { BucketName = settings.Bucket });
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await using var op = new PgDatabase(db.OperatorConnectionString, "gc");
        var gc = new OperatorStore(op, HostedTestBackend.Kek, settings);
        Assert.Equal(
            409,
            (
                await Assert.ThrowsAsync<OperatorProblem>(() =>
                    gc.CollectBlobsAsync(PostgresServer.Tenant, default)
                )
            ).Status
        );
        await client.PutBucketVersioningAsync(
            new PutBucketVersioningRequest
            {
                BucketName = settings.Bucket,
                VersioningConfig = new S3BucketVersioningConfig { Status = VersionStatus.Enabled },
            }
        );
        var identity = (string)
            (
                await db.ScalarAsync(
                    "SELECT coalesce(object_identity,name) FROM tenants WHERE name=$1",
                    PostgresServer.Tenant
                )
            )!;
        var key = new string('a', 64) + ".png";
        var full = S3Blobs.TenantRoot(identity) + "images/" + key;
        var original = await client.PutObjectAsync(
            new PutObjectRequest
            {
                BucketName = settings.Bucket,
                Key = full,
                ContentBody = "first",
            }
        );
        var expiredKey = S3Blobs.TenantRoot(identity) + "images/" + new string('e', 64) + ".png";
        await client.PutObjectAsync(
            new PutObjectRequest
            {
                BucketName = settings.Bucket,
                Key = expiredKey,
                ContentBody = "expired",
            }
        );
        var protectedImage = new string('b', 64) + ".png";
        var protectedFull = S3Blobs.TenantRoot(identity) + "images/" + protectedImage;
        var protectedVersion = await client.PutObjectAsync(
            new PutObjectRequest
            {
                BucketName = settings.Bucket,
                Key = protectedFull,
                ContentBody = "protected",
            }
        );
        var manifestId = "art_" + new string('1', 32);
        var manifestKey = S3Blobs.TenantRoot(identity) + "artifacts/" + manifestId + "/1.json";
        var manifest = await client.PutObjectAsync(
            new PutObjectRequest
            {
                BucketName = settings.Bucket,
                Key = manifestKey,
                ContentBody = "{\"document\":\"" + protectedImage + "\"}",
            }
        );
        var id = await db.TenantIdAsync();
        var tenant = new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id));
        tenant.Write(tx =>
            tx.Execute(
                "INSERT INTO archive_messages(session_id,seq,agent,timestamp,role,message_json,sequence_data) VALUES('s',1,'a',0,'user',$1,'{}')",
                manifestId
            )
        );
        await gc.CollectBlobsAsync(PostgresServer.Tenant, default, markOnly: true);
        await db.ExecuteOwnerAsync(
            "UPDATE tenants SET state='suspended'; UPDATE tenant_leases SET state='released',owner_replica=NULL"
        );
        Assert.Equal(
            0,
            (int?)(await gc.CollectBlobsAsync(PostgresServer.Tenant, default))["deleted"]
        );
        await db.ExecuteOwnerAsync(
            $"UPDATE operator_blob_gc SET observed_at=now()-interval '31 days' WHERE key<>'{key}'"
        );
        Assert.Equal(
            1,
            (int?)(await gc.CollectBlobsAsync(PostgresServer.Tenant, default))["deleted"]
        );
        Assert.Empty(
            (
                await client.ListVersionsAsync(
                    new ListVersionsRequest { BucketName = settings.Bucket, Prefix = expiredKey }
                )
            ).Versions
                ?? []
        );
        Assert.Single(
            (
                await client.ListVersionsAsync(
                    new ListVersionsRequest { BucketName = settings.Bucket, Prefix = protectedFull }
                )
            ).Versions
        );
        // Durable state left by a worker that died after accepting the exact-version claim.
        await db.ExecuteOwnerAsync(
            $"UPDATE operator_blob_gc SET deleting_version='{original.VersionId}'"
        );
        Assert.Equal(
            true,
            await db.ScalarAsync("SELECT foxwarm_blob_gc_has_pending_deletes($1)", id)
        );
        var blocked = await Assert.ThrowsAsync<Npgsql.PostgresException>(() =>
            gc.ResumeAsync(PostgresServer.Tenant, default)
        );
        Assert.Equal("FW002", blocked.SqlState);
        var replacement = await client.PutObjectAsync(
            new PutObjectRequest
            {
                BucketName = settings.Bucket,
                Key = full,
                ContentBody = "replacement",
            }
        );
        Assert.Equal(
            1,
            (int?)(await gc.CollectBlobsAsync(PostgresServer.Tenant, default))["deleted"]
        );
        var remaining = await client.ListVersionsAsync(
            new ListVersionsRequest { BucketName = settings.Bucket, Prefix = full }
        );
        Assert.Equal(replacement.VersionId, Assert.Single(remaining.Versions).VersionId);
        Assert.Equal(
            false,
            await db.ScalarAsync("SELECT foxwarm_blob_gc_has_pending_deletes($1)", id)
        );
        await gc.ResumeAsync(PostgresServer.Tenant, default);
        await client.DeleteObjectAsync(
            new DeleteObjectRequest
            {
                BucketName = settings.Bucket,
                Key = full,
                VersionId = replacement.VersionId,
            }
        );
        await client.DeleteObjectAsync(settings.Bucket, manifestKey, manifest.VersionId);
        await client.DeleteObjectAsync(settings.Bucket, protectedFull, protectedVersion.VersionId);
        await client.DeleteBucketAsync(settings.Bucket);
    }
}
