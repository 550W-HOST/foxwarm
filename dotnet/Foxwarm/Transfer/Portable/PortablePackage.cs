using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text.Json;
using Foxwarm.Images;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

internal sealed record PortableInventory(long Bytes, PortableCount[] Counts, string PrefixSha256);

internal static class PortablePackage
{
    internal const int MagicLength = 12;
    internal const int FrameLength = 9;
    private static ReadOnlySpan<byte> Magic => "FWAGENT\n\u0001\0\0\0"u8;

    // A stream may be forward-only. The writer owns framing and counts, the producer owns
    // source consistency. Reopen the sealed bytes through VerifyExportAsync before release.
    internal static async Task<PortableInventory> WriteAsync(
        Stream output,
        PortableHeader header,
        IAsyncEnumerable<PortableEntry> entries,
        CancellationToken token = default,
        Action<PortableTag, ReadOnlyMemory<byte>>? observe = null
    )
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var bounds = new PortableBounds();
        var prefix = new byte[FrameLength];
        var buffer = new byte[64 * 1024];
        var encoded = new System.Buffers.ArrayBufferWriter<byte>();

        async ValueTask Write(ReadOnlyMemory<byte> bytes, bool hashed = true)
        {
            if (hashed)
                hash.AppendData(bytes.Span);
            await output.WriteAsync(bytes, token);
        }

        async ValueTask Frame(
            IPortableRecord record,
            Stream? stream = null,
            byte[]? expectedDigest = null
        )
        {
            var tag = PortableJson.Tag(record);
            var json = Encode(encoded, tag, record);
            if (tag != PortableTag.Trailer)
                observe?.Invoke(tag, json);
            var length = PayloadLength(record);
            var sessionId = record switch
            {
                PortableAuthority authority => authority.Id,
                PortableHistory history => history.SessionId,
                PortableMessage message => message.SessionId,
                _ => null,
            };
            bounds.Admit(tag, json.Length, length, sessionId: sessionId);
            bounds.ChargeAuthority(
                tag,
                json.Length,
                PortableBounds.CheckJson(json.Span, sessionId: sessionId),
                sessionId
            );
            prefix[0] = (byte)tag;
            BinaryPrimitives.WriteInt32LittleEndian(prefix.AsSpan(1), json.Length);
            BinaryPrimitives.WriteInt32LittleEndian(prefix.AsSpan(5), length);
            await Write(prefix, tag != PortableTag.Trailer);
            await Write(json, tag != PortableTag.Trailer);
            if ((stream is not null) != (record is PortableFile or PortableMedia))
                throw new InvalidDataException("Invalid Agent package payload source.");
            if (stream is null)
                return;
            using var content = expectedDigest is not null
                ? IncrementalHash.CreateHash(HashAlgorithmName.SHA256)
                : null;
            while (length > 0)
            {
                var chunk = buffer.AsMemory(0, Math.Min(length, buffer.Length));
                await stream.ReadExactlyAsync(chunk, token);
                content?.AppendData(chunk.Span);
                await Write(chunk);
                length -= chunk.Length;
            }
            if (await stream.ReadAsync(buffer.AsMemory(0, 1), token) != 0)
                throw new InvalidDataException("Agent package payload exceeds its declared size.");
            if (
                content != null
                && !content.GetHashAndReset().AsSpan().SequenceEqual(expectedDigest)
            )
                throw new InvalidDataException("Source file changed during transfer.");
        }

