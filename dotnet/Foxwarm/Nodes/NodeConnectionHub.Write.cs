using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Nodes;

internal sealed partial class NodeConnectionHub
{
    private static readonly string[] WriteArguments =
    [
        "filePath",
        "content",
        "contentRef",
        "overwrite",
        "createDirs",
    ];

    // Old Nodes have no contentRef support. Main resolves a ref to ordinary write content, and
    // caches a failed write payload using the existing-file and missing-parent messages both the
    // TypeScript shared tools and the managed Node file tools emit.
    private async Task<JsonNode?> ExecuteWriteAsync(
        Connection connection,
        JsonObject args,
        string sessionId,
        string agent,
        string currentNode,
        string? cwd,
        bool programmatic,
        CancellationToken token,
        SessionOwner? owner,
        Action<JsonNode?>? pathMetadata
    )
    {
        var pathText = SessionWait.Text(args["filePath"]);
        var reference = SessionGoal.Trim(SessionWait.Text(args["contentRef"]) ?? "");
        var overwrite =
            args["overwrite"] is JsonValue overwriteValue
            && overwriteValue.TryGetValue<bool>(out var overwriteFlag)
            && overwriteFlag;
        var createDirs =
            args["createDirs"] is JsonValue createDirsValue
            && createDirsValue.TryGetValue<bool>(out var createDirsFlag)
            && createDirsFlag;
        if (reference.Length > 0)
        {
            if (pathText is null)
                throw new InvalidDataException("Invalid workspace tool arguments.");
            if (args.Any(item => !WriteArguments.Contains(item.Key)))
                throw new InvalidDataException("Unsupported file tool argument.");
            foreach (var key in new[] { "overwrite", "createDirs" })
                if (
                    args.ContainsKey(key)
                    && (args[key] is not JsonValue flag || !flag.TryGetValue<bool>(out _))
                )
                    throw new InvalidDataException(key + " must be boolean.");
            if (args.ContainsKey("content"))
                throw new InvalidDataException(
                    "write accepts either content or contentRef, not both."
                );
            if (!overwrite)
                throw new InvalidDataException("write with contentRef requires overwrite=true.");
            var cached = pendingWrites.Peek(reference, sessionId, agent, owner);
            var retry = new JsonObject
            {
                ["filePath"] = pathText,
                ["content"] = cached,
                ["overwrite"] = true,
            };
            if (createDirs)
                retry["createDirs"] = true;
            try
            {
                var result = await ExecuteOnceAsync(
                    connection,
                    "write",
                    retry,
                    sessionId,
                    agent,
                    currentNode,
                    cwd,
                    programmatic,
                    token,
                    null,
                    owner,
                    pathMetadata: pathMetadata
                );
                pendingWrites.Consume(reference);
                return result;
            }
            catch (NodeToolException error)
            {
                if (TryWriteFailure(error, createDirs, out var parents))
                    throw error.WithDetailSuffix(
                        PendingWriteRefs.Hint(pathText, reference, parents)
                    );
                throw;
            }
        }
        try
        {
            return await ExecuteOnceAsync(
                connection,
                "write",
                args,
                sessionId,
                agent,
                currentNode,
                cwd,
                programmatic,
                token,
                null,
                owner,
                pathMetadata: pathMetadata
            );
        }
        catch (NodeToolException error)
        {
            if (
                pathText is not null
                && SessionWait.Text(args["content"]) is string content
                && TryWriteFailure(error, createDirs, out var parents)
            )
                throw error.WithDetailSuffix(
                    PendingWriteRefs.Hint(
                        pathText,
                        pendingWrites.Register(sessionId, agent, content, owner),
                        parents
                    )
                );
            throw;
        }
    }

    private static bool TryWriteFailure(
        NodeToolException error,
        bool createDirs,
        out bool parents
    )
    {
        parents = false;
        if (error.Detail is not { } detail)
            return false;
        if (detail.StartsWith("File already exists: ", StringComparison.Ordinal))
            return true;
        if (
            !createDirs
            && detail.StartsWith("Parent directory does not exist: ", StringComparison.Ordinal)
        )
        {
            parents = true;
            return true;
        }
        return false;
    }
}
