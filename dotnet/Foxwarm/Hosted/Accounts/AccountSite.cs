using System.Net;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Lease;
using Foxwarm.Net;
using Foxwarm.Previews;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.WebUtilities;

namespace Foxwarm.Hosted.Accounts;

internal sealed record AccountSite(Uri Origin, string Template, PreviewDomain? Previews, string? OperatorHost)
{
    private IPNetwork[] TrustedProxies { get; init; } = [];

    internal static AccountSite Read(JsonObject root)
    {
        if (root["accounts"] is not JsonObject settings
            || !Uri.TryCreate(SessionWait.Text(settings["url"]), UriKind.Absolute, out var origin)
            || origin.Scheme != "https" || origin.UserInfo != "" || origin.AbsolutePath != "/"
            || origin.Query != "" || origin.Fragment != "" || origin.IdnHost.EndsWith('.') || origin.HostNameType != UriHostNameType.Dns
            || SessionWait.Text(root["url"]) is not { } template || !template.StartsWith("https://{slug}.", StringComparison.Ordinal)
            || !Uri.TryCreate(template.Replace("{slug}", "tenant"), UriKind.Absolute, out var tenant)
            || tenant.IdnHost != "tenant." + origin.IdnHost || tenant.UserInfo != "" || tenant.Query != "" || tenant.Fragment != "")
            throw new InvalidDataException("accounts.url must be the HTTPS apex of the https://{slug}.<domain> tenant URL template.");
        var previews = PreviewDomain.Read(root);
        var op = root["operator"] is JsonObject opSettings && Uri.TryCreate(SessionWait.Text(opSettings["url"]), UriKind.Absolute, out var operatorUri)
            ? operatorUri.IdnHost.TrimEnd('.') : null;
        if (previews?.Contains(origin.IdnHost) == true || origin.IdnHost == op)
            throw new InvalidDataException("The accounts hostname must be separate from operator and preview hosts.");
        var proxies = new List<IPNetwork>();
        if (settings.TryGetPropertyValue("trustedProxies", out var raw))
        {
            if (raw is not JsonArray list) throw new InvalidDataException("accounts.trustedProxies must be a list of CIDRs.");
            foreach (var item in list)
            {
                if (SessionWait.Text(item) is not { } text || !IPNetwork.TryParse(text, out var network))
                    throw new InvalidDataException("Each accounts.trustedProxies entry must be an IPv4 or IPv6 CIDR.");
                proxies.Add(EgressAddresses.EffectiveNetwork(network));
            }
        }
        return new(origin, template, previews, op) { TrustedProxies = proxies.ToArray() };
    }

    internal string ClientKey(HttpContext context)
    {
        if (context.Connection.RemoteIpAddress is not { } peer) return "local";
        var address = EgressAddresses.Effective(peer);
        bool Trusted(IPAddress ip) => TrustedProxies.Any(network => network.Contains(ip));
        if (Trusted(address))
        {
            // Each trusted hop appends its peer. Never take a client-supplied
            // prefix past the first untrusted or malformed hop.
            var chain = context.Request.Headers["X-Forwarded-For"].ToString().Split(',');
            for (var i = chain.Length - 1; i >= 0; i--)
            {
                if (!IPAddress.TryParse(chain[i].Trim(), out var hop)) break;
                var candidate = EgressAddresses.Effective(hop);
                if (Trusted(candidate)) continue;
                address = candidate;
                break;
            }
        }
        if (address.AddressFamily != System.Net.Sockets.AddressFamily.InterNetworkV6) return address.ToString();
        return Convert.ToHexString(address.GetAddressBytes().AsSpan(0, 8));
    }

    internal Uri Primary(string slug) => new(Template.Replace("{slug}", slug, StringComparison.Ordinal));

    internal Uri Target(string slug, string? host)
    {
        if (!TenantSlugs.IsValid(slug)) throw new AccountError(400, "invalid_tenant");
        var primary = Primary(slug);
        var name = (host ?? primary.IdnHost).ToLowerInvariant();
        if (name.EndsWith(':' + primary.Port.ToString(System.Globalization.CultureInfo.InvariantCulture), StringComparison.Ordinal))
            name = name[..name.LastIndexOf(':')];
        if (name.Length > 253 || !name.Split('.').All(TenantSlugs.IsValid) || IPAddress.TryParse(name, out _)
            || name == Origin.IdnHost || name == OperatorHost || Previews?.Contains(name) == true)
            throw new AccountError(400, "invalid_host");
        return new UriBuilder(primary) { Host = name }.Uri;
    }

    internal static string ReturnPath(string? path)
    {
        if (string.IsNullOrEmpty(path)) return "";
        if (path.Length > 2048 || path[0] != '/' || path.StartsWith("//", StringComparison.Ordinal)
            || path.Contains('\\') || path.Any(char.IsControl)) throw new AccountError(400, "invalid_return");
        return path;
    }
}

internal sealed class AccountError(int status, string code) : Exception(code)
{
    internal int Status => status;
    internal IResult Result => Results.Content(new JsonObject { ["error"] = Message, ["code"] = Message }.ToJsonString(), "application/json", statusCode: status);
}

internal static class AccountSecrets
{
    internal static string New() => WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
    internal static byte[] Hash(string value) => SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(value));
    internal static string Challenge(string value) => WebEncoders.Base64UrlEncode(Hash(value));
}

// Fixed one-minute windows. Bound memory independently of the number of callers.
internal sealed class AccountRates
{
    private readonly Dictionary<(string Route, string Key), int> counts = [];
    private readonly Queue<(string Route, string Key)> oldest = [];
    private long start = Environment.TickCount64;

    internal void Check(string route, string key, int limit)
    {
        lock (counts)
        {
            var now = Environment.TickCount64;
            if (now - start >= 60000)
            {
                counts.Clear();
                oldest.Clear();
                start = now;
            }
            var count = counts.GetValueOrDefault((route, key));
            if (count >= limit) throw new AccountError(429, "rate_limited");
            if (count == 0)
            {
                if (counts.Count == 65536) counts.Remove(oldest.Dequeue());
                oldest.Enqueue((route, key));
            }
            counts[(route, key)] = count + 1;
        }
    }
}
