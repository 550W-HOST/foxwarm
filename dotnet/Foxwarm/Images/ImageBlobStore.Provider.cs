using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Images;

internal sealed partial class ImageBlobStore
{
    // Provider conversions in progress, coalesced per store instance: a store belongs to one
    // runtime, so no conversion is shared across hosted tenants or outlives its runtime. Two
    // instances converting the same image both write the cache file atomically.
    private readonly ConcurrentDictionary<
        string,
        Lazy<Task<RasterCodec.Variant>>
    > conversions = new();

    internal async Task<IReadOnlyList<JsonObject>> HydrateAsync(
        IReadOnlyList<JsonObject> history,
        string protocol,
        string outputFormat = "webp",
        CancellationToken token = default,
        string? concreteModelId = null,
        ModelHistoryCompatibility? compatibility = null,
        bool imageInput = true,
        bool audioInput = false,
        ImageRequestBudget? imageBudget = null,
        bool compactPlan = false
    )
    {
        var result = new List<JsonObject>();
        var dedup = new ProviderImageDedup(protocol, imageBudget);
        var sentAudio = new HashSet<string>(StringComparer.Ordinal);
        foreach (var source in history)
        {
            var message = (JsonObject)source.DeepClone();
            var parts = new List<JsonObject>();
            var toolFiles = new List<(JsonObject Part, string? ToolUseId)>();
            foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
            {
                part.Remove("__providerImageIdentity");
                part.Remove("__providerImageDeduplicated");
                if (part["audioRef"] is JsonObject audio)
                {
                    await HydrateAudioAsync(
                        part,
                        audio,
                        audioInput && protocol == "responses",
                        sentAudio,
                        token
                    );
                    parts.Add(part);
                    continue;
                }
                var reference = part["inlineDataRef"] as JsonObject;
                var inline = part["inlineData"] as JsonObject;
                if (reference is null && inline is null)
                {
                    parts.Add(part);
                    continue;
                }
                var generatedOutput =
                    part["providerMeta"]?["openaiResponses"]?["outputItem"] as JsonObject;
                var generatedSource = SessionWait.Text(
                    part["providerMeta"]?["openaiResponses"]?["sourceModelId"]
                );
                var nativeGenerated =
                    generatedOutput is not null
                    && HostedResponsesTools.IsGeneratedImage(generatedOutput);
                var nativeReplay =
                    SessionWait.Text(message["role"]) == "model"
                    && protocol == "responses"
                    && concreteModelId is not null
                    && (compatibility ?? ModelHistoryCompatibility.Exact).Matches(
                        generatedSource,
                        concreteModelId
                    )
                    && nativeGenerated;
                if (
                    reference is not null
                    && SessionWait.Text(message["role"]) == "model"
                    && SessionWait.Text(part["imageMeta"]?["origin"]) == "generated"
                    && nativeGenerated
                    && generatedSource is not null
                    && concreteModelId is not null
                    && !nativeReplay
                )
                {
                    // Incompatible destinations receive the existing text-only placeholder.
                    part.Remove("inlineData");
                    parts.Add(part);
                    continue;
                }
                var nonvisual =
                    SessionWait.Text(message["role"]) == "model"
                    && !nativeReplay
                    && (
                        protocol == "responses"
                        || SessionWait.Text(part["imageMeta"]?["origin"]) == "generated"
                    );
                if (!imageInput && !nativeReplay && !nonvisual)
                {
                    // Text-only target: the stored part keeps its image for later capable models.
                    ProviderImageParts.MarkUnsupported(part);
                    parts.Add(part);
                    continue;
                }
                byte[] bytes;
                if (reference is not null)
                {
                    try
                    {
                        bytes = await ReadAsync(reference, token);
                    }
                    catch (ImageInputException error) when (compactPlan && error.MissingOriginal)
                    {
                        token.ThrowIfCancellationRequested();
                        ProviderImageParts.MarkMissing(part);
                        parts.Add(part);
                        continue;
                    }
                }
                else
                {
                    try
                    {
                        bytes = InlineBytes(inline!);
                    }
                    catch (ImageInputException)
                    {
                        parts.Add(part);
                        continue;
                    }
                }
                var mime = Mime(reference ?? inline!);
                if (nonvisual && RasterCodec.IsHeif(mime))
                    await Decoder.ValidateHeifAsync(bytes, token);
                var variant = new RasterCodec.Variant(bytes, mime);
                if (!nativeReplay && !nonvisual)
                {
                    void AsFile(string reason, bool explain = false)
                    {
                        var file = AppendFileFallback(parts, part, mime, reason, explain);
                        if (SessionWait.Text(message["role"]) == "tool")
                            toolFiles.Add((file, SessionWait.Text(part["toolUseId"])));
                    }
                    if (!ImageInputPolicy.IsProviderImage(mime))
                    {
                        AsFile(mime + " is not a supported image input format.");
                        continue;
                    }
                    try
                    {
                        if (
                            bytes.LongLength > ImageInputPolicy.MaxBytes
                            || (RasterCodec.IsSafeRaster(mime) || RasterCodec.IsHeif(mime))
                                && await ImageInputPolicy.IsOversizedAsync(Decoder, bytes, mime, token)
                        )
                        {
                            AsFile("it exceeds the image input limit.");
                            continue;
                        }
                        variant = await OptimizeAsync(bytes, mime, outputFormat, token);
                        ProviderImageParts.SetSentDimensions(part, variant.Width, variant.Height);
                    }
                    catch (ImageProcessingException error) when (reference is not null && !error.IsBusy)
                    {
                        // The original was verified above. A failed worker must not block every
                        // later turn that includes this image. Shared conversions outlive callers.
                        token.ThrowIfCancellationRequested();
                        MainLog.Diagnostic(
                            "Image decoder: sending a file reference after provider image processing failed.",
                            failure: true
                        );
                        AsFile("the image could not be processed.");
                        continue;
                    }
                    catch (ImageInputException error) when (reference is not null && error.Damaged)
                    {
                        // Never decodable, so every request with this history says the same.
                        token.ThrowIfCancellationRequested();
                        AsFile(
                            "its data is damaged or incomplete and can't be decoded."
                                + (
                                    SessionWait.Text(message["role"]) == "tool"
                                        ? " If the file was still being written, read it again."
                                        : ""
                                ),
                            explain: true
                        );
                        continue;
                    }
                    catch (ImageInputException error)
                        when (error is not ImageProcessingException
                            && reference is null
                            && !RasterCodec.IsHeif(mime)
                        )
                    { /* Preserve previously unvalidated legacy inline payloads. */
                    }
                }
                token.ThrowIfCancellationRequested();
                if (nativeReplay && imageBudget is not null)
                {
                    imageBudget.Native(part, variant.Bytes.Length);
                    if (imageBudget.LabelsOnly)
                    {
                        parts.Add(part);
                        continue;
                    }
                }
                part["inlineData"] = new JsonObject
                {
                    ["mimeType"] = variant.MimeType,
                    ["data"] = Convert.ToBase64String(variant.Bytes),
                };
                parts.Add(part);
            }
            foreach (var file in toolFiles)
            {
                var fileIndex = parts.IndexOf(file.Part);
                var response = parts
                    .Select((part, index) => (Part: part, Index: index))
                    .Where(item =>
                        item.Part["functionResponse"] is JsonObject
                        && (
                            file.ToolUseId is not null
                                ? (
                                    SessionWait.Text(item.Part["functionResponse"]?["tool_use_id"])
                                    ?? SessionWait.Text(item.Part["toolUseId"])
                                ) == file.ToolUseId
                                : item.Index >= fileIndex
                        )
                    )
                    .OrderBy(item => Math.Abs(item.Index - fileIndex))
                    .FirstOrDefault();
                if (response.Part is null)
                    continue;
                var function = response.Part["functionResponse"]!.AsObject();
                function["response"] = new JsonObject
                {
                    ["output"] = string.Join(
                        "\n",
                        new[]
                        {
                            ToolResponseFormatting.Format(function["response"]),
                            SessionWait.Text(file.Part["text"]),
                        }.Where(text => !string.IsNullOrEmpty(text))
                    ),
                };
                if (response.Part != file.Part)
                    parts.Remove(file.Part);
            }
            // Retain request-local metadata on the already cloned parts.
            (message["parts"] as JsonArray)?.Clear();
            message["parts"] = new JsonArray(parts.Select(part => (JsonNode)part).ToArray());
            dedup.Apply(message);
            result.Add(message);
        }
        imageBudget?.Finish();
        return result;
    }

