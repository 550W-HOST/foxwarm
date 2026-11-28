using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Secrets;

namespace Foxwarm.Hosted.Postgres;

// The wrapping/record formats here are independent purposes. Only the two HMAC subkeys
// survive a rotation: neither of them decrypts data, and both identify existing cache rows.
internal static class DekRotationCipher
{
    private const string OAuthPrefix = "foxwarm/oauth/v1:";

    internal static byte[] Seal(byte[] key, ReadOnlySpan<byte> plain, byte[] aad)
    {
        var record = new byte[12 + plain.Length + 16];
        RandomNumberGenerator.Fill(record.AsSpan(0, 12));
        using var aes = new AesGcm(key, 16);
        aes.Encrypt(
            record.AsSpan(0, 12),
            plain,
            record.AsSpan(12, plain.Length),
            record.AsSpan(12 + plain.Length),
            aad
        );
        return record;
    }

    internal static byte[] Open(byte[] key, byte[] record, byte[] aad)
    {
        if (record.Length < 28)
            throw new InvalidDataException("Invalid encrypted record.");
        var plain = new byte[record.Length - 28];
        using var aes = new AesGcm(key, 16);
        aes.Decrypt(
            record.AsSpan(0, 12),
            record.AsSpan(12, plain.Length),
            record.AsSpan(12 + plain.Length),
            plain,
            aad
        );
        return plain;
    }

    internal static byte[] Wrap(InstanceKeys keys, string purpose, byte[] plain) =>
        Seal(keys.Derive(purpose), plain, Encoding.UTF8.GetBytes(keys.KeyId));

    internal static byte[] Unwrap(InstanceKeys keys, string purpose, byte[] record) =>
        Open(keys.Derive(purpose), record, Encoding.UTF8.GetBytes(keys.KeyId));

    internal static string SealOAuth(InstanceKeys keys, string text) =>
        OAuthPrefix
        + Convert.ToBase64String(Wrap(keys, "mcp-oauth-grants", Encoding.UTF8.GetBytes(text)));

    internal static string OpenOAuth(InstanceKeys keys, string text) =>
        new UTF8Encoding(false, true).GetString(
            Unwrap(keys, "mcp-oauth-grants", Convert.FromBase64String(text[OAuthPrefix.Length..]))
        );

    internal static bool IsSealedOAuth(string text) =>
        text.StartsWith(OAuthPrefix, StringComparison.Ordinal);

    internal static string Secrets(string text, InstanceKeys from, InstanceKeys to)
    {
        var root = JsonNode.Parse(text)!.AsObject();
        if (
            (int?)root["version"] != 1
            || root["entries"] is not JsonObject entries
            || root["keyId"] is not null && (string?)root["keyId"] != from.KeyId
        )
            throw new InvalidDataException(
                "The secret document cannot be rotated with this data key."
            );
        var oldKey = from.Derive(InstanceKeys.SecretStorePurpose);
        var newKey = to.Derive(InstanceKeys.SecretStorePurpose);
        foreach (var (name, entry) in entries)
        foreach (var version in entry!["versions"]!.AsArray())
        {
            var number = (int)version!["version"]!;
            byte[] nonce = Convert.FromBase64String((string)version["nonce"]!);
            if (nonce.Length != 12)
                throw new InvalidDataException("Malformed secret nonce.");
            byte[] record = [.. nonce, .. Convert.FromBase64String((string)version["ciphertext"]!)];
            var plain = Open(oldKey, record, SecretStore.AssociatedData(name, number, from.KeyId));
            try
            {
                var encrypted = Seal(
                    newKey,
                    plain,
                    SecretStore.AssociatedData(name, number, to.KeyId)
                );
                version["nonce"] = Convert.ToBase64String(encrypted.AsSpan(0, 12));
                version["ciphertext"] = Convert.ToBase64String(encrypted.AsSpan(12));
            }
            finally
            {
                CryptographicOperations.ZeroMemory(plain);
            }
        }
        root["keyId"] = to.KeyId;
        return root.ToJsonString();
    }
}
