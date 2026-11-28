using System.Security.Cryptography;
using System.Text;

namespace Foxwarm.Secrets;

// The original HMAC keys cannot be reconstructed from the keyed identities in an
// existing redaction cache. Preserve just these identity keys, never its payload key.
internal static class RedactionContinuity
{
    internal const string MetaKey = "redaction-continuity-v1";

    internal static byte[] Wrap(InstanceKeys source, InstanceKeys destination)
    {
        byte[] identities =
        [
            .. source.Derive(InstanceKeys.TextRedactionPlaceholderPurpose),
            .. source.Derive(InstanceKeys.TextRedactionStorePurpose, 64)[32..],
        ];
        var record = new byte[12 + 64 + 16];
        RandomNumberGenerator.Fill(record.AsSpan(0, 12));
        using var aes = new AesGcm(destination.Derive("redaction-continuity"), 16);
        aes.Encrypt(
            record.AsSpan(0, 12),
            identities,
            record.AsSpan(12, 64),
            record.AsSpan(76),
            Encoding.UTF8.GetBytes(destination.KeyId)
        );
        CryptographicOperations.ZeroMemory(identities);
        return record;
    }

    internal static InstanceKeys Apply(InstanceKeys destination, byte[] wrapped)
    {
        if (wrapped.Length != 92)
            throw new InvalidDataException("Invalid redaction continuity record.");
        var identities = new byte[64];
        using var aes = new AesGcm(destination.Derive("redaction-continuity"), 16);
        aes.Decrypt(
            wrapped.AsSpan(0, 12),
            wrapped.AsSpan(12, 64),
            wrapped.AsSpan(76),
            identities,
            Encoding.UTF8.GetBytes(destination.KeyId)
        );
        return destination.WithRedactionIdentity(identities);
    }
}
