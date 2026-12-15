using System.Buffers;
using System.Security.Cryptography;
using Foxwarm.Hosted.Blobs;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Transfer;
using Npgsql;

namespace Foxwarm.Hosted.Postgres;

internal sealed partial class PgAgentFileStore
{
    // Ordinal package order makes the split identical on a different replica. Only
    // those inline bytes need to cross the hand-off; there is no second binary stage.
    internal async Task ReadInlineAsync(
        TransferContents content,
        Func<TransferReadStream> open,
        CancellationToken token
    )
    {
        if (blobs is not S3BlobStore)
            return;
        var left = 32 << 20;
        var selected = new List<TransferPayload>();
        foreach (var file in content.Files)
        {
            if (file.Length > InlineBytes || file.Length > left)
                continue;
            content.Inline.Add(file.Key, new byte[file.Length]);
            selected.Add(file);
            left -= file.Length;
        }
        // Each lane owns its current part. A takeover may have lost the warm
        // buffers, but it never has to issue an object request per small file.
        await Parallel.ForEachAsync(
            selected.GroupBy(f => f.Offset / TransferReadStream.PartBytes),
            new ParallelOptions { MaxDegreeOfParallelism = 4, CancellationToken = token },
            async (page, ct) =>
            {
                using var input = open();
                foreach (var file in page)
                    await file.ReadAsync(input, content.Inline[file.Key], ct);
            }
        );
    }

    private bool Inline(TransferContents content, TransferPayload file) =>
        blobs is S3BlobStore ? content.Inline.ContainsKey(file.Key) : file.Length <= InlineBytes;

    // The job is the claim across exactly one generation change. Conditional writes,
    // inventory, the retained-content allowance and collection use the ordinary ledger.
    internal async Task PrepareImportAsync(
        Guid job,
        string agent,
        TransferContents content,
        TransferReadStream input,
        Action<int> progress,
        CancellationToken token
    )
    {
        var bytes = content.Files.Sum(f => (long)f.Length);
        var entries = content.Files.Count + content.Folders.Count;
        var claim = new Claim { Id = job };
        var materialize = content.Files.Where(f => !Inline(content, f)).DistinctBy(f => f.Sha256);
        foreach (var page in materialize.Chunk(256))
        {
            token.ThrowIfCancellationRequested();
            var lengths = page.ToDictionary(
                f => BlobKey(agent, Convert.FromHexString(f.Sha256)),
                f => f.Length,
                StringComparer.Ordinal
            );
            var slots = await ReserveSlotsAsync(
                claim,
                lengths,
                (tx, usage, limit, ct) =>
                {
                    // Expiry releases claims under this same usage lock. A page
                    // already waiting for admission must not recreate them later.
                    if (
                        tx.Scalar(
                            "SELECT 1 FROM agent_transfer_jobs WHERE id=$1 AND occupied AND receipt::jsonb->>'state'='confirmed'",
                            job
                        ) == null
                    )
                        throw ChangedContent();
                    usage.Admit(limit, bytes, entries);
                    return Task.CompletedTask;
                },
                token
            );
            if (blobs is S3BlobStore remote)
            {
                // Read the immutable upload sequentially. Parallel dispatch owns at
                // most 4 MiB of small buffers, or one larger file, even on slow S3.
                for (int first = 0; first < page.Length; )
                {
                    int end = first + 1,
                        length = page[first].Length;
                    while (end < page.Length && length + page[end].Length <= 4 << 20)
                        length += page[end++].Length;
                    using var rental = MemoryPool<byte>.Shared.Rent(length);
                    var pending = new List<(byte[] Hash, Memory<byte> Body)>();
                    var remaining = rental.Memory;
                    while (first < end)
                    {
                        var file = page[first++];
                        var body = remaining[..file.Length];
                        remaining = remaining[file.Length..];
                        await file.ReadAsync(input, body, token);
                        pending.Add((Convert.FromHexString(file.Sha256), body));
                    }
                    await Parallel.ForEachAsync(
                        pending,
                        new ParallelOptions
                        {
                            MaxDegreeOfParallelism = 6,
                            CancellationToken = token,
                        },
                        async (item, ct) =>
                        {
                            var slot = slots[BlobKey(agent, item.Hash)];
                            await EnsureRemoteAsync(remote, claim, slot, item.Body, ct);
                            if (
                                await remote.ReadIntoAsync(slot.ObjectKey, null, item.Body, ct)
                                    != item.Body.Length
                                || !SHA256
                                    .HashData(item.Body.Span)
                                    .AsSpan()
                                    .SequenceEqual(item.Hash)
                            )
                                throw ChangedContent();
                        }
                    );
                }
            }
            progress(page.Length);
        }
    }