    // Only an audio-capable Responses leaf receives bytes; every other target gets the label
    // and the reason. Identical clips are sent once per request.
    private async Task HydrateAudioAsync(
        JsonObject part,
        JsonObject audio,
        bool capable,
        HashSet<string> sent,
        CancellationToken token
    )
    {
        if (ProviderAudioParts.IsOmitted(part))
        {
            ProviderAudioParts.Describe(part, ProviderAudioParts.OmittedText);
            return;
        }
        if (!capable)
        {
            ProviderAudioParts.Describe(part, ProviderAudioParts.UnsupportedInputText);
            return;
        }
        var identity = SessionWait.Text(audio["sha256"]) ?? SessionWait.Text(audio["blobId"]) ?? "";
        if (identity.Length > 0 && sent.Contains(identity))
        {
            ProviderAudioParts.Describe(part, ProviderAudioParts.DuplicateText);
            return;
        }
        byte[] bytes;
        try
        {
            bytes = await ReadAudioAsync(audio, token);
        }
        catch (ImageInputException)
        {
            // A lost clip must not block the Session; the model is told it is missing.
            ProviderAudioParts.Describe(part, "This audio is unavailable and was not sent.");
            return;
        }
        token.ThrowIfCancellationRequested();
        ProviderAudioParts.Attach(part, Mime(audio), bytes);
        sent.Add(identity);
    }

