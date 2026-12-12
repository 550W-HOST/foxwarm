using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using Foxwarm.Audio;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

/// <summary>
/// Request-local projection of canonical `audioRef` parts. Hydration gives each part of an
/// attempt clone its label (and, when the audio isn't sent, the reason) as ordinary part text,
/// so text redaction sees it, and keeps the clip's bytes in a side table that no JSON walk
/// reaches. Serializers then emit the label and, for an audio-capable Responses target, one
/// `input_audio` block after it.
/// </summary>
internal static class ProviderAudioParts
{
    private sealed record Clip(string MimeType, string Data);

    private static readonly ConditionalWeakTable<JsonObject, Clip> Clips = new();

    internal const string UnsupportedInputText =
        "The current model does not support audio input; this audio was not sent.";
    internal const string OmittedText =
        "This audio was omitted to stay within the per-request audio limit; read the file again to listen to it.";
    internal const string DuplicateText =
        "The same audio appears earlier in the context; it is not repeated here.";

    internal static bool IsAudio(JsonObject part) => part["audioRef"] is JsonObject;

    internal static bool IsOmitted(JsonObject part) =>
        SessionWait.Text(part["audioRef"]?["omitted"]) is { Length: > 0 };

    internal static long DurationMs(JsonObject reference) =>
        (long)
            Math.Max(
                0,
                SessionWait.Number(reference["durationMs"])
                    ?? AudioClip.EstimateMs((long)(SessionWait.Number(reference["sizeBytes"]) ?? 0))
            );

    /// <summary>Context tokens per second of audio for a target protocol.</summary>
    internal static int TokensPerSecond(string protocol) => protocol == "responses" ? 10 : 32;

    internal static int TokensPerSecondForProvider(string? providerType) =>
        TokensPerSecond(
            providerType is "openai" or "openai-responses" or "openai-ws" ? "responses" : "other"
        );

    // A configured model's rate. A virtual entry takes its targets' highest rate, as its
    // context limit takes their lowest.
    internal static int TokensPerSecondForModel(HostModels catalog, ConcreteHostModel? model) =>
        model is null ? TokensPerSecond("other")
        : model.IsVirtual
            ? model.Targets.Max(target =>
                TokensPerSecondForProvider(catalog.Resolve(target).ProviderType)
            )
        : TokensPerSecondForProvider(model.ProviderType);

    internal static string Label(JsonObject part)
    {
        var reference = part["audioRef"] as JsonObject ?? new JsonObject();
        var fields = new List<string>();
        if (SessionWait.Text(reference["audioId"]) is { Length: > 0 } id)
            fields.Add("id=" + JsonValue.Create(id)!.ToJsonText());
        fields.Add("duration=" + AudioClip.FormatDuration(DurationMs(reference)));
        if (SessionWait.Text(part["audioMeta"]?["name"]) is { Length: > 0 } name)
            fields.Add("name=" + JsonValue.Create(name)!.ToJsonText());
        return "[AUDIO: " + string.Join(", ", fields) + "]";
    }

    // Where the model can find the clip again when it was not sent.
    private static string Locator(JsonObject part)
    {
        var meta = part["audioMeta"] as JsonObject;
        var path = SessionWait.Text(meta?["path"]);
        if (string.IsNullOrEmpty(path))
            return "";
        var node = SessionWait.Text(meta?["node"]);
        return " File: "
            + JsonValue.Create(path)!.ToJsonText()
            + (string.IsNullOrEmpty(node) ? "" : " on Node " + JsonValue.Create(node)!.ToJsonText())
            + ".";
    }

    /// <summary>Gives a hydrated clone its label and bytes.</summary>
    internal static void Attach(JsonObject part, string mimeType, byte[] bytes)
    {
        part["text"] = Label(part);
        Clips.AddOrUpdate(part, new Clip(mimeType, Convert.ToBase64String(bytes)));
    }

    /// <summary>Gives a hydrated clone its label and the reason its audio is not sent.</summary>
    internal static void Describe(JsonObject part, string reason) =>
        part["text"] = Label(part) + " " + reason + (reason == DuplicateText ? "" : Locator(part));

    internal static JsonObject? Block(JsonObject part, string protocol)
    {
        if (!IsAudio(part))
            return null;
        if (SessionWait.Text(part["text"]) is null)
            throw new ModelPreparationException(
                "Audio reference was not hydrated before provider serialization."
            );
        if (protocol != "responses" || !Clips.TryGetValue(part, out var clip))
            return null;
        return new JsonObject
        {
            ["type"] = "input_audio",
            ["audio_url"] = "data:" + clip.MimeType + ";base64," + clip.Data,
        };
    }
}
