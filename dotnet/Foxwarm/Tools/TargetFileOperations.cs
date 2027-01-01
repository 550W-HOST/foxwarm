namespace Foxwarm.Tools;

/// <summary>Target-owned paths and byte operations; no Main path interpretation.</summary>
internal interface ITargetFileOperations
{
    Task<TargetFileStat> StatAsync(string path, CancellationToken token);
    Task<byte[]> ReadAsync(string path, long offset, int count, CancellationToken token);
    Task<IReadOnlyList<TargetFileStat>> ReadDirectoryAsync(string path, CancellationToken token);
    Task<string> ParentAsync(string path, CancellationToken token);
    Task WriteAsync(string path, byte[] bytes, string flag, CancellationToken token);
    Task MakeDirectoryAsync(string path, CancellationToken token);
    Task RemoveAsync(string path, CancellationToken token);
}

internal static class TargetFileContent
{
    internal const int ChunkBytes = 1024 * 1024;
    internal const string FolderVariablesUnavailable = "Native Agent path variables are unavailable on this Node.";

    internal static void RequirePath(string path)
    {
        ArgumentException.ThrowIfNullOrEmpty(path);
        if (path.Contains('\0'))
            throw new ArgumentException("Invalid path.");
        if (path.StartsWith('$'))
        {
            var slash = path.IndexOf('/');
            var name = path[1..(slash < 0 ? path.Length : slash)];
            throw new ArgumentException(
                name is "fw_agentdir" or "fw_tmp"
                    ? FolderVariablesUnavailable
                    : "Unknown Agent path variable: $" + name
            );
        }
    }

    internal static async Task<byte[]> ReadAsync(
        ITargetFileOperations operations,
        string path,
        long limit,
        CancellationToken token,
        Action<long>? beforeMaterialize = null,
        int chunkSize = ChunkBytes,
        bool requireRegular = false,
        bool boundRequests = false
    )
    {
        // An Agent folder's paths are store keys, validated already; `$` is a literal there.
        if (operations is not AgentStoreFileOperations)
            RequirePath(path);
        var stat = await operations.StatAsync(path, token);
        return await ReadKnownAsync(
            stat,
            (offset, count) => operations.ReadAsync(path, offset, count, token),
            limit,
            beforeMaterialize,
            chunkSize,
            requireRegular,
            boundRequests
        );
    }

    /// <summary>
    /// Reads a whole file to edit it. A file shorter than one chunk is one read; a longer or
    /// empty one, or a failed read, falls back to <see cref="ReadAsync"/>'s stat, so its result
    /// and error text are what that stat-first read reports.
    /// </summary>
    internal static async Task<byte[]> ReadWholeAsync(
        ITargetFileOperations operations,
        string path,
        CancellationToken token
    )
    {
        // The read-first shortcut saves a Provider round trip. Agent folders instead
        // use their own validated store keys (including literal '$' names) and kinds.
        if (operations is AgentStoreFileOperations)
            return await ReadAsync(operations, path, int.MaxValue, token);
        RequirePath(path);
        byte[] first;
        try
        {
            first = await operations.ReadAsync(path, 0, ChunkBytes, token);
        }
        catch (Foxwarm.Nodes.NodeProviderException)
        {
            // The stat-first read's own failure (missing, not a regular file, denied), or the
            // same read failure again.
            return await ReadAsync(operations, path, int.MaxValue, token);
        }
        // Reached the end of a nonempty file. Empty data could also be a target that reads a
        // directory as empty, which the stat-first read refuses.
        if (first.Length is > 0 and < ChunkBytes)
            return first;
        var stat = await operations.StatAsync(path, token);
        return await ReadKnownAsync(
            stat,
            (offset, count) =>
                offset == 0 && count == ChunkBytes
                    ? Task.FromResult(first)
                    : operations.ReadAsync(path, offset, count, token),
            int.MaxValue
        );
    }

    /// <summary>The stat-first read with a stat the caller already holds.</summary>
    internal static async Task<byte[]> ReadKnownAsync(
        TargetFileStat stat,
        Func<long, int, Task<byte[]>> readAt,
        long limit,
        Action<long>? beforeMaterialize = null,
        int chunkSize = ChunkBytes,
        bool requireRegular = false,
        bool boundRequests = false
    )
    {
        if (stat.Kind == "directory" || requireRegular && stat.Kind != "file")
            throw new IOException("Source path is not a regular file.");
        if (stat.Size > limit || stat.Size > int.MaxValue)
            throw new IOException("File exceeds the materialization limit.");
        beforeMaterialize?.Invoke(stat.Size);
        var bytes = new byte[(int)stat.Size];
        var offset = 0;
        while (true)
        {
            var requested = boundRequests
                ? (int)Math.Min(chunkSize, limit + 1 - offset)
                : chunkSize;
            var chunk = await readAt(offset, requested);
            if (chunk.Length > bytes.Length - offset)
                throw new IOException("Source file changed or returned incomplete data.");
            chunk.CopyTo(bytes, offset);
            offset += chunk.Length;
            if (chunk.Length < requested)
                break;
        }
        if (offset != bytes.Length)
            throw new IOException("Source file changed or returned incomplete data.");
        return bytes;
    }

    internal static async Task WriteAsync(
        ITargetFileOperations operations,
        string path,
        byte[] bytes,
        bool overwrite,
        CancellationToken token
    )
    {
        // An Agent folder's paths are store keys, validated already; `$` is a literal there.
        if (operations is not AgentStoreFileOperations)
            RequirePath(path);
        try
        {
            _ = await operations.StatAsync(path, token);
            if (!overwrite)
                throw new IOException(
                    "File already exists: " + path + ". Use overwrite=true to replace it."
                );
        }
        catch (Foxwarm.Nodes.NodeProviderException error) when (error.Code == "ENOENT") { }
        await operations.MakeDirectoryAsync(await operations.ParentAsync(path, token), token);
        if (operations is IWholeTargetFileWrites whole)
        {
            await whole.WriteWholeAsync(path, bytes, overwrite, token);
            return;
        }
        // Empty files still have one initial create/replace operation. Later errors retain the prefix.
        await operations.WriteAsync(
            path,
            bytes[..Math.Min(ChunkBytes, bytes.Length)],
            overwrite ? "w" : "wx",
            token
        );
        for (var offset = ChunkBytes; offset < bytes.Length; offset += ChunkBytes)
            await operations.WriteAsync(
                path,
                bytes[offset..Math.Min(offset + ChunkBytes, bytes.Length)],
                "a",
                token
            );
    }
}
