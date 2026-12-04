using System.Buffers.Text;
using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Foxwarm.NodeApp;

// A validated pairing: Main's androidPairing payload for one Node. BaseUrl is normalized the
// way Main normalizes onboarding addresses (absolute, no trailing slash).
internal sealed record NodePairing(string BaseUrl, string NodeId, string AuthToken)
{
    internal Uri Address => new(BaseUrl);

    // The server named in confirmations and menus: the host in its ASCII (punycode) form,
    // plus the port when it isn't the scheme's default.
    internal string DisplayHost => DisplayHostOf(BaseUrl);

    // Plain http to a host other than loopback.
    internal bool Unencrypted =>
        Address.Scheme == Uri.UriSchemeHttp && !IsLoopback(Address);

    // The same server address and Node ID, regardless of the token.
    internal bool SameNode(string? baseUrl, string? nodeId) =>
        baseUrl is not null
        && nodeId == NodeId
        && Uri.TryCreate(baseUrl, UriKind.Absolute, out var other)
        && Uri.Compare(
            other,
            Address,
            UriComponents.SchemeAndServer | UriComponents.Path,
            UriFormat.UriEscaped,
            StringComparison.OrdinalIgnoreCase
        ) == 0;

    internal static string DisplayHostOf(string baseUrl)
    {
        if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var address))
            return baseUrl;
        var host = address.HostNameType == UriHostNameType.IPv6 ? "[" + address.DnsSafeHost + "]" : address.IdnHost;
        return address.IsDefaultPort ? host : host + ":" + address.Port.ToString(System.Globalization.CultureInfo.InvariantCulture);
    }

    private static bool IsLoopback(Uri address) =>
        address.IsLoopback
        || (IPAddress.TryParse(address.DnsSafeHost, out var ip) && IPAddress.IsLoopback(ip));
}

internal enum NodePairingError
{
    // Not a pairing link, or a payload that doesn't validate. Shown without echoing it.
    Invalid,
    // A well-formed payload of a newer version than this app understands.
    UpdateRequired,
}

internal readonly record struct NodePairingResult(NodePairing? Pairing, NodePairingError? Error)
{
    internal static NodePairingResult Failed(NodePairingError error) => new(null, error);
}

// The pairing link `foxwarm-node://pair?p=<base64url(UTF-8 JSON of androidPairing)>`, which
// the WebUI opens and the tray's Paste pairing code reads. Parsing is exact: anything that
// doesn't validate is Invalid, and nothing of it is logged or shown.
internal static partial class NodePairingLink
{
    internal const string Scheme = "foxwarm-node";
    internal const string PayloadType = "foxwarm-node";
    internal const int PayloadVersion = 1;
    internal const int MaxLinkLength = 8192;
    internal const int MaxBaseUrlLength = 2048;
    internal const int MaxTokenLength = 256;

    private const string Prefix = Scheme + "://pair";

    internal static NodePairingResult Parse(string? text)
    {
        var link = text?.Trim();
        if (string.IsNullOrEmpty(link) || link.Length > MaxLinkLength)
            return NodePairingResult.Failed(NodePairingError.Invalid);
        if (!link.StartsWith(Prefix, StringComparison.OrdinalIgnoreCase))
            return NodePairingResult.Failed(NodePairingError.Invalid);
        var rest = link.AsSpan(Prefix.Length);
        // Some launchers add a path separator before the query.
        if (rest.StartsWith("/"))
            rest = rest[1..];
        if (!rest.StartsWith("?p="))
            return NodePairingResult.Failed(NodePairingError.Invalid);
        var encoded = rest[3..].ToString();
        // A launcher may percent-encode the padding.
        encoded = encoded.Replace("%3D", "=", StringComparison.OrdinalIgnoreCase).TrimEnd('=');
        if (encoded.Length == 0 || !Base64UrlCharacters().IsMatch(encoded))
            return NodePairingResult.Failed(NodePairingError.Invalid);
        JsonObject payload;
        try
        {
            var bytes = Base64Url.DecodeFromChars(encoded);
            var json = new UTF8Encoding(false, throwOnInvalidBytes: true).GetString(bytes);
            if (JsonNode.Parse(json) is not JsonObject parsed)
                return NodePairingResult.Failed(NodePairingError.Invalid);
            payload = parsed;
        }
        catch (Exception error) when (error is FormatException or ArgumentException or System.Text.Json.JsonException or DecoderFallbackException or InvalidOperationException)
        {
            return NodePairingResult.Failed(NodePairingError.Invalid);
        }
        return FromPayload(payload);
    }