        await Write(Magic.ToArray());
        await Frame(header);
        await foreach (var entry in entries.WithCancellation(token))
        {
            if (entry.Record is PortableHeader or PortableTrailer)
                throw new InvalidDataException("Unexpected Agent package control frame.");
            await Frame(entry.Record, entry.Payload, entry.ExpectedDigest);
        }
        var trailer = new PortableTrailer(bounds.Length, bounds.Inventory, Finish(hash));
        await Frame(trailer);
        return new(bounds.Length, trailer.Inventory, trailer.Sha256);
    }

    internal static ReadOnlyMemory<byte> Encode(
        System.Buffers.ArrayBufferWriter<byte> buffer,
        PortableTag tag,
        IPortableRecord record
    )
    {
        buffer.ResetWrittenCount();
        using var writer = new Utf8JsonWriter(buffer);
        JsonSerializer.Serialize(writer, record, PortableJson.TypeFor(tag));
        writer.Flush();
        return buffer.WrittenMemory;
    }

    internal static Task<TransferPlan> VerifyExportAsync(
        Stream input,
        TenantImageDecoder decoder,
        CancellationToken token = default,
        Action<PortableNotice>? observe = null
    ) => ReadAsync(input, null, decoder, token, observe: observe);

    // A fresh installation has no reserved identities or configured models.
    internal static Task<TransferPlan> InspectAsync(
        Stream input,
        string? importAs,
        CancellationToken token = default,
        ITransferStage? stage = null,
        Action<PortableNotice>? observe = null
    ) =>
        ReadAsync(
            input,
            new(importAs, (_, _) => false, _ => false),
            TenantImageDecoder.Local,
            token,
            stage,
            observe
        );

    internal static Task<TransferPlan> InspectAsync(
        Stream input,
        TransferTarget target,
        TenantImageDecoder decoder,
        CancellationToken token = default,
        ITransferStage? stage = null,
        Action<PortableNotice>? observe = null
    ) => ReadAsync(input, target, decoder, token, stage, observe);

    private static async Task<TransferPlan> ReadAsync(
        Stream input,
        TransferTarget? target,
        TenantImageDecoder decoder,
        CancellationToken token,
        ITransferStage? stage = null,
        Action<PortableNotice>? observe = null
    )
    {
        try
        {
            return await ReadFramesAsync(input, target, decoder, token, stage, observe);
        }
        catch (Exception error)
            when (error
                    is EndOfStreamException
                        or JsonException
                        or InvalidOperationException
                        or ArgumentException
                        or OverflowException
                        or FormatException
                        or TaskError
                        or SessionAuthorityUnavailableException
                        or UnsupportedSessionAuthorityException
                        or ImageInputException
            )
        {
            throw new InvalidDataException("Malformed or truncated Agent package.", error);
        }
    }

    private static async Task<TransferPlan> ReadFramesAsync(
        Stream input,
        TransferTarget? target,
        TenantImageDecoder decoder,
        CancellationToken token,
        ITransferStage? stage,
        Action<PortableNotice>? observe
    )
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var bounds = new PortableBounds();
        var magic = new byte[MagicLength];
        await input.ReadExactlyAsync(magic, token);
        if (!magic.AsSpan(0, 8).SequenceEqual(Magic[..8]))
            throw new InvalidDataException("Expected a .fwagent package.");
        if (!magic.AsSpan(8).SequenceEqual(Magic[8..]))
        {
            var major = BinaryPrimitives.ReadUInt16LittleEndian(magic.AsSpan(8));
            var minor = BinaryPrimitives.ReadUInt16LittleEndian(magic.AsSpan(10));
            throw new InvalidDataException(
                $"Unsupported .fwagent {major}.{minor}. Upgrade or re-export as 1.0."
            );
        }
        hash.AppendData(magic);
        var inspection = new TransferInspection(target, stage, observe);
        var prefix = new byte[FrameLength];
        var buffer = new byte[64 * 1024];
        var frame = new System.Buffers.ArrayBufferWriter<byte>();
        while (true)
        {
            token.ThrowIfCancellationRequested();
            var offset = bounds.Length;
            await input.ReadExactlyAsync(prefix, token);
            var tag = (PortableTag)prefix[0];
            var type = PortableJson.TypeFor(tag);
            var jsonLength = BinaryPrimitives.ReadInt32LittleEndian(prefix.AsSpan(1));
            var length = BinaryPrimitives.ReadInt32LittleEndian(prefix.AsSpan(5));
            bounds.Admit(tag, jsonLength, length, target?.FileLimit ?? PortableBounds.FileBytes);
            var json = frame.GetMemory(jsonLength)[..jsonLength];
            await input.ReadExactlyAsync(json, token);
            bounds.ChargeAuthority(tag, jsonLength, PortableBounds.CheckJson(json.Span));
            var record =
                JsonSerializer.Deserialize(json.Span, type) as IPortableRecord
                ?? throw new InvalidDataException("Empty Agent package record.");
            if (length != PayloadLength(record))
                throw new InvalidDataException("Agent package payload length mismatch.");
            if (record is PortableTrailer trailer)
            {
                var counts = bounds.Inventory;
                var digest = Finish(hash);
                if (
                    trailer.PrefixBytes != offset
                    || trailer.Sha256 != digest
                    || !counts.SequenceEqual(trailer.Inventory)
                    || await input.ReadAsync(buffer.AsMemory(0, 1), token) != 0
                )
                    throw new InvalidDataException(
                        "Agent package trailer or end of stream is invalid."
                    );
                return await inspection.CompleteAsync(new(bounds.Length, counts, digest));
            }
            hash.AppendData(prefix);
            hash.AppendData(json.Span);
            await inspection.AcceptAsync(tag, record);
            if (record is PortableMedia media)
            {
                // Ordinary media admission requires one bounded original at a time.
                var original = new byte[length];
                await input.ReadExactlyAsync(original, token);
                hash.AppendData(original);
                await inspection.History.VerifyAsync(media, original, decoder, token);
                stage?.Original(media.BlobId, original);
            }
            else
            {
                await using var destination = record is PortableFile file
                    ? stage?.FileBody(file.Path)
                    : null;
                while (length > 0)
                {
                    var chunk = buffer.AsMemory(0, Math.Min(length, buffer.Length));
                    await input.ReadExactlyAsync(chunk, token);
                    hash.AppendData(chunk.Span);
                    if (destination != null)
                        await destination.WriteAsync(chunk, token);
                    length -= chunk.Length;
                }
            }
        }
    }

    private static int PayloadLength(IPortableRecord record) =>
        record switch
        {
            PortableFile file => file.Length,
            PortableMedia media
                when media.Length > 0
                    && media.Length
                        <= (
                            ImageBlobStore.IsAudioMime(media.MimeType)
                                ? PortableBounds.AudioBytes
                                : PortableBounds.ImageBytes
                        ) => media.Length,
            PortableMedia => throw new InvalidDataException("Invalid Agent package media size."),
            _ => 0,
        };

    private static string Finish(IncrementalHash hash) =>
        Convert.ToHexStringLower(hash.GetHashAndReset());
}