    private static string? FileDescriptor(string? text, string mime)
    {
        if (text is null)
            return null;
        var lines = text.Split('\n');
        for (var index = lines.Length - 1; index >= 0; index--)
        {
            if (
                !Regex.IsMatch(
                    lines[index],
                    "^\\s*<foxwarm-image\\b([^>]*)/?\\s*>\\s*$",
                    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
                )
            )
                continue;
            var attributes = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (
                Match attribute in Regex.Matches(
                    lines[index],
                    "([a-zA-Z_:][a-zA-Z0-9_.:-]*)\\s*=\\s*\"([^\"]*)\""
                )
            )
                attributes[attribute.Groups[1].Value] = attribute
                    .Groups[2]
                    .Value.Replace("&quot;", "\"")
                    .Replace("&apos;", "'")
                    .Replace("&lt;", "<")
                    .Replace("&gt;", ">")
                    .Replace("&amp;", "&");
            if (
                !attributes.TryGetValue("name", out var name)
                || name.Length == 0
                || !attributes.TryGetValue("node", out var node)
                || node.Length == 0
                || !attributes.TryGetValue("path", out var path)
                || path.Length == 0
            )
                continue;
            // A message stored without the hint is sent as before.
            lines[index] = ChannelFileNames.Descriptor(name, path, mime, node, false, attributes.ContainsKey("hint"));
            return string.Join('\n', lines);
        }
        return null;
    }

    private static JsonObject AppendFileFallback(
        List<JsonObject> parts,
        JsonObject part,
        string mime,
        string reason,
        bool explain
    )
    {
        // A file descriptor alone doesn't say why the image is missing; `explain` adds it.
        var notSent = "Image content was not sent because " + reason;
        var suffix = explain ? "\n" + notSent : "";
        var own = FileDescriptor(SessionWait.Text(part["text"]), mime);
        var previous = parts.LastOrDefault();
        var preceding =
            own is null && previous?["inlineData"] is null && previous?["inlineDataRef"] is null
                ? FileDescriptor(SessionWait.Text(previous?["text"]), mime)
                : null;
        var imageId =
            SessionWait.Text(part["imageMeta"]?["imageId"])
            ?? SessionWait.Text(part["inlineDataRef"]?["imageId"]);
        part.Remove("inlineData");
        part.Remove("inlineDataRef");
        part.Remove("imageMeta");
        if (preceding is not null)
        {
            previous!["text"] = preceding + suffix;
            if (
                part["text"] is not null
                || part["functionCall"] is not null
                || part["functionResponse"] is not null
            )
                parts.Add(part);
            return previous;
        }
        part["text"] = own is not null
            ? own + suffix
            : string.Join(
                "\n",
                new[]
                {
                    SessionWait.Text(part["text"]),
                    notSent + " "
                        + (
                            imageId is not null
                                ? "The original is retained as image "
                                    + JsonStringQuoting.Quote(imageId)
                                    + "; save it as a file with `ctl image save "
                                    + CtlCommandText.Quote(imageId)
                                    + " <file-path>`."
                                : "The original remains in the source message."
                        ),
                }.Where(text => !string.IsNullOrEmpty(text))
            );
        parts.Add(part);
        return part;
    }

