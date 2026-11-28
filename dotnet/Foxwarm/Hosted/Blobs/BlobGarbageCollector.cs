using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Amazon.S3;
using Amazon.S3.Model;
using Foxwarm.Hosted.Postgres;

namespace Foxwarm.Hosted.Blobs;

internal sealed partial class BlobGarbageCollector
{
    internal sealed record Item(
        string Store,
        string Key,
        string Token,
        string? Version,
        DateTime Modified,
        bool Manifest
    );

    internal sealed record Claim(
        int Tenant,
        string Root,
        string Destination,
        string Store,
        string Key,
        string Version
    );

    private static readonly UTF8Encoding Strict = new(false, true);

    [GeneratedRegex(@"^([a-f0-9]{64})\.(?:png|gif|jpg|webp|bin|svg)\z")]
    private static partial Regex Image();

    [GeneratedRegex(@"^(art_[a-f0-9]{32})/(?:[1-9][0-9]*\.json|resources/([a-f0-9]{64}))\z")]
    private static partial Regex Artifact();

    private static Item? Parse(string store, string key, string? version, DateTime modified)
    {
        var match = (store == "images" ? Image() : Artifact()).Match(key);
        return match.Success
            ? new(
                store,
                key,
                store == "artifacts" && match.Groups[2].Success
                    ? match.Groups[2].Value
                    : match.Groups[1].Value,
                version,
                modified,
                store == "artifacts" && key.EndsWith(".json", StringComparison.Ordinal)
            )
            : null;
    }

    internal static async Task<List<Item>> ListAsync(
        PgTx tx,
        int tenant,
        IAmazonS3? client,
        string? bucket,
        string root,
        CancellationToken ct
    )
    {
        List<Item> items = [];
        if (client is null)
        {
            await using var cmd = tx.Command("SELECT * FROM foxwarm_blob_inventory($1)", tenant);
            await using var rows = await cmd.ExecuteReaderAsync(ct);
            while (await rows.ReadAsync(ct))
                if (
                    Parse(rows.GetString(0), rows.GetString(1), null, rows.GetDateTime(2)) is
                    { } item
                )
                    items.Add(item);
        }
        else
            foreach (var store in new[] { "images", "artifacts" })
            {
                var prefix = root + store + "/";
                var request = new ListVersionsRequest
                {
                    BucketName = bucket,
                    Prefix = prefix,
                    MaxKeys = 256,
                };
                while (true)
                {
                    var page = await client.ListVersionsAsync(request, ct);
                    foreach (var v in page.Versions ?? [])
                        if (
                            v.IsDeleteMarker != true
                            && Parse(
                                store,
                                v.Key[prefix.Length..],
                                v.VersionId,
                                v.LastModified ?? throw new IOException("Missing blob timestamp.")
                            )
                                is { } item
                        )
                            items.Add(item);
                    if (page.IsTruncated != true)
                        break;
                    request.KeyMarker =
                        page.NextKeyMarker
                        ?? throw new IOException("Missing S3 version continuation.");
                    request.VersionIdMarker = page.NextVersionIdMarker;
                }
            }
        return items;
    }

    internal static async Task<HashSet<string>> RootsAsync(
        PgTx tx,
        int tenant,
        long? suspendedEpoch,
        string destination,
        List<Item> items,
        IAmazonS3? client,
        string? bucket,
        string root,
        CancellationToken ct
    )
    {
        var roots = new HashSet<string>(StringComparer.Ordinal);
        using (var cmd = tx.Command("SELECT foxwarm_blob_roots($1)", tenant))
        await using (var rows = await cmd.ExecuteReaderAsync(ct))
            while (await rows.ReadAsync(ct))
                roots.Add(rows.GetString(0));
        var pending = new Dictionary<string, List<byte[]>>(StringComparer.Ordinal);
        if (client is not null && suspendedEpoch is not null)
        {
            using var cmd = tx.Command(
                "SELECT * FROM foxwarm_blob_pending($1,$2)",
                tenant,
                destination
            );
            await using var rows = await cmd.ExecuteReaderAsync(ct);
            while (await rows.ReadAsync(ct))
            {
                var key = rows.GetString(0);
                if (!pending.TryGetValue(key, out var digests))
                    pending[key] = digests = [];
                digests.Add((byte[])rows[1]);
            }
        }
        // A revision stored by an artifact can reference images, other artifact families,
        // and resources of its own. Protect each outgoing edge even from an unlinked
        // manifest until that manifest has actually been collected.
        foreach (var item in items.Where(i => i.Manifest))
        {
            string text;
            if (client is null)
            {
                using var cmd = tx.Command("SELECT foxwarm_gc_manifest($1,$2)", tenant, item.Key);
                await using var rows = await cmd.ExecuteReaderAsync(ct);
                using var stream = new MemoryStream();
                while (await rows.ReadAsync(ct))
                    stream.Write((byte[])rows[0]);
                text = Strict.GetString(stream.GetBuffer(), 0, checked((int)stream.Length));
            }
            else
            {
                using var obj = await client.GetObjectAsync(
                    new GetObjectRequest
                    {
                        BucketName = bucket,
                        Key = root + "artifacts/" + item.Key,
                        VersionId = item.Version,
                    },
                    ct
                );
                using var bytes = new MemoryStream();
                await obj.ResponseStream.CopyToAsync(bytes, ct);
                var content = bytes.GetBuffer().AsMemory(0, checked((int)bytes.Length));
                if (pending.TryGetValue(item.Key, out var digests))
                {
                    var sha = System.Security.Cryptography.SHA256.HashData(content.Span);
                    if (digests.Any(d => d.AsSpan().SequenceEqual(sha)))
                        await tx.ExecuteAsync(
                            "SELECT foxwarm_blob_confirm_manifest($1,$2,$3,$4,$5)",
                            ct,
                            tenant,
                            suspendedEpoch!.Value,
                            destination,
                            item.Key,
                            sha
                        );
                }
                text = Strict.GetString(content.Span);
            }
            var document =
                JsonNode.Parse(text)?.AsObject()
                ?? throw new InvalidDataException("Invalid artifact manifest.");
            // The receipt's own artifactId identifies this row and is not a link to it.
            if (
                document["receipt"] is JsonObject receipt
                && (string?)receipt["artifactId"] == item.Token
            )
                receipt.Remove("artifactId");
            using var tokens = tx.Command(
                "SELECT foxwarm_blob_tokens($1)",
                document.ToJsonString()
            );
            await using var links = await tokens.ExecuteReaderAsync(ct);
            while (await links.ReadAsync(ct))
                roots.Add(links.GetString(0));
            if (document["resources"] is JsonObject resources)
                foreach (var descriptor in resources.Select(p => p.Value))
                    if ((string?)descriptor?["sha256"] is { } sha)
                        roots.Add(item.Token + "/resources/" + sha);
        }
        return roots;
    }
}
