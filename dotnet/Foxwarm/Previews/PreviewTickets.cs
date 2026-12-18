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
    // Keep the login digest out of the grant URL. The nonce is signed and
    // only this generation can exchange it for a login-bound preview cookie.
    private readonly Dictionary<string, (long Expiry, byte[]? Login)> issued = new(StringComparer.Ordinal);
    private long Now => time.GetUtcNow().ToUnixTimeSeconds();

    internal static bool LocalPath(string path) => path.Length is > 0 and <= 8192 && path[0] == '/'
        && !path.StartsWith("//", StringComparison.Ordinal) && !path.Contains('\\') && !path.Any(char.IsControl);

    internal string Grant(string id, string authority, string path, byte[]? login = null)
    {
        if (!LocalPath(path)) throw new ArgumentException("A preview path must start with one slash and stay on the preview host.");
        var nonce = WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(16));
        var expiry = Now + 60;
        lock (issued)
        {
            foreach (var old in issued.Where(pair => pair.Value.Expiry <= Now).Select(pair => pair.Key).ToArray()) issued.Remove(old);
            if (issued.Count >= 4096) throw new Limits.TenantLimitException("previewGrants", "Too many preview grants are outstanding.");
            issued.Add(nonce, (expiry, login));
        }
        return Sign("grant", id, authority, expiry, path, nonce);
    }

    internal (string Path, byte[]? Login)? Consume(string? grant, string id, string authority)
    {
        if (Verify(grant, id, authority) is not { } body || (string?)body["type"] != "grant"
            || (string?)body["path"] is not { } path || !LocalPath(path) || (string?)body["nonce"] is not { } nonce) return null;
        lock (issued) return issued.Remove(nonce, out var ticket) && ticket.Expiry > Now ? (path, ticket.Login) : null;
    }

    internal string Cookie(string id, string authority, byte[]? login = null) =>
        Sign(login is null ? "cookie" : "account-cookie", id, authority, Now + (long)Lifetime.TotalSeconds, null, null, login);

    // A valid signature on an account cookie still requires a live tenant login.
    // The distinct ticket type makes older owners reject these cookies as well.
    internal bool VerifyCookie(string? cookie, string id, string authority, out byte[]? login)
    {
        login = null;
        if (Verify(cookie, id, authority) is not { } body) return false;
        if ((string?)body["type"] == "cookie") return true;
        if ((string?)body["type"] != "account-cookie" || (string?)body["login"] is not { Length: 64 } digest) return false;
        if (!digest.All(Uri.IsHexDigit)) return false;
        login = Convert.FromHexString(digest);
        return true;
    }

    private string Sign(string kind, string id, string authority, long expiry, string? path, string? nonce, byte[]? login = null)
    {
        var payload = new JsonObject { ["type"] = kind, ["id"] = id, ["host"] = authority, ["tenant"] = tenant,
            ["version"] = credentialVersion, ["exp"] = expiry, ["path"] = path, ["nonce"] = nonce };
        if (login is not null) payload["login"] = Convert.ToHexString(login);
        var bytes = Encoding.UTF8.GetBytes(payload.ToJsonString());
        return WebEncoders.Base64UrlEncode(bytes) + "." + WebEncoders.Base64UrlEncode(HMACSHA256.HashData(key, bytes));
    }

    private JsonObject? Verify(string? ticket, string id, string authority)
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
            return body != null && (string?)body["id"] == id && (string?)body["host"] == authority
                && (string?)body["tenant"] == tenant && (long?)body["version"] == credentialVersion && (long?)body["exp"] > Now ? body : null;
        }
        catch (FormatException) { return null; }
    }
}
