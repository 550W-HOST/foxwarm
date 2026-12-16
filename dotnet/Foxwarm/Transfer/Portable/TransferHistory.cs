using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Artifacts;
using Foxwarm.Audio;
using Foxwarm.Images;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

internal sealed class TransferHistory(TransferReport report)
{
    private sealed record Original(PortableMedia Media, int? Width, int? Height, long? Duration);

    private readonly Dictionary<string, Original> originals = new(StringComparer.Ordinal);
    internal IEnumerable<PortableMedia> Media => originals.Values.Select(item => item.Media);

    // The caller gives up its detached JSON row. Do not rewrite prose, call arguments,
    // usage or sender attribution. In particular a literal in add_secret remains history.
    internal JsonObject Project(JsonObject message, string? sessionId = null)
    {
        SessionAuthorityDocument.ValidateMessage(message, null, "portable history");
        // Archive validation and request projection both read text; the latter also
        // copies it. Share one decoded immutable string across those traversals.
        foreach (var part in message["parts"]!.AsArray().OfType<JsonObject>())
            if (SessionWait.Text(part["text"]) is { } text)
                part["text"] = text;
        ArchiveMessageRecord.ValidateArchiveShape(message, 0);
        ProjectMessage(message);
        Visit(message, sessionId);
        _ = ImageTransport.Project(message);
        return message;
    }

    // Planner debug history contains real provider messages too. Restrict the walk to
    // this typed message path; user arguments and arbitrary tool results stay literal.
    private void ProjectMessage(JsonObject message)
    {
        ProjectProvider(message);
        if (
            message["compaction"] is JsonObject compaction
            && compaction["planner"] is JsonObject planner
            && planner["messages"] is JsonArray messages
        )
            foreach (var nested in messages.OfType<JsonObject>())
                ProjectMessage(nested);
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
        {
            ProjectProvider(part);
            if (part["functionResponse"] is JsonObject response)
                ProjectResponse(response);
            if (
                SessionWait.Text(part["text"]) is { } text
                && text.Contains("<foxwarm-artifact", StringComparison.Ordinal)
            )
                report.Add("artifact", "inline");
        }
    }

    private static void ProjectProvider(JsonObject row)
    {
        // Provider-specific replay items, signatures and encrypted continuations belong
        // to the source account. The ordinary message parts carry text and media.
        if (row["providerMeta"] is JsonObject metadata)
        {
            var safe = new JsonObject();
            var source =
                SessionWait.Text(metadata["sourceModelId"])
                ?? SessionWait.Text((metadata["openaiResponses"] as JsonObject)?["sourceModelId"]);
            if (source is not null)
                safe["sourceModelId"] = source;
            if (metadata["thinkingSummaries"] is JsonArray summaries)
                safe["thinkingSummaries"] = summaries.DeepClone();
            if (safe.Count == 0)
                row.Remove("providerMeta");
            else
                row["providerMeta"] = safe;
        }
        row.Remove("__providerImageIdentity");
        row.Remove("__providerImageDeduplicated");
        if (row["__meta"] is JsonObject meta)
        {
            meta.Remove("approvalProof");
            meta.Remove("secretHandle");
            meta.Remove("queuedPreview");
        }
    }

    private void ProjectResponse(JsonObject response)
    {
        var name = SessionWait.Text(response["name"]);
        var send = name is "send_file" or "functions.send_file";
        if (send && response["response"] is not JsonObject)
            response["response"] = new JsonObject
            {
                ["output"] = response["response"]?.DeepClone(),
            };
        if (
            response["response"] is JsonObject result
            && (send || name is "ctl" or "call_tool" or "functions.ctl" or "functions.call_tool")
        )
        {
            result.Remove("webuiDownload");
            if (result.Remove("fullPath", out var path) || send)
            {
                if (path is JsonValue)
                    result["historicalPath"] = path;
                // Suppress both legacy WebUI fallbacks, including the call's filePath.
                if (!result.ContainsKey("fileDelivery"))
                    result["fileDelivery"] = null;
            }
        }
        InertReceipts(response["response"]);
    }

    private void InertReceipts(JsonNode? node)
    {
        if (node is JsonArray array)
        {
            foreach (var child in array)
                InertReceipts(child);
            return;
        }
        if (node is not JsonObject value)
            return;
        if (value["fileDelivery"] is JsonObject delivery)
        {
            var name = SessionWait.Text(delivery["fileName"]);
            report.Add("fileDelivery", name ?? "file");
            value["fileDelivery"] = new JsonObject { ["fileName"] = name };
            value.Remove("webuiDownload");
            value.Remove("fullPath");
        }
        if (ArtifactStore.ValidReceipt(value))
        {
            report.Add("artifact", (string)value["artifactId"]!);
            value.Remove("artifactId");
        }
        foreach (var (_, child) in value)
            InertReceipts(child);
    }

