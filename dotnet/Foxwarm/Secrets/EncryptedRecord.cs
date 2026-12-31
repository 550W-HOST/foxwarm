using System.Security.Cryptography;

namespace Foxwarm.Secrets;

internal static class EncryptedRecord
{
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
}
