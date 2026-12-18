using System.Security.Cryptography;
using System.Text;

namespace Foxwarm.NodeApp;

// The rules for several server connections (decision D-node-app-connections): at most
// MaxConnections, one per server, and the names of a further connection's directories.
internal static class NodeAppConnections
{
    internal const int MaxConnections = 5;

    // Names beside the Agent folder that a server folder must not take: the Agent folder
    // itself, and the other directories FOXWARM_NODE_APP_DIR puts there.
    private static readonly string[] Reserved = ["agents", "state", "logs", "home"];

    // The same server: scheme, host, port and base path, ignoring case.
    internal static bool SameServer(string? first, string? second) =>
        Uri.TryCreate(first, UriKind.Absolute, out var one)
        && Uri.TryCreate(second, UriKind.Absolute, out var other)
        && Uri.Compare(
            one,
            other,
            UriComponents.SchemeAndServer | UriComponents.Path,
            UriFormat.UriEscaped,
            StringComparison.OrdinalIgnoreCase
        ) == 0;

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
    // connection or a reserved name has it.
    internal static string NewFolder(string host, IEnumerable<string?> taken)
    {
        var used = new HashSet<string>(taken.OfType<string>().Concat(Reserved), StringComparer.OrdinalIgnoreCase);
        var name = FolderName(host);
        var candidate = name;
        for (var suffix = 2; used.Contains(candidate); suffix++)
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
