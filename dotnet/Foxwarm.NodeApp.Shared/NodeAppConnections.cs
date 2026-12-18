using System.Security.Cryptography;
using System.Text;
using Foxwarm.CliNode;

namespace Foxwarm.NodeApp;

// The rules for several server connections (decision D-node-app-connections): at most
// MaxConnections, one per server, and the names of a further connection's directories.
internal static class NodeAppConnections
{
    internal const int MaxConnections = 5;

    // Names beside the Agent folder that a server folder must not take: the Agent folder
    // itself, and the other directories FOXWARM_NODE_APP_DIR puts there.
    private static readonly string[] Reserved = ["agents", "state", "logs", "home"];

    // The same server: scheme, host and port, and the base path with its letter case
    // (NodeServerAddress, the rule the exec registry uses too).
    internal static bool SameServer(string? first, string? second) => NodeServerAddress.Same(first, second);

    // How menus and dialogs name each server: its host (with a non-default port), as with one
    // connection; the base path too where two connections would read the same, and the scheme
    // where that still isn't enough (`lab.example/one`, `http://lab.example:8080`).
    internal static string[] Labels(IReadOnlyList<string?> baseUrls)
    {
        var labels = baseUrls.Select(url => url is null ? "" : NodePairing.DisplayHostOf(url)).ToArray();
        Distinguish(labels, baseUrls, WithPath);
        Distinguish(labels, baseUrls, url => (Uri.TryCreate(url, UriKind.Absolute, out var uri) ? uri.Scheme + "://" : "") + WithPath(url));
        return labels;
    }

    private static void Distinguish(string[] labels, IReadOnlyList<string?> baseUrls, Func<string, string> longer)
    {
        var repeated = labels
            .GroupBy(label => label, StringComparer.Ordinal)
            .Where(group => group.Count() > 1)
            .Select(group => group.Key)
            .ToHashSet(StringComparer.Ordinal);
        for (var index = 0; index < labels.Length; index++)
            if (repeated.Contains(labels[index]) && baseUrls[index] is { } url)
                labels[index] = longer(url);
    }

    private static string WithPath(string baseUrl) =>
        NodePairing.DisplayHostOf(baseUrl)
        + (Uri.TryCreate(baseUrl, UriKind.Absolute, out var uri) ? uri.AbsolutePath.TrimEnd('/') : "");

    // A path segment from a server's display host: lowercase ASCII letters, digits, dots,
    // hyphens and underscores; anything else becomes a hyphen ("127.0.0.1:3002" is
    // "127.0.0.1-3002").
    internal static string FolderName(string host)
    {
        var name = new StringBuilder(host.Length);
        foreach (var character in host.ToLowerInvariant())
            name.Append(char.IsAsciiLetterOrDigit(character) || character is '.' or '-' or '_' ? character : '-');
        var trimmed = name.ToString().Trim('.', '-');
        return trimmed.Length == 0 ? "server" : trimmed;
    }

    // The folder of a connection added for the host: its name, or with -2, -3… when another
    // connection or a reserved name has it, or when it exists already (left by a connection that
    // was forgotten; its files may belong to another server).
    internal static string NewFolder(string host, IEnumerable<string?> taken, Func<string, bool>? exists = null)
    {
        var used = new HashSet<string>(taken.OfType<string>().Concat(Reserved), StringComparer.OrdinalIgnoreCase);
        var name = FolderName(host);
        var candidate = name;
        for (var suffix = 2; used.Contains(candidate) || exists?.Invoke(candidate) == true; suffix++)
            candidate = name + "-" + suffix.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return candidate;
    }

    // A further connection's ID: six lowercase letters and digits.
    internal static string NewId(IEnumerable<string> taken)
    {
        const string alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
        var used = taken.ToHashSet(StringComparer.Ordinal);
        while (true)
        {
            var id = new string(RandomNumberGenerator.GetItems<char>(alphabet, 6));
            if (id != NodeAppConnectionSettings.RootId && !used.Contains(id))
                return id;
        }
    }
}