    private void Visit(JsonNode? node, string? sessionId)
    {
        if (node is JsonArray array)
        {
            foreach (var child in array)
                Visit(child, sessionId);
            return;
        }
        if (node is not JsonObject obj)
            return;
        if (obj["inlineData"] is not null || obj["inlineDataItems"] is not null)
            throw sessionId is null
                ? new InvalidDataException("Inline media must be externalized before transfer.")
                : SessionRefusal.InlineMedia(sessionId);
        foreach (var (key, child) in obj)
        {
            if (key is "inlineDataRef" or "audioRef")
            {
                if (child is not JsonObject reference)
                    throw new InvalidDataException("Invalid media reference.");
                Reference(reference, key == "audioRef");
            }
            else
                Visit(child, sessionId);
        }
    }

    private void Reference(JsonObject reference, bool audio)
    {
        var id = SessionWait.Text(reference["blobId"]);
        var mime = SessionWait.Text(reference["mimeType"]);
        var sha = SessionWait.Text(reference["sha256"]);
        var size = (long?)reference[audio ? "sizeBytes" : "byteLength"];
        if (
            id is null
            || mime is null
            || sha is not { Length: 64 }
            || !sha.All(char.IsAsciiHexDigitLower)
            || id != sha + "." + ImageBlobStore.Extension(mime)
            || (
                audio
                    ? ImageBlobStore.SafeAudioMime(id) != mime
                    : !ImageInputPolicy.IsImageInput(mime) && mime != "image/svg+xml"
            )
            || size is not > 0
            || size > (audio ? PortableBounds.AudioBytes : PortableBounds.ImageBytes)
            || reference["path"] is not null
            || reference["data"] is not null
            || reference["format"] is { } format
                && (string?)format != ImageBlobStore.Extension(mime)
        )
            throw new InvalidDataException("Invalid portable media reference.");
        reference.Remove("apiPath");
        var item = new Original(
            new(id, mime, (int)size),
            (int?)reference["width"],
            (int?)reference["height"],
            (long?)reference["durationMs"]
        );
        if (originals.TryGetValue(id, out var prior) && prior != item)
            throw new InvalidDataException("Conflicting media references.");
        originals[id] = item;
        if (originals.Count > PortableBounds.Media)
            throw new InvalidDataException("Too many referenced originals.");
    }

    internal void RequireOriginal(PortableMedia media)
    {
        if (!originals.TryGetValue(media.BlobId, out var item) || item.Media != media)
            throw new InvalidDataException("Unexpected or mismatched media declaration.");
    }

    internal void Verify(PortableMedia media, byte[] bytes)
    {
        if (
            !originals.Remove(media.BlobId, out var item)
            || Convert.ToHexStringLower(SHA256.HashData(bytes)) != media.BlobId[..64]
        )
            throw new InvalidDataException("Unexpected or mismatched media original.");
        if (ImageBlobStore.IsAudioMime(media.MimeType))
        {
            var clip = AudioClip.Inspect(bytes);
            if (
                clip is null
                || clip.MimeType != media.MimeType
                || AudioClip.LimitProblem(bytes.Length, clip.DurationMs) is not null
                || item.Duration != (clip.DurationMs ?? AudioClip.EstimateMs(bytes.Length))
            )
                throw new InvalidDataException("Invalid audio original.");
            return;
        }
        // Legacy SVGs are download-only in the image store. Do not parse or render them.
        if (media.MimeType == "image/svg+xml")
        {
            if (item.Width is not null || item.Height is not null)
                throw new InvalidDataException("Unexpected dimensions on a legacy SVG original.");
            return;
        }
        int width,
            height;
        if (media.MimeType == "image/tiff")
        {
            var dimensions = TiffMetadata.Inspect(bytes);
            (width, height) = (dimensions.Width, dimensions.Height);
        }
        else if (RasterCodec.IsHeif(media.MimeType))
            (width, height) = HeifDecoder.Inspect(bytes);
        else
        {
            // Match ImageBlobStore.PutAsync: the provider's pixel budget limits model
            // input, while the store can retain larger originals for file access.
            var probe = RasterCodec.Inspect(bytes, media.MimeType, enforcePixelLimit: false);
            (width, height) = (probe.Width, probe.Height);
        }
        if (
            item.Width is not null && item.Width != width
            || item.Height is not null && item.Height != height
        )
            throw new InvalidDataException("Image dimensions disagree with the original.");
    }

    internal static async Task CheckActiveAsync(JsonObject root)
    {
        var rows = root["history"]!.AsArray().OfType<JsonObject>().ToArray();
        var pending = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var row in rows)
        {
            foreach (var part in row["parts"]!.AsArray().OfType<JsonObject>())
            {
                if (
                    part["functionCall"] is JsonObject call
                    && !pending.TryAdd((string)call["id"]!, (string)call["name"]!)
                )
                    throw new InvalidDataException("Ambiguous pending tool call.");
                if (
                    part["functionResponse"] is JsonObject result
                    && pending.Remove((string)result["tool_use_id"]!, out var name)
                    && name != (string)result["name"]!
                )
                    throw new InvalidDataException("Mismatched tool response.");
            }
        }
        if (pending.Count > 0)
            throw SessionRefusal.UnfinishedCall((string)root["id"]!);
        var prepared = ConcreteRequestHistory.PrepareRequest(
            rows,
            SessionWait.Text(root["model"]) ?? ""
        );
        // Exercise the real text-slot traversal without resolving or replacing any literals.
        await TextRedactionProjection.RedactHistoryAsync(
            prepared,
            Task.FromResult,
            Task.FromResult
        );
    }
}
