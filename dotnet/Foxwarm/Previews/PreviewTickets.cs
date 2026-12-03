using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.WebUtilities;

namespace Foxwarm.Previews;

// Admission is generation-local for a short-lived grant. A move drops outstanding grants;
// the host-bound preview cookie remains valid on the next owner at the same credential version.
internal sealed class PreviewTickets(string signingKey, string tenant, long credentialVersion, TimeProvider time)
{
    internal const string Enter = "/__foxwarm/preview/enter";
    internal static readonly TimeSpan Lifetime = TimeSpan.FromHours(8);
    private readonly byte[] key = HMACSHA256.HashData(Encoding.UTF8.GetBytes(signingKey), "foxwarm/preview/v1"u8);
    private readonly Dictionary<string, long> issued = new(StringComparer.Ordinal);
    private long Now => time.GetUtcNow().ToUnixTimeSeconds();

    internal static bool LocalPath(string path) => path.Length is > 0 and <= 8192 && path[0] == '/'
        && !path.StartsWith("//", StringComparison.Ordinal) && !path.Contains('\\') && !path.Any(char.IsControl);

    internal string Grant(string id, string authority, string path)
    {
        if (!LocalPath(path)) throw new ArgumentException("A preview path must start with one slash and stay on the preview host.");
        var nonce = WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(16));
        var expiry = Now + 60;
        lock (issued)
        {
            foreach (var old in issued.Where(pair => pair.Value <= Now).Select(pair => pair.Key).ToArray()) issued.Remove(old);
            if (issued.Count >= 4096) throw new Limits.TenantLimitException("previewGrants", "Too many preview grants are outstanding.");
            issued.Add(nonce, expiry);
        }
        return Sign("grant", id, authority, expiry, path, nonce);
    }

    internal string? Consume(string? grant, string id, string authority)
    {
        if (Verify(grant, "grant", id, authority) is not { } body || (string?)body["path"] is not { } path
            || !LocalPath(path) || (string?)body["nonce"] is not { } nonce) return null;
        lock (issued) return issued.Remove(nonce, out var expiry) && expiry > Now ? path : null;
    }

    internal string Cookie(string id, string authority) => Sign("cookie", id, authority, Now + (long)Lifetime.TotalSeconds, null, null);
    internal bool Authorized(string? cookie, string id, string authority) => Verify(cookie, "cookie", id, authority) != null;

    private string Sign(string kind, string id, string authority, long expiry, string? path, string? nonce)
    {
        var payload = new JsonObject { ["type"] = kind, ["id"] = id, ["host"] = authority, ["tenant"] = tenant,
            ["version"] = credentialVersion, ["exp"] = expiry, ["path"] = path, ["nonce"] = nonce };
        var bytes = Encoding.UTF8.GetBytes(payload.ToJsonString());
        return WebEncoders.Base64UrlEncode(bytes) + "." + WebEncoders.Base64UrlEncode(HMACSHA256.HashData(key, bytes));
    }

    private JsonObject? Verify(string? ticket, string kind, string id, string authority)
    {
        if (ticket is null || ticket.Length > 65536) return null;
        var split = ticket.IndexOf('.');
        if (split < 1) return null;
        try
        {
            var bytes = WebEncoders.Base64UrlDecode(ticket[..split]);
            var mac = WebEncoders.Base64UrlDecode(ticket[(split + 1)..]);
            if (!CryptographicOperations.FixedTimeEquals(mac, HMACSHA256.HashData(key, bytes))) return null;
            var body = JsonNode.Parse(bytes) as JsonObject;
            return body != null && (string?)body["type"] == kind && (string?)body["id"] == id && (string?)body["host"] == authority
                && (string?)body["tenant"] == tenant && (long?)body["version"] == credentialVersion && (long?)body["exp"] > Now ? body : null;
        }
        catch (FormatException) { return null; }
    }
}
