using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm.Channels;

internal static partial class ChannelFileNames
{
    // How a model reads a file kept in the Agent's folder on the server; part of the stored
    // descriptor, written once. Its quotes are literal, so the call reads as code.
    internal const string FolderHint =
        " hint=\"On the Foxwarm server, not on a Node. Read it with run_script: return call_tool('node:@agent/read', {'filePath': '...'}) with this path. Other Sessions of this Agent can do the same.\"";

    private static string Hint(string node) => node == AgentStorePaths.Endpoint ? FolderHint : "";

    /// <summary>
    /// Text with its file descriptors as they are without the hint for the model, for places that
    /// show, search or summarize what a person sent.
    /// </summary>
    internal static string WithoutHints(string text) =>
        text.Contains(" node=\"@agent\"", StringComparison.Ordinal) ? DescriptorHint().Replace(text, "$1") : text;

    [GeneratedRegex("(<foxwarm-(?:image|file|audio) [^<>]*? node=\"@agent\" [^<>]*?) hint=\"[^\"<>]*\"(?=[^<>]*/>)")]
    private static partial Regex DescriptorHint();

    // Source's POSIX basename/extname and ASCII-only unique storage segments.
    internal static string Extension(string filename)
    {
        var name = filename[(filename.LastIndexOf('/') + 1)..];
        var index = name.LastIndexOf('.');
        return index <= 0 || name is "." or ".." ? "" : name[index..];
    }

    internal static string StorageName(string filename, string mime, string timestamp, string nonce)
    {
        var name = filename[(filename.LastIndexOf('/') + 1)..];
        var extension = Extension(name);
        var original =
            name.Length == 0 ? "upload"
            : extension.Length > 0 ? name[..^extension.Length]
            : name;
        var safe = Regex
            .Replace(SessionGoal.Trim(original), "[^a-zA-Z0-9._-]+", "_")
            .TrimStart('.');
        if (safe.Length == 0)
            safe = "file";
        if (safe.Length > 80)
            safe = safe[..80];
        if (extension.Length > 0)
            extension = extension[..Math.Min(16, extension.Length)];
        else
            extension = mime switch
            {
                "image/jpeg" => ".jpg",
                "image/png" => ".png",
                "image/gif" => ".gif",
                "image/webp" => ".webp",
                "image/bmp" => ".bmp",
                "image/svg+xml" => ".svg",
                "application/pdf" => ".pdf",
                "text/plain" => ".txt",
                "text/markdown" => ".md",
                "application/json" => ".json",
                "application/zip" => ".zip",
                "application/gzip" => ".gz",
                "application/x-tar" => ".tar",
                _ => "",
            };
        return timestamp + "-" + nonce + "-" + safe + extension;
    }

    internal static string Escape(string value)
    {
        var normalized = Regex.Replace(
            value.Replace("\r\n", "\n").Replace('\r', '\n'),
            "[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]",
            " "
        );
        normalized = SessionGoal.Trim(
            Regex.Replace(
                normalized,
                "[\\x09-\\x0D\\x20\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]+",
                " "
            )
        );
        return normalized
            .Replace("&", "&amp;")
            .Replace("<", "&lt;")
            .Replace(">", "&gt;")
            .Replace("\"", "&quot;")
            .Replace("'", "&apos;");
    }

    internal static string Descriptor(
        string filename,
        string path,
        string mime,
        string node = "master",
        bool? isImage = null,
        bool hint = true
    ) =>
        (isImage ?? mime.StartsWith("image/", StringComparison.Ordinal))
            ? $"<foxwarm-image name=\"{Escape(filename)}\" node=\"{Escape(node)}\" path=\"{Escape(path)}\"{(hint ? Hint(node) : "")} />"
            : $"<foxwarm-file name=\"{Escape(filename)}\" node=\"{Escape(node)}\" path=\"{Escape(path)}\" mime=\"{Escape(mime)}\"{(hint ? Hint(node) : "")} />";

    // A saved clip the model can hear; its audio part follows the descriptor.
    internal static string AudioDescriptor(
        string filename,
        string path,
        string mime,
        string node,
        long durationMs
    ) =>
        $"<foxwarm-audio name=\"{Escape(filename)}\" node=\"{Escape(node)}\" path=\"{Escape(path)}\" mime=\"{Escape(mime)}\" duration=\"{Foxwarm.Audio.AudioClip.FormatDuration(durationMs)}\"{Hint(node)} />";
}
