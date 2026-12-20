using System.Text.Json.Nodes;
using Foxwarm.Audio;
using Foxwarm.Channels;
using Foxwarm.Sessions;

namespace Foxwarm.Images;

// Audio shares the content-addressed blob store with images but has its own part key
// (`audioRef`), so image consumers never see it and an older Main ignores it.
internal sealed partial class ImageBlobStore
{
    internal static bool IsAudioMime(string mime) =>
        mime.StartsWith("audio/", StringComparison.Ordinal);

    /// <summary>Stores a supported clip unchanged and returns its canonical reference.</summary>
    internal async Task<JsonObject> PutAudioAsync(
        byte[] bytes,
        string audioId,
        CancellationToken token = default
    )
    {
        var probe =
            AudioClip.Inspect(bytes)
            ?? throw new ImageInputException(
                "Audio isn't in a supported format; use wav, mp3, m4a, webm or ogg."
            );
        if (AudioClip.LimitProblem(bytes.LongLength, probe.DurationMs) is { } problem)
            throw new ImageInputException("Audio can't be sent because " + problem + ".");
        var (blobId, sha) = await WriteBlobAsync(bytes, Extension(probe.MimeType), token);
        return new JsonObject
        {
            ["audioId"] = audioId,
            ["blobId"] = blobId,
            ["mimeType"] = probe.MimeType,
            ["sha256"] = sha,
            ["sizeBytes"] = bytes.LongLength,
            ["durationMs"] = probe.DurationMs ?? AudioClip.EstimateMs(bytes.LongLength),
            ["durationSource"] = probe.DurationMs is null ? "estimate" : "container",
        };
    }

    /// <summary>
    /// A complete stored-audio reference of a part, or null. Like
    /// <see cref="NormalizeToolReference"/>, only fully formed references count, so ordinary
    /// JSON can't pose as audio.
    /// </summary>
    internal static JsonObject? NormalizeAudioReference(JsonObject part)
    {
        if (
            part["audioRef"] is not JsonObject value
            || SessionWait.Text(value["blobId"]) is not { } id
            || SafeAudioMime(id) is null
            || SessionWait.Text(value["mimeType"]) is not { } mime
            || !IsAudioMime(mime)
            || SessionWait.Number(value["sizeBytes"]) is not double size
            || size < 0
            || size != Math.Truncate(size)
            || SessionWait.Number(value["durationMs"]) is not double duration
            || duration < 0
            || SessionWait.Text(value["sha256"]) is not { } hash
            || !System.Text.RegularExpressions.Regex.IsMatch(hash, "^[a-f0-9]{64}$")
        )
            return null;
        var reference = new JsonObject
        {
            ["audioId"] = SessionWait.Text(value["audioId"]) is { Length: > 0 } audioId
                ? audioId
                : id,
            ["blobId"] = id,
            ["mimeType"] = mime,
            ["sha256"] = hash,
            ["sizeBytes"] = size,
            ["durationMs"] = duration,
        };
        if (SessionWait.Text(value["durationSource"]) is { } source)
            reference["durationSource"] = source;
        return reference;
    }

    // Stored clips a tool result hands back by reference (`audioParts`, as a ToolScript result
    // promotes them) become audio parts of the call after their bytes are verified.
    private async Task<List<JsonObject>> ToolAudioReferencesAsync(
        JsonArray? items,
        string callId,
        int first,
        CancellationToken token
    )
    {
        var parts = new List<JsonObject>();
        foreach (var item in (items ?? []).OfType<JsonObject>())
        {
            if (NormalizeAudioReference(item) is not { } reference)
                continue;
            _ = await ReadAudioAsync(reference, token);
            reference["audioId"] = callId.Trim() + "#a" + (first + parts.Count + 1);
            var part = new JsonObject { ["toolUseId"] = callId, ["audioRef"] = reference };
            if (item["audioMeta"] is JsonObject meta)
                part["audioMeta"] = meta.DeepClone();
            parts.Add(part);
        }
        return parts;
    }

