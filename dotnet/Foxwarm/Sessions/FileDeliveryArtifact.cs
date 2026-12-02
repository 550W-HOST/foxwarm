using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal static class FileDeliveryArtifact
{
    // The shared browser parser accepts only these bounded values, not arbitrary tool text:
    // version 1 names a Main-owned physical path (file mode, unchanged), version 2 an Agent-store
    // location (without a master Node).
    internal static JsonObject Create(
        string targetKind,
        string targetId,
        string name,
        long size,
        string path,
        string sourceNode,
        string? mimeType = null
    )
    {
        foreach (
            var (value, maximum) in new[]
            {
                (targetId, 512),
                (name, 512),
                (path, 4096),
                (sourceNode, 193),
            }
        )
            if (value.Length == 0 || value.Length > maximum || value.Contains('\0'))
                throw new InvalidDataException(
                    "File delivery metadata exceeds the supported bounds."
                );
        if (
            name.Contains('/')
            || name.Contains('\\')
            || !Path.IsPathFullyQualified(path)
            || size is < 0 or > 9007199254740991L
        )
            throw new InvalidDataException("File delivery metadata is invalid.");
        return new JsonObject
        {
            ["version"] = 1,
            ["deliveryId"] = Guid.NewGuid().ToString(),
            ["targetKind"] = targetKind,
            ["targetId"] = targetId,
            ["fileName"] = name,
            ["mimeType"] = string.IsNullOrEmpty(mimeType) ? Mime(name) : mimeType,
            ["sizeBytes"] = size,
            ["downloadPath"] = path,
            ["downloadNodeId"] = "master",
            ["sourceNodeId"] = sourceNode,
        };
    }

    // A copy kept in an Agent's own store, readable through `@agent` and the store download route.
    internal static JsonObject CreateStored(
        string targetKind,
        string targetId,
        string name,
        long size,
        string agent,
        string storePath,
        string sourceNode,
        string mimeType
    )
    {
        AgentCatalog.ValidateName(agent);
        AgentFilePaths.Require(storePath);
        foreach (
            var (value, maximum) in new[]
            {
                (targetId, 512),
                (name, 512),
                (agent, 512),
                (storePath, 4096),
                (sourceNode, 193),
            }
        )
            if (value.Length == 0 || value.Length > maximum || value.Contains('\0'))
                throw new InvalidDataException(
                    "File delivery metadata exceeds the supported bounds."
                );
        if (name.Contains('/') || name.Contains('\\') || size is < 0 or > 9007199254740991L)
            throw new InvalidDataException("File delivery metadata is invalid.");
        return new JsonObject
        {
            ["version"] = 2,
            ["deliveryId"] = Guid.NewGuid().ToString(),
            ["targetKind"] = targetKind,
            ["targetId"] = targetId,
            ["fileName"] = name,
            // A Node-reported type the reader would refuse falls back to the name's.
            ["mimeType"] =
                mimeType.Length is > 0 and <= 128 && !mimeType.Contains('\0') ? mimeType : Mime(name),
            ["sizeBytes"] = size,
            ["location"] = new JsonObject
            {
                ["kind"] = "agent",
                ["agent"] = agent,
                ["path"] = storePath,
            },
            ["sourceNodeId"] = sourceNode,
        };
    }

    internal static string Mime(string name) =>
        Path.GetExtension(name).ToLowerInvariant() switch
        {
            ".jpg" or ".jpeg" => "image/jpeg",
            ".png" => "image/png",
            ".gif" => "image/gif",
            ".webp" => "image/webp",
            ".bmp" => "image/bmp",
            ".svg" => "image/svg+xml",
            ".pdf" => "application/pdf",
            ".txt" => "text/plain",
            ".md" => "text/markdown",
            ".json" => "application/json",
            ".zip" => "application/zip",
            ".tar" => "application/x-tar",
            ".gz" => "application/gzip",
            _ => "application/octet-stream",
        };
}
