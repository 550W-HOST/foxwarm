using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Tools;
using Microsoft.Win32.SafeHandles;

namespace Foxwarm.CliNode;

// Answers Main's path-resolution request and checks, right before an effect, that a path still
// resolves to the location Main authorized.
internal static class NodePathPolicy
{
    // Paths resolve exactly as the tool or transfer that will use them resolves them.
    internal static JsonObject Resolve(NodePaths paths, string node, JsonObject args)
    {
        var agent = NodeFileTools.Text(args["agentName"]);
        var cwd = NodeFileTools.Text(args["sessionCwd"]);
        // An external caller has no Agent directory; its default is the startup directory.
        if (agent is null && string.IsNullOrEmpty(cwd))
            cwd = paths.StartupDirectory;
        var items = args["paths"] as JsonArray ?? [];
        var roots = args["roots"] as JsonArray ?? [];
        if (items.Count + roots.Count > NodePathProtocol.MaxItems)
            throw new InvalidDataException("Too many paths in one request.");
        static JsonNode Result(Func<string?> resolve)
        {
            try
            {
                return resolve() is { } path
                    ? new JsonObject { ["resolved"] = path }
                    : new JsonObject { ["outside"] = true };
            }
            catch (Exception error) when (error is not OutOfMemoryException)
            {
                return new JsonObject { ["error"] = error.GetType().Name };
            }
        }
        return new JsonObject
        {
            ["separator"] = Path.DirectorySeparatorChar.ToString(),
            ["ignoreCase"] = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS(),
            ["paths"] = new JsonArray(
                items
                    .Select(item =>
                        (JsonNode?)Result(() =>
                            item?["kind"]?.GetValue<string>() == "cwd"
                                ? Canonical(paths.ExecCwd(item["path"], cwd, agent, node).Cwd)
                                : Canonical(paths.Resolve(NodeFileTools.Text(item?["path"]), agent, cwd))
                        )
                    )
                    .ToArray()
            ),
            // A directory that is not absolute here (`C:\x` on Linux) contains no path.
            ["roots"] = new JsonArray(
                roots
                    .Select(root => (JsonNode?)DirectoryResult(NodeFileTools.Text(root)))
                    .ToArray()
            ),
        };
    }

    private static JsonObject DirectoryResult(string? text)
    {
        try
        {
            if (text is null || !Path.IsPathFullyQualified(text)
                || OperatingSystem.IsWindows() && text[1] == ':'
                    && !Environment.GetLogicalDrives().Contains(Path.GetPathRoot(text), StringComparer.OrdinalIgnoreCase))
                return new JsonObject { ["outside"] = true };
            var location = Canonical(text, true, out var partial);
            // Older readers must treat a partial answer as unknown, never as a grant.
            return new JsonObject { [partial ? "partial" : "resolved"] = location };
        }
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            return new JsonObject { ["error"] = error.GetType().Name };
        }
    }

    internal static string Canonical(string path) => Canonical(path, false, out _);

    private static string Canonical(string path, bool ruleDirectory, out bool partial)
    {
        if (!OperatingSystem.IsWindows())
            return CanonicalPaths.Potential(path, ruleDirectory, out partial);
        // Device forms bypass normalization, so their text proves nothing about the location.
        if (path.StartsWith(@"\\?\", StringComparison.Ordinal) || path.StartsWith(@"\\.\", StringComparison.Ordinal))
            throw new InvalidDataException("Device paths cannot be resolved for authorization.");
        var location = CanonicalPaths.Potential(path, ruleDirectory, out partial);
        return WindowsName(location, ruleDirectory, ref partial);
    }

    // Windows names one file in several ways (case, 8.3 names, substituted drives). The existing
    // part takes the name the filesystem reports; the rest stays as written.
    private static string WindowsName(string path, bool ruleDirectory, ref bool partial)
    {
        var rest = new Stack<string>();
        var current = path;
        while (!File.Exists(current) && !Directory.Exists(current))
        {
            rest.Push(Path.GetFileName(current));
            current =
                Path.GetDirectoryName(current)
                ?? throw new IOException("Path has no existing parent.");
        }
        // An alternate data stream belongs to another file.
        if (rest.Any(name => name.Length == 0 || name.Contains(':')))
            throw new InvalidDataException("Path cannot be resolved for authorization.");
        using var handle = CreateFile(current, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            if (ruleDirectory && Marshal.GetLastPInvokeError() == 5 && Path.GetDirectoryName(current) is { } parent)
            {
                partial = true;
                return Path.Combine(WindowsName(parent, true, ref partial), Path.GetRelativePath(parent, path));
            }
            throw new IOException("Path cannot be resolved for authorization.");
        }
        var buffer = new char[32768];
        var length = GetFinalPathNameByHandle(handle, buffer, (uint)buffer.Length, 0);
        if (length == 0 || length >= buffer.Length)
            throw new IOException("Path cannot be resolved for authorization.");
        var final = new string(buffer, 0, (int)length);
        final =
            final.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase) ? @"\\" + final[8..]
            : final.StartsWith(@"\\?\", StringComparison.Ordinal) ? final[4..]
            : final;
        return Path.TrimEndingDirectorySeparator(Path.Combine(rest.Prepend(final).ToArray()));
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "CreateFileW", ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(
        string path,
        uint access,
        uint share,
        IntPtr securityAttributes,
        uint disposition,
        uint flags,
        IntPtr template
    );

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetFinalPathNameByHandleW", ExactSpelling = true)]
    private static extern uint GetFinalPathNameByHandle(
        SafeFileHandle file,
        [Out] char[] path,
        uint capacity,
        uint flags
    );

    internal static void Require(string path, string? expected, string display)
    {
        if (expected is null)
            return;
        string actual;
        try
        {
            actual = Canonical(path);
        }
        catch (Exception error)
            when (error is IOException or UnauthorizedAccessException or ArgumentException)
        {
            throw Changed(display);
        }
        if (!string.Equals(actual, expected, StringComparison.Ordinal))
            throw Changed(display);
    }

    // An effect that replaces or removes the entry itself acts beside a final link, not on the
    // target that was authorized.
    internal static void RequireEntry(string path, string? expected, string display)
    {
        Require(path, expected, display);
        if (expected is not null && new FileInfo(path).LinkTarget is not null)
            throw new NodeFileException(
                NodePathProtocol.Changed,
                "The path is a symbolic link, which a directory rule does not allow replacing or deleting: " + display
            );
    }

    private static NodeFileException Changed(string display) =>
        new(
            NodePathProtocol.Changed,
            "The path no longer resolves to the location that was authorized: " + display
        );
}

// The resolved paths Main authorized for one tool call, by the path text of the call. Null when
// Main sent none: no directory rule applied.
internal sealed class ExpectedPaths
{
    private readonly Dictionary<string, string> resolved = new(StringComparer.Ordinal);

    internal static ExpectedPaths? Parse(JsonNode? value)
    {
        if (value is null)
            return null;
        var result = new ExpectedPaths();
        foreach (var item in value as JsonArray ?? throw Invalid())
            result.resolved[NodeFileTools.Text(item?["path"]) ?? throw Invalid()] =
                NodeFileTools.Text(item?["resolved"]) ?? throw Invalid();
        return result;
    }

    private static InvalidDataException Invalid() => new("Invalid expectedPaths.");

    internal IEnumerable<string> Paths => resolved.Keys;

    internal string? For(string raw) => resolved.GetValueOrDefault(raw);
}