    // No network storage inside this transaction. Consume exactly the claims made
    // by this job, or roll back. PostgreSQL materializes its chunks from local parts.
    internal async Task InstallImportAsync(
        PgTx tx,
        Guid job,
        long origin,
        string agent,
        TransferContents content,
        TransferReadStream input,
        CancellationToken ct
    )
    {
        var bytes = content.Files.Sum(f => (long)f.Length);
        var entries = content.Files.Count + content.Folders.Count;
        var usage = await LockUsageAsync(tx, ct);
        var limit = limits();
        usage.Admit(limit, bytes, entries);
        var remote = blobs as S3BlobStore;
        var expectedSlots = content
            .Files.Where(f => !Inline(content, f))
            .DistinctBy(f => f.Sha256)
            .ToDictionary(
                f => BlobKey(agent, Convert.FromHexString(f.Sha256)),
                StringComparer.Ordinal
            );
        var published = new Dictionary<string, string>(StringComparer.Ordinal);
        if (expectedSlots.Count != 0)
        {
            await RequireInventoryAsync(tx, remote, ct);
            using var cmd = tx.Command(
                """
                UPDATE agent_blob_reservations SET state=CASE WHEN state='pinned' THEN state ELSE 'stored' END,
                    claim=NULL,claim_epoch=NULL WHERE claim=$1 AND claim_epoch=$2 AND state<>'deleting'
                RETURNING content_key,object_key
                """,
                job,
                origin
            );
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                if (!expectedSlots.Remove(reader.GetString(0), out var file))
                    throw ChangedContent();
                published.Add(file.Sha256, reader.GetString(1));
            }
            if (expectedSlots.Count != 0)
                throw ChangedContent();
        }
        var folders = content.Folders.Append("").ToHashSet(StringComparer.Ordinal);
        await tx.ExecuteAsync(
            "INSERT INTO agent_files(agent,path,kind,generation) SELECT $1,path,'dir',0 FROM unnest($2::text[]) d(path)",
            ct,
            agent,
            folders.ToArray()
        );
        var first = (long)
            tx.Scalar(
                "UPDATE agent_file_usage SET generation=generation+$1 RETURNING generation-$1",
                content.Files.Count
            )!;
        var generation = first;
        var created = new HashSet<string>(StringComparer.Ordinal);
        foreach (var page in content.Files.Chunk(32))
        {
            var hashes = new byte[page.Length][];
            var bodies = new byte[]?[page.Length];
            var keys = new string?[page.Length];
            for (int i = 0; i < page.Length; i++)
            {
                ct.ThrowIfCancellationRequested();
                var file = page[i];
                if (file.Length > limit.FileBytes)
                    throw Sessions.AgentFileErrors.FileTooLarge(file.Key, limit);
                var hash = hashes[i] = Convert.FromHexString(file.Sha256);
                if (Inline(content, file))
                {
                    if (remote != null)
                        bodies[i] = content.Inline[file.Key];
                    else
                    {
                        var buffer = new byte[file.Length];
                        await file.ReadAsync(input, buffer, ct);
                        bodies[i] = buffer;
                    }
                    continue;
                }
                var key = keys[i] = published[file.Sha256];
                if (remote != null || !created.Add(key))
                    continue;
                using var rental = MemoryPool<byte>.Shared.Rent(file.Length);
                var body = rental.Memory[..file.Length];
                await file.ReadAsync(input, body, ct);
                await PgBlobStore.CreateInAsync(tx, BlobStoreName, key, body, hash, true, ct);
                await VerifyPgBlobAsync(tx, key, body, hash, ct);
            }
            if (
                await tx.ExecuteAsync(
                    """
                    INSERT INTO agent_files(agent,path,kind,size,sha256,generation,inline,blob_key)
                    SELECT $1,path,'file',size,sha,$2+ordinal,body,key FROM
                        unnest($3::text[],$4::bigint[],$5::bytea[],$6::bytea[],$7::text[]) WITH ORDINALITY AS f(path,size,sha,body,key,ordinal)
                    """,
                    ct,
                    agent,
                    generation,
                    page.Select(f => f.Key).ToArray(),
                    page.Select(f => (long)f.Length).ToArray(),
                    new NpgsqlParameter<byte[][]> { TypedValue = hashes },
                    new NpgsqlParameter<byte[]?[]> { TypedValue = bodies },
                    keys
                ) != page.Length
            )
                throw ChangedContent();
            generation += page.Length;
        }
        await ApplyUsageAsync(tx, bytes, entries, ct);
        var actual = ImportKeys.Usage(tx);
        if (actual.Bytes != usage.Bytes + bytes || actual.Entries != usage.Entries + entries)
            throw ChangedContent();
        var files = content
            .Files.Select((file, i) => (file, gen: first + i + 1))
            .ToDictionary(item => item.file.Key, StringComparer.Ordinal);
        using var rows = tx.Command(
            "SELECT path,kind,size,sha256,generation,sha256(inline),blob_key FROM agent_files WHERE agent=$1",
            agent
        );
        await using var stored = await rows.ExecuteReaderAsync(ct);
        while (await stored.ReadAsync(ct))
        {
            var path = stored.GetString(0);
            if (stored.GetString(1) == "dir" && folders.Remove(path))
                continue;
            if (!files.Remove(path, out var expected))
                throw ChangedContent();
            var sha = stored.GetFieldValue<byte[]>(3);
            if (
                stored.GetInt64(2) != expected.file.Length
                || Convert.ToHexStringLower(sha) != expected.file.Sha256
                || stored.GetInt64(4) != expected.gen
            )
                throw ChangedContent();
            if (
                Inline(content, expected.file)
                    ? !stored.GetFieldValue<byte[]>(5).AsSpan().SequenceEqual(sha)
                    : stored.GetString(6) != published[expected.file.Sha256]
            )
                throw ChangedContent();
        }
        if (files.Count + folders.Count != 0)
            throw ChangedContent();
    }

    private static IOException ChangedContent() =>
        new("Staged Agent file contents did not match the validated package.");

    private static async Task VerifyPgBlobAsync(
        PgTx tx,
        string key,
        Memory<byte> content,
        byte[] hash,
        CancellationToken ct
    )
    {
        using var cmd = tx.Command(
            """
            SELECT c.chunk,sha256(c.data) FROM blob_objects o JOIN blob_chunks c USING(tenant_id,store,key)
            WHERE o.store=$1 AND o.key=$2 AND o.byte_length=$3 AND o.sha256=$4
            AND o.chunk_count=$5 ORDER BY c.chunk
            """,
            BlobStoreName,
            key,
            (long)content.Length,
            hash,
            (content.Length + PgBlobStore.ChunkBytes - 1) / PgBlobStore.ChunkBytes
        );
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        int index = 0;
        while (await reader.ReadAsync(ct))
        {
            int n = Math.Min(content.Length, PgBlobStore.ChunkBytes);
            if (
                n == 0
                || reader.GetInt32(0) != index++
                || !SHA256
                    .HashData(content.Span[..n])
                    .AsSpan()
                    .SequenceEqual(reader.GetFieldValue<byte[]>(1))
            )
                throw ChangedContent();
            content = content[n..];
        }
        if (!content.IsEmpty)
            throw ChangedContent();
    }
}
