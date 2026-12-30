using System.Security.Cryptography;
using System.Security.AccessControl;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.CliNode;

internal sealed class NodeFileTransfer(NodePaths paths)
{
    internal async Task<JsonObject> Read(
        string raw,
        string agent,
        bool restrict,
        string? sessionCwd = null,
        string? expected = null
    )
    {
        var path = paths.Transfer(raw, agent, restrict, sessionCwd);
        NodePathPolicy.Require(path, expected, raw);
        if (NativeFileKind.Read(path) != "file")
            throw new InvalidDataException("Not a file: " + raw);
        var bytes = await File.ReadAllBytesAsync(path);
        var metadataPath = raw.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var (mime, image) = Mime(metadataPath);
        return new JsonObject
        {
            ["filePath"] = raw,
            ["name"] = Path.GetFileName(metadataPath),
            ["sizeBytes"] = bytes.LongLength,
            ["mimeType"] = mime,
            ["isImage"] = image,
            ["sha256"] = Convert.ToHexStringLower(SHA256.HashData(bytes)),
            ["dataBase64"] = Convert.ToBase64String(bytes),
        };
    }

    internal async Task<JsonObject> Write(
        string raw,
        string agent,
        string data,
        bool overwrite,
        bool restrict,
        string? sessionCwd = null,
        string? expected = null,
        bool privateCreate = false
    )
    {
        if (privateCreate && (overwrite || !Path.IsPathFullyQualified(raw)))
            throw new InvalidDataException("Private creation requires a new absolute path.");
        var path = paths.Transfer(raw, agent, restrict, sessionCwd);
        NodePathPolicy.RequireEntry(path, expected, raw);
        var existed = NodeFileTools.Exists(path);
        var existsMessage = $"File already exists: {raw}. Use overwrite=true to replace it.";
        if (existed && !overwrite)
            throw new InvalidDataException(existsMessage);
        var bytes = DecodeBase64(data);
        if (!privateCreate)
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temporary =
            path
            + "."
            + Environment.ProcessId
            + "."
            + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(6))
            + ".tmp";
        var file = privateCreate
            ? CreatePrivate(temporary)
            : new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        try
        {
            await using (file)
                await file.WriteAsync(bytes);
            // Same-directory rename replaces a final symlink, unlike ordinary content writes.
            File.Move(temporary, path, overwrite);
        }
        finally
        {
            File.Delete(temporary);
        }
        return new JsonObject
        {
            ["filePath"] = raw,
            ["absolutePath"] = path,
            ["sizeBytes"] = bytes.LongLength,
            ["sha256"] = Convert.ToHexStringLower(SHA256.HashData(bytes)),
            ["overwritten"] = existed,
        };
    }

    private static FileStream CreatePrivate(string path)
    {
        if (!OperatingSystem.IsWindows())
            return new FileStream(path, new FileStreamOptions
            {
                Mode = FileMode.CreateNew,
                Access = FileAccess.Write,
                Share = FileShare.None,
                UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite,
            });

        using var identity = System.Security.Principal.WindowsIdentity.GetCurrent();
        var user = identity.User ?? throw new IOException("Cannot determine credential file owner.");
        var acl = new FileSecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl, AccessControlType.Allow));
        return new FileInfo(path).Create(FileMode.CreateNew, FileSystemRights.FullControl,
            FileShare.None, 4096, FileOptions.None, acl);
    }

    // Node Buffer's base64 input accepts the URL alphabet, missing padding and ignored nonalphabet bytes.
    internal static byte[] DecodeBase64(string text)
    {
        var clean = new System.Text.StringBuilder();
        foreach (var ch in text)
        {
            if (ch == '=')
                break;
            if (ch is >= 'A' and <= 'Z' or >= 'a' and <= 'z' or >= '0' and <= '9' or '+' or '/')
                clean.Append(ch);
            else if (ch is '-' or '_')
                clean.Append(ch == '-' ? '+' : '/');
        }
        if (clean.Length % 4 == 1)
            clean.Length--;
        while (clean.Length % 4 != 0)
            clean.Append('=');
        return Convert.FromBase64String(clean.ToString());
    }

    internal static (string Mime, bool Image) Mime(string path) =>
        Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".png" => ("image/png", true),
            ".jpg" or ".jpeg" => ("image/jpeg", true),
            ".gif" => ("image/gif", true),
            ".webp" => ("image/webp", true),
            ".bmp" => ("image/bmp", true),
            ".svg" => ("image/svg+xml", true),
            ".json" => ("application/json", false),
            ".txt" or ".ts" or ".js" or ".sh" => ("text/plain", false),
            ".md" => ("text/markdown", false),
            ".yaml" or ".yml" => ("application/yaml", false),
            _ => ("application/octet-stream", false),
        };
}
