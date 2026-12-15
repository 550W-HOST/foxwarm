using System.Buffers;
using System.Security.Cryptography;
using Foxwarm.Hosted.Blobs;
using Foxwarm.Hosted.Transfer;
using Foxwarm.Transfer;
using Npgsql;

namespace Foxwarm.Hosted.Postgres;

internal sealed partial class PgAgentFileStore
{
    // The call encloses the publication transaction, so a failed publication drops only
    // the claims it acquired. The normal collector owns every unreferenced incarnation.
    internal Task<bool> WithImportAsync(
        string agent,
        TransferContents content,
        TransferReadStream input,
        Action<TransferPayload> beforeDispatch,
        Func<Func<PgTx, CancellationToken, Task>, Task<bool>> publish,
        CancellationToken token
    ) =>
        WithClaimAsync(async claim =>
        {
            var remote = blobs as S3BlobStore;
            var inline = new Dictionary<string, byte[]>(StringComparer.Ordinal);
            var reservations = new Dictionary<string, BlobReservation>(StringComparer.Ordinal);
            var bytes = content.Files.Sum(row => (long)row.Length);
            var entries = content.Files.Count + content.Folders.Count;
            var inlineLeft = 32 << 20;
            foreach (var file in content.Files)
            {
                token.ThrowIfCancellationRequested();
                if (file.Length <= InlineBytes && (remote == null || inlineLeft >= file.Length))
                {
                    if (remote != null)
                    {
                        var copy = new byte[file.Length];
                        await file.ReadAsync(input, copy, token);
                        inline.Add(file.Key, copy);
                        inlineLeft -= file.Length;
                    }
                    continue;
                }
                if (reservations.ContainsKey(file.Sha256))
                    continue;
                using var rental =
                    remote == null ? null : MemoryPool<byte>.Shared.Rent(file.Length);
                var buffer = rental == null ? Memory<byte>.Empty : rental.Memory[..file.Length];
                if (remote != null)
                {
                    await file.ReadAsync(input, buffer, token);
                }
                var hash = Convert.FromHexString(file.Sha256);
                var reserved = await ReserveAsync(
                    claim,
                    agent,
                    [(hash, buffer)],
                    (tx, usage, limit, ct) =>
                    {
                        usage.Admit(limit, bytes, entries);
                        return Task.CompletedTask;
                    },
                    token,
                    remote == null ? file.Length : null,
                    () => beforeDispatch(file)
                );
                var slot = reserved[BlobKey(agent, hash)];
                reservations.Add(file.Sha256, slot);
                if (
                    remote != null
                    && (
                        await remote.ReadIntoAsync(slot.ObjectKey, null, buffer, token)
                            != file.Length
                        || !SHA256.HashData(buffer.Span).AsSpan().SequenceEqual(hash)
                    )
                )
                    throw ChangedContent();
            }
            return await publish(
                async (tx, ct) =>
                {
                    var usage = await LockUsageAsync(tx, ct);
                    var limit = limits();
                    usage.Admit(limit, bytes, entries);
                    if (await RowAtAsync(tx, agent, "", ct) != null)
                        throw new InvalidDataException("Agent root already exists.");
                    if (reservations.Count != 0)
                    {
                        await RequireInventoryAsync(tx, remote, ct);
                        if (
                            (long)
                                tx.Scalar(
                                    "SELECT count(*) FROM agent_blob_reservations WHERE claim=$1 AND claim_epoch=$2",
                                    claim.Id,
                                    database.Epoch
                                )! != reservations.Count
                        )
                            throw ChangedContent();
                    }
                    await InsertDirectoryAsync(tx, agent, "", ct);
                    foreach (var folder in content.Folders)
                        await InsertDirectoryAsync(tx, agent, folder, ct);
                    var published = new Dictionary<string, string>(StringComparer.Ordinal);
                    var first = (long)
                        tx.Scalar(
                            "UPDATE agent_file_usage SET generation=generation+$1 WHERE tenant_id=$2 RETURNING generation-$1",
                            content.Files.Count,
                            tx.TenantId
                        )!;
                    var generation = first;
                    foreach (var file in content.Files)
                    {
                        ct.ThrowIfCancellationRequested();
                        if (file.Length > limit.FileBytes)
                            throw Sessions.AgentFileErrors.FileTooLarge(file.Key, limit);
                        var hash = Convert.FromHexString(file.Sha256);
                        string? key = null;
                        var storedInline =
                            remote != null ? inline.GetValueOrDefault(file.Key) : null;
                        var large =
                            remote != null ? storedInline == null : file.Length > InlineBytes;
                        using var rental =
                            remote == null && (!large || !published.ContainsKey(file.Sha256))
                                ? MemoryPool<byte>.Shared.Rent(file.Length)
                                : null;
                        var body =
                            rental == null ? storedInline.AsMemory() : rental.Memory[..file.Length];
                        if (rental != null)
                            await file.ReadAsync(input, body, ct);
                        if (large && !published.TryGetValue(file.Sha256, out key))
                        {
                            var slot = reservations[file.Sha256];
                            key = await PublishBlobAsync(tx, claim, slot, body, hash, ct);
                            if (remote == null)
                                await VerifyPgBlobAsync(tx, key, body, hash, ct);
                            published.Add(file.Sha256, key);
                        }
                        if (
                            await tx.ExecuteAsync(
                                """
                                INSERT INTO agent_files(agent,path,kind,size,sha256,generation,inline,blob_key)
                                VALUES($1,$2,'file',$3,$4,$5,$6,$7)
                                """,
                                ct,
                                agent,
                                file.Key,
                                (long)file.Length,
                                hash,
                                ++generation,
                                large
                                    ? NullBytes()
                                    : new NpgsqlParameter<ReadOnlyMemory<byte>>
                                    {
                                        TypedValue = body,
                                    },
                                key
                            ) != 1
                        )
                            throw ChangedContent();
                    }
                    await ApplyUsageAsync(tx, bytes, entries, ct);
                    var actual = ImportKeys.Usage(tx);
                    if (
                        actual.Bytes != usage.Bytes + bytes
                        || actual.Entries != usage.Entries + entries
                    )
                        throw ChangedContent();
                    var folders = content.Folders.Append("").ToHashSet(StringComparer.Ordinal);
                    var files = content
                        .Files.Select((file, i) => (file, gen: first + i + 1))
                        .ToDictionary(item => item.file.Key, StringComparer.Ordinal);
                    using var cmd = tx.Command(
                        "SELECT path,kind,size,sha256,generation,sha256(inline),blob_key FROM agent_files WHERE agent=$1",
                        agent
                    );
                    await using var reader = await cmd.ExecuteReaderAsync(ct);
                    while (await reader.ReadAsync(ct))
                    {
                        var path = reader.GetString(0);
                        if (reader.GetString(1) == "dir" && folders.Remove(path))
                            continue;
                        if (!files.Remove(path, out var expected))
                            throw ChangedContent();
                        var sha = reader.GetFieldValue<byte[]>(3);
                        if (
                            reader.GetInt64(2) != expected.file.Length
                            || Convert.ToHexStringLower(sha) != expected.file.Sha256
                            || reader.GetInt64(4) != expected.gen
                        )
                            throw ChangedContent();
                        var large =
                            remote != null
                                ? !inline.ContainsKey(path)
                                : expected.file.Length > InlineBytes;
                        if (
                            large
                                ? reader.GetString(6) != published[expected.file.Sha256]
                                : !reader.GetFieldValue<byte[]>(5).AsSpan().SequenceEqual(sha)
                        )
                            throw ChangedContent();
                    }
                    if (files.Count + folders.Count != 0)
                        throw ChangedContent();
                }
            );
        });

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
