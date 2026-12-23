using System.Text.Json.Nodes;
using Amazon.S3;
using Amazon.S3.Model;
using Foxwarm.Hosted.Blobs;
using Foxwarm.Hosted.Postgres;

namespace Foxwarm.Hosted.Operator;

internal sealed partial class OperatorStore
{
    // Keep the immutable destination alongside marks and claims. Moving a deployment must
    // never make a receipt authorize a deletion in another bucket or tenant namespace.
    internal async Task<JsonObject> CollectBlobsAsync(
        string slug,
        CancellationToken token,
        bool markOnly = false
    )
    {
        var s3 = deletionS3;
        var destination = s3 is null
            ? "postgres"
            : S3BlobStore.Destination(s3.Endpoint.AbsoluteUri, s3.Bucket);
        var retention = deployment?.Blobs.GcRetentionDays ?? 30;
        using var client = s3 is null ? null : OpenGcClient(s3);
        if (
            client is not null
            && (
                await client.GetBucketVersioningAsync(
                    new GetBucketVersioningRequest { BucketName = s3!.Bucket },
                    token
                )
            )
                .VersioningConfig
                ?.Status != VersionStatus.Enabled
        )
            throw new OperatorProblem(409, "Enable bucket versioning before collecting S3 blobs.");
        var result = await database.ClusterAsync(
            async (tx, ct) =>
            {
                // Online observation reads inventories without holding the lease. Only the
                // final, set-based publication takes the lock; storage latency cannot block a
                // serving owner's renewal. Destructive inventory is frozen throughout.
                var sweep = !markOnly;
                var tenant = sweep ? await LockAsync(tx, slug, ct) : null;
                if (sweep && (tenant!.State != "suspended" || tenant.Held))
                    throw new OperatorProblem(
                        409,
                        "Suspend the tenant and wait for its owner to stop before collecting blobs."
                    );
                var id =
                    tenant?.Id
                    ?? (int?)
                        await Scalar(
                            tx,
                            "SELECT tenant_id FROM tenants WHERE name=$1 AND state IN ('active','suspended')",
                            ct,
                            slug
                        )
                    ?? throw Missing();
                var identity = (string)
                    (
                        await Scalar(
                            tx,
                            "SELECT coalesce(object_identity,name) FROM tenants WHERE tenant_id=$1",
                            ct,
                            id
                        )
                    )!;
                var root = S3Blobs.TenantRoot(identity);
                var items = await BlobGarbageCollector.ListAsync(
                    tx,
                    id,
                    client,
                    s3?.Bucket,
                    root,
                    ct
                );
                var roots = await BlobGarbageCollector.RootsAsync(
                    tx,
                    id,
                    sweep ? tenant!.Epoch : null,
                    destination,
                    items,
                    client,
                    s3?.Bucket,
                    root,
                    ct
                );
                if (!sweep)
                {
                    tenant = await LockAsync(tx, slug, ct);
                    if (tenant.Id != id || tenant.State is not ("active" or "suspended"))
                        throw Missing();
                }
                if (
                    client is not null
                    && await Scalar(
                        tx,
                        "SELECT 1 FROM tenants WHERE tenant_id=$1 AND NOT s3_gc_enabled",
                        ct,
                        id
                    ) is int
                )
                {
                    if (await HasOlderReplicaAsync(tx, ct, 1205))
                        throw new OperatorProblem(
                            409,
                            "Finish upgrading all live replicas before collecting S3 blobs."
                        );
                    await tx.ExecuteAsync(
                        "UPDATE tenants SET s3_gc_enabled=true WHERE tenant_id=$1",
                        ct,
                        id
                    );
                }
                List<BlobGarbageCollector.Claim> claims = [];
                await using (
                    var cmd = tx.Command(
                        "SELECT store,key,deleting_version FROM operator_blob_gc WHERE tenant_id=$1 AND destination=$2 AND deleting_version IS NOT NULL",
                        id,
                        destination
                    )
                )
                await using (var rows = await cmd.ExecuteReaderAsync(ct))
                    while (await rows.ReadAsync(ct))
                        claims.Add(
                            new(
                                id,
                                root,
                                destination,
                                rows.GetString(0),
                                rows.GetString(1),
                                rows.GetString(2)
                            )
                        );
                // A version's first observation is a lower bound on its age. For S3 this
                // avoids depending on the gateway and database clocks agreeing. Re-observing
                // a different incarnation of a key starts its own window. A null S3 version
                // (created before versioning) has no immutable ID and must be retained.
                var groups = items.GroupBy(i => (i.Store, i.Key)).ToArray();
                var protectedKeys = groups
                    .Select(g => g.First())
                    .Where(i => roots.Contains(i.Token) || roots.Contains(i.Key))
                    .ToArray();
                await tx.ExecuteAsync(
                    """
                    DELETE FROM operator_blob_gc m USING unnest($3::text[],$4::text[]) r(store,key)
                    WHERE m.tenant_id=$1 AND m.destination=$2 AND m.store=r.store AND m.key=r.key AND m.deleting_version IS NULL
                    """,
                    ct,
                    id,
                    destination,
                    protectedKeys.Select(i => i.Store).ToArray(),
                    protectedKeys.Select(i => i.Key).ToArray()
                );
                var candidates = groups
                    .Where(g => !roots.Contains(g.First().Token) && !roots.Contains(g.Key.Key))
                    .Select(g =>
                        client is null
                            ? g.First()
                            : g.FirstOrDefault(i => i.Version is { Length: > 0 } and not "null")
                    )
                    .OfType<BlobGarbageCollector.Item>()
                    .ToArray();
                await tx.ExecuteAsync(
                    """
                    INSERT INTO operator_blob_gc(tenant_id,destination,store,key,token,observed_version)
                    SELECT $1,$2,r.* FROM unnest($3::text[],$4::text[],$5::text[],$6::text[]) r
                    ON CONFLICT (tenant_id,destination,store,key) DO UPDATE SET observed_version=excluded.observed_version,observed_at=clock_timestamp()
                    WHERE operator_blob_gc.observed_version IS DISTINCT FROM excluded.observed_version AND operator_blob_gc.deleting_version IS NULL
                    """,
                    ct,
                    id,
                    destination,
                    candidates.Select(i => i.Store).ToArray(),
                    candidates.Select(i => i.Key).ToArray(),
                    candidates.Select(i => i.Token).ToArray(),
                    candidates.Select(i => i.Version ?? "").ToArray()
                );
                var cutoffSeconds = (long)retention * 86400L;
                int removed = 0,
                    unreferenced = candidates.Length;
                foreach (var item in candidates)
                {
                    if (!sweep || claims.Count + removed >= 256)
                        break;
                    var eligible = await Scalar(
                        tx,
                        """
                        SELECT 1 FROM operator_blob_gc WHERE tenant_id=$1 AND destination=$2 AND store=$3 AND key=$4 AND deleting_version IS NULL
                            AND extract(epoch FROM clock_timestamp()-observed_at)>=$5
                            AND ($6 OR extract(epoch FROM clock_timestamp()-$7::timestamptz)>=$5)
                        """,
                        ct,
                        id,
                        destination,
                        item.Store,
                        item.Key,
                        cutoffSeconds,
                        client is not null,
                        new DateTimeOffset(item.Modified)
                    );
                    if (eligible is not int)
                        continue;
                    if (client is null)
                    {
                        await tx.ExecuteAsync(
                            "SELECT foxwarm_blob_gc_pg($1,$2,$3,$4)",
                            ct,
                            id,
                            tenant!.Epoch,
                            item.Store,
                            item.Key
                        );
                        await tx.ExecuteAsync(
                            "DELETE FROM operator_blob_gc WHERE tenant_id=$1 AND destination=$2 AND store=$3 AND key=$4",
                            ct,
                            id,
                            destination,
                            item.Store,
                            item.Key
                        );
                        removed++;
                    }
                    else if (item.Version is { Length: > 0 } version && version != "null")
                    {
                        await tx.ExecuteAsync(
                            "UPDATE operator_blob_gc SET deleting_version=$5 WHERE tenant_id=$1 AND destination=$2 AND store=$3 AND key=$4",
                            ct,
                            id,
                            destination,
                            item.Store,
                            item.Key,
                            version
                        );
                        claims.Add(new(id, root, destination, item.Store, item.Key, version));
                    }
                }
                return (sweep, unreferenced, removed, claims);
            },
            token
        );
        foreach (var claim in result.claims.Where(_ => result.sweep))
        {
            var name = claim.Root + claim.Store + "/" + claim.Key;
            await client!.DeleteObjectAsync(
                new DeleteObjectRequest
                {
                    BucketName = s3!.Bucket,
                    Key = name,
                    VersionId = claim.Version,
                },
                token
            );
            // A successful exact-version DELETE is idempotent; a lost response leaves the
            // claim in place. Other operators may finish the same claim after a restart.
            if (await VersionExistsAsync(client, s3.Bucket, name, claim.Version, token))
                continue;
            result.removed += await database.ClusterAsync(
                (tx, ct) =>
                    tx.ExecuteAsync(
                        "DELETE FROM operator_blob_gc WHERE tenant_id=$1 AND destination=$2 AND store=$3 AND key=$4 AND deleting_version=$5",
                        ct,
                        claim.Tenant,
                        claim.Destination,
                        claim.Store,
                        claim.Key,
                        claim.Version
                    ),
                token
            );
        }
        return new JsonObject
        {
            ["slug"] = slug,
            ["phase"] = result.sweep ? "sweep" : "mark",
            ["unreferenced"] = result.unreferenced,
            ["deleted"] = result.removed,
        };
    }

    private static async Task<bool> VersionExistsAsync(
        IAmazonS3 client,
        string bucket,
        string key,
        string version,
        CancellationToken ct
    )
    {
        var request = new ListVersionsRequest
        {
            BucketName = bucket,
            Prefix = key,
            MaxKeys = 256,
        };
        while (true)
        {
            var page = await client.ListVersionsAsync(request, ct);
            if ((page.Versions ?? []).Any(v => v.Key == key && v.VersionId == version))
                return true;
            if (page.IsTruncated != true)
                return false;
            request.KeyMarker =
                page.NextKeyMarker ?? throw new IOException("Missing S3 version continuation.");
            request.VersionIdMarker = page.NextVersionIdMarker;
        }
    }

    private static AmazonS3Client OpenGcClient(S3BlobSettings settings)
    {
        var (user, secret) = settings.ReadCredentials();
        return S3Blobs.Client(settings, user, secret);
    }
}