    private async Task<RasterCodec.Variant> OptimizeAsync(byte[] bytes, string mime, string output, CancellationToken token)
    {
        if (RasterCodec.IsHeif(mime))
            await Decoder.RequireHeifAsync(bytes.Length, token);
        // Different native encoder policy => separate disposable cache from Source variants.
        var key = Convert.ToHexStringLower(
            SHA256.HashData(
                Encoding.UTF8.GetBytes(
                    Convert.ToHexStringLower(SHA256.HashData(bytes))
                        + "\0"
                        + mime
                        + "\0"
                        + output
                        + "\0skia4.153.1-heif1.23.5-edge2560-v4"
                )
            )
        );
        var root = Path.Combine(DataRoot, "state", "provider-image-cache", "dotnet-v1");
        var path = Path.Combine(root, key[..2], key + ".cache");
        var operation = conversions.GetOrAdd(
            path,
            _ => new Lazy<Task<RasterCodec.Variant>>(ConvertAsync)
        );
        try
        {
            return await operation.Value;
        }
        finally
        {
            conversions.TryRemove(
                new KeyValuePair<string, Lazy<Task<RasterCodec.Variant>>>(path, operation)
            );
        }
        async Task<RasterCodec.Variant> ConvertAsync()
        {
            try
            {
                if (new FileInfo(path).Length > 32L * 1024 * 1024 + 4096)
                    throw new IOException("Derived image cache entry is oversized.");
                var saved = await File.ReadAllBytesAsync(path);
                var newline = Array.IndexOf(saved, (byte)'\n');
                if (
                    newline > 0
                    && newline < 4096
                    && JsonNode.Parse(saved.AsSpan(0, newline)) is JsonObject header
                )
                {
                    var payload = saved[(newline + 1)..];
                    var passthrough = header["passThrough"]?.GetValue<bool>() == true;
                    if (
                        SessionWait.Text(header["key"]) == key
                        && SessionWait.Text(header["inputMime"]) == mime
                        && SessionWait.Number(header["inputLength"]) == bytes.Length
                        && SessionWait.Text(header["resultMime"]) is { } resultMime
                        && (
                            passthrough && resultMime == mime
                            || !passthrough
                                && RasterCodec.IsSafeRaster(resultMime)
                                && SessionWait.Text(header["resultSha256"])
                                    == Convert.ToHexStringLower(SHA256.HashData(payload))
                        )
                    )
                    {
                        var resultBytes = passthrough ? bytes : payload;
                        var probe = RasterCodec.IsSafeRaster(resultMime)
                            ? await Decoder.InspectAsync(
                                resultBytes, resultMime, limit: true, CancellationToken.None,
                                otherRetainedBytes: saved.LongLength + (passthrough ? payload.Length : bytes.Length)
                            )
                            : null;
                        return new(resultBytes, resultMime, probe?.Width, probe?.Height);
                    }
                }
            }
            catch (Exception error)
                when (error is not ImageProcessingException
                    && error is IOException
                            or System.Text.Json.JsonException
                            or InvalidOperationException
                            or UnauthorizedAccessException
                ) { }
            var converted = await Decoder.OptimizeAsync(bytes, mime, output);
            if (converted.Bytes.Length > 32 * 1024 * 1024)
                return converted;
            var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                var passthrough = ReferenceEquals(converted.Bytes, bytes);
                var header = new JsonObject
                {
                    ["key"] = key,
                    ["inputMime"] = mime,
                    ["inputLength"] = bytes.Length,
                    ["resultMime"] = converted.MimeType,
                    ["passThrough"] = passthrough,
                    ["resultSha256"] = Convert.ToHexStringLower(SHA256.HashData(converted.Bytes)),
                };
                await using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write))
                {
                    await file.WriteAsync(Encoding.UTF8.GetBytes(header.ToJsonText() + "\n"));
                    if (!passthrough)
                        await file.WriteAsync(converted.Bytes);
                }
                File.Move(temp, path, true);
                TrimDerivedCache(root, "*.cache", 512L * 1024 * 1024);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
            finally
            {
                try
                {
                    File.Delete(temp);
                }
                catch (IOException) { }
            }
            return converted;
        }
    }

    // Down to three quarters of the limit, oldest first, at most every ten minutes.
    internal static void TrimDerivedCache(string root, string pattern, long limit)
    {
        // A best-effort, process-exit-safe lease applies only to disposable variants.
        try
        {
            using var lease = new FileStream(
                Path.Combine(root, "cleanup.lock"),
                FileMode.OpenOrCreate,
                FileAccess.ReadWrite,
                FileShare.None
            );
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var previous = new byte[8];
            if (
                lease.Read(previous) == previous.Length
                && now - BitConverter.ToInt64(previous) < TimeSpan.FromMinutes(10).TotalMilliseconds
            )
                return;
            lease.Position = 0;
            lease.Write(BitConverter.GetBytes(now));
            lease.SetLength(8);
            lease.Flush();
            var entries = new DirectoryInfo(root)
                .EnumerateFiles(pattern, SearchOption.AllDirectories)
                .OrderBy(file => file.LastWriteTimeUtc)
                .ToArray();
            var total = entries.Sum(file => file.Length);
            if (total > limit)
                foreach (var entry in entries)
                {
                    total -= entry.Length;
                    entry.Delete();
                    if (total <= limit / 4 * 3)
                        break;
                }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
}
