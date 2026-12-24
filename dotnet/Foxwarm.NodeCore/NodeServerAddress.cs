using System.Globalization;

namespace Foxwarm.CliNode;

// Whether two addresses name the same Foxwarm server: the same scheme, host (letter case and
// IDN form ignored), port (default ports filled in) and base path (case-sensitive, a trailing
// slash ignored). A reverse proxy may route paths that differ only in case to different
// servers, so paths aren't folded. Every comparison of server addresses uses this rule: the
// exec registry's owner check and the Node app's connections.
internal static class NodeServerAddress
{
    // Addresses that aren't absolute URLs (a CLI --host without a scheme) compare as written.
    internal static bool Same(string? first, string? second) =>
        first is not null
        && second is not null
        && (Key(first) ?? first.Trim().TrimEnd('/')) == (Key(second) ?? second.Trim().TrimEnd('/'));

    // The comparable form `scheme://host:port/path`, or null for an address that isn't absolute.
    internal static string? Key(string? address)
    {
        if (string.IsNullOrWhiteSpace(address) || !Uri.TryCreate(address.Trim(), UriKind.Absolute, out var uri))
            return null;
        return uri.Scheme.ToLowerInvariant()
            + "://"
            + uri.IdnHost.ToLowerInvariant()
            + ":"
            + uri.Port.ToString(CultureInfo.InvariantCulture)
            + uri.AbsolutePath.TrimEnd('/');
    }
}