    internal Task<byte[]> ReadAudioAsync(JsonObject reference, CancellationToken token = default)
    {
        var blobId = SessionWait.Text(reference["blobId"]);
        if (blobId is null || SafeAudioMime(blobId) is null)
            throw new ImageInputException("Audio reference has an invalid location.");
        return ReadAsync(
            new JsonObject
            {
                ["blobId"] = blobId,
                ["sha256"] = reference["sha256"]?.DeepClone(),
                ["byteLength"] = reference["sizeBytes"]?.DeepClone(),
            },
            token
        );
    }

    /// <summary>
    /// A saved attachment that is a supported clip within the per-clip limits becomes a
    /// `foxwarm-audio` descriptor and an audio part; anything else stays an ordinary file.
    /// </summary>
    internal async Task<(string Descriptor, JsonObject Part)?> AudioAttachmentAsync(
        byte[] bytes,
        string name,
        string node,
        string path,
        CancellationToken token
    )
    {
        var probe = AudioClip.Inspect(bytes);
        if (probe is null || AudioClip.LimitProblem(bytes.LongLength, probe.DurationMs) is not null)
            return null;
        var audioId = "audio_" + Guid.NewGuid();
        JsonObject reference;
        try
        {
            reference = await PutAudioAsync(bytes, audioId, token);
        }
        catch (Foxwarm.Limits.TenantLimitException error) when (error.Limit == "blobBytes")
        {
            // The saved file remains readable even if there is no room for its inline copy.
            return null;
        }
        var part = new JsonObject
        {
            ["audioRef"] = reference,
            ["audioMeta"] = new JsonObject
            {
                ["name"] = name,
                ["node"] = node,
                ["path"] = path,
            },
        };
        var duration = (long)(SessionWait.Number(reference["durationMs"]) ?? 0);
        return (ChannelFileNames.AudioDescriptor(name, path, probe.MimeType, node, duration), part);
    }

    /// <summary>Reads a file's bytes when its header could start a clip within the byte limit.</summary>
    internal static async Task<byte[]?> ReadAudioCandidateAsync(
        Stream source,
        CancellationToken token
    )
    {
        if (source.Length > AudioClip.MaxClipBytes || source.Length < AudioClip.HeaderBytes)
            return null;
        var header = new byte[AudioClip.HeaderBytes];
        source.Position = 0;
        await source.ReadExactlyAsync(header, token);
        source.Position = 0;
        if (!AudioClip.MaybeAudio(header))
            return null;
        using var buffer = new MemoryStream();
        await source.CopyToAsync(buffer, token);
        source.Position = 0;
        return buffer.ToArray();
    }

    // Tool-result audio (MCP blocks, `read`) becomes sibling parts beside the function response.
    private async Task<(List<JsonObject> Parts, List<string> Notes)> ExternalizeToolAudioAsync(
        IReadOnlyList<JsonObject> items,
        string callId,
        CancellationToken token
    )
    {
        var parts = new List<JsonObject>();
        var notes = new List<string>();
        foreach (var item in items)
        {
            var audioId = callId.Trim() + "#a" + (parts.Count + 1);
            try
            {
                var reference = await PutAudioAsync(InlineBytes(item), audioId, token);
                var meta = new JsonObject();
                foreach (var key in new[] { "name", "path" })
                    if (SessionWait.Text(item[key]) is { Length: > 0 } value)
                        meta[key] = value;
                var part = new JsonObject { ["toolUseId"] = callId, ["audioRef"] = reference };
                if (meta.Count > 0)
                    part["audioMeta"] = meta;
                parts.Add(part);
            }
            catch (ImageInputException error)
            {
                notes.Add(
                    "Audio content was not kept: "
                        + error.Message.Replace("Invalid inline image", "Invalid inline audio")
                );
            }
        }
        return (parts, notes);
    }
}