    internal static NodePairingResult FromPayload(JsonObject payload)
    {
        try
        {
            if (Text(payload, "type") != PayloadType)
                return NodePairingResult.Failed(NodePairingError.Invalid);
            if (payload["version"] is not JsonValue versionValue || !versionValue.TryGetValue<double>(out var version) || version != Math.Floor(version))
                return NodePairingResult.Failed(NodePairingError.Invalid);
            if (version > PayloadVersion && version <= int.MaxValue)
                return NodePairingResult.Failed(NodePairingError.UpdateRequired);
            if (version != PayloadVersion)
                return NodePairingResult.Failed(NodePairingError.Invalid);
            var baseUrl = NormalizeBaseUrl(Text(payload, "baseUrl"));
            var nodeId = Text(payload, "nodeId");
            var token = Text(payload, "authToken");
            if (baseUrl is null || !ValidNodeId(nodeId) || !ValidToken(token))
                return NodePairingResult.Failed(NodePairingError.Invalid);
            return new(new NodePairing(baseUrl, nodeId!, token!), null);
        }
        catch (Exception error) when (error is InvalidOperationException or FormatException or ArgumentException)
        {
            return NodePairingResult.Failed(NodePairingError.Invalid);
        }
    }

    // The link for a pairing, as the WebUI composes it. Used by tests and qualification.
    internal static string Compose(NodePairing pairing)
    {
        var payload = new JsonObject
        {
            ["type"] = PayloadType,
            ["version"] = PayloadVersion,
            ["baseUrl"] = pairing.BaseUrl,
            ["nodeId"] = pairing.NodeId,
            ["authToken"] = pairing.AuthToken,
        };
        return Prefix + "?p=" + Base64Url.EncodeToString(Encoding.UTF8.GetBytes(payload.ToJsonString()));
    }

    // Main's onboarding address rule: absolute http(s), a host, no user info, query or
    // fragment, no control characters or backslashes, at most MaxBaseUrlLength characters.
    internal static string? NormalizeBaseUrl(string? value)
    {
        if (
            value is null
            || value.Length == 0
            || value.Length > MaxBaseUrlLength
            || value.Any(c => c <= '\x20' || c == '\x7f')
            || value.Contains('\\')
            || value.Contains('?')
            || value.Contains('#')
            || !(value.StartsWith("https://", StringComparison.OrdinalIgnoreCase) || value.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
            || !Uri.TryCreate(value, UriKind.Absolute, out var parsed)
            || parsed.Scheme is not ("http" or "https")
            || parsed.Host.Length == 0
            || parsed.UserInfo.Length > 0
        )
            return null;
        return parsed.AbsoluteUri.TrimEnd('/');
    }

    internal static bool ValidNodeId(string? id) =>
        id is { Length: > 0 }
        && NodeIdCharacters().IsMatch(id)
        && !id.Equals("master", StringComparison.OrdinalIgnoreCase);

    internal static bool ValidToken(string? token) =>
        token is { Length: > 0 and <= MaxTokenLength } && token.All(c => c is >= '\x21' and <= '\x7e');

    private static string? Text(JsonObject payload, string key) =>
        payload[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    [GeneratedRegex("^[A-Za-z0-9_-]+$", RegexOptions.CultureInvariant)]
    private static partial Regex NodeIdCharacters();

    [GeneratedRegex("^[A-Za-z0-9_-]+$", RegexOptions.CultureInvariant)]
    private static partial Regex Base64UrlCharacters();
}
