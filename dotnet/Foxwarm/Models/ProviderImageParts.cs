using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Models;

internal static class ProviderImageParts
{
    private sealed record Dimensions(int Width, int Height);

    private sealed record OmittedMarker(string? Reason);

    private static readonly ConditionalWeakTable<JsonObject, Dimensions> SentDimensions = new();
    private static readonly ConditionalWeakTable<JsonObject, OmittedMarker> Omitted = new();

    internal const string UnsupportedInputText =
        "The current model does not support image input; this image was not sent.";

    // Request-local only: hydration marks a cloned part for a text-only concrete target.
    internal static void MarkUnsupported(JsonObject part)
    {
        part.Remove("inlineData");
        Omitted.Add(part, new(null));
    }

    internal static void MarkBudgetOmission(JsonObject part, bool oversized)
    {
        part.Remove("inlineData");
        Omitted.Add(part, new(oversized ? "oversize" : "budget"));
    }

    internal static void MarkMissing(JsonObject part)
    {
        part.Remove("inlineData");
        Omitted.Add(part, new("missing"));
    }

    internal static bool IsLabelOnly(JsonObject part) =>
        Omitted.TryGetValue(part, out var mark) && mark.Reason is not null;

    internal static bool IsUnsupported(JsonObject part) =>
        Omitted.TryGetValue(part, out var mark) && mark.Reason is null;

    internal static void SetSentDimensions(JsonObject part, int? width, int? height)
    {
        if (width is > 0 && height is > 0)
            SentDimensions.Add(part, new Dimensions(width.Value, height.Value));
    }

    internal static bool IsImage(JsonObject part) =>
        part["inlineData"] is JsonObject
        || part["inlineDataRef"] is JsonObject
        || Foxwarm.Images.ProviderImageDedup.IsDeduplicated(part)
        || Omitted.TryGetValue(part, out _);

    // Image or audio: the parts that travel with a tool result rather than as message text.
    internal static bool IsMedia(JsonObject part) =>
        IsImage(part) || ProviderAudioParts.IsAudio(part);

    internal static JsonObject? Block(JsonObject part, string protocol)
    {
        if (part["inlineData"] is not JsonObject inline)
        {
            if (
                part["inlineDataRef"] is not null
                && !Foxwarm.Images.ProviderImageDedup.IsDeduplicated(part)
                && !Omitted.TryGetValue(part, out _)
            )
                throw new ModelPreparationException(
                    "Image reference was not hydrated before provider serialization."
                );
            return null;
        }
        var mime =
            SessionWait.Text(inline["mimeType"])
            ?? SessionWait.Text(inline["mime_type"])
            ?? "image/jpeg";
        var data = SessionWait.Text(inline["data"]) ?? "";
        return protocol switch
        {
            "responses" => new JsonObject
            {
                ["type"] = "input_image",
                ["image_url"] = "data:" + mime + ";base64," + data,
            },
            "completions" => new JsonObject
            {
                ["type"] = "image_url",
                ["image_url"] = new JsonObject { ["url"] = "data:" + mime + ";base64," + data },
            },
            _ => new JsonObject
            {
                ["type"] = "image",
                ["source"] = new JsonObject
                {
                    ["type"] = "base64",
                    ["media_type"] = mime,
                    ["data"] = data,
                },
            },
        };
    }

    internal static void AddOccurrence(JsonArray blocks, JsonObject part, string protocol)
    {
        // Audio's label is already the part's text; only a sent clip adds a block.
        if (ProviderAudioParts.Block(part, protocol) is { } audio)
        {
            blocks.Add(audio);
            return;
        }
        if (!IsImage(part))
            return;
        var image = Block(part, protocol);
        var duplicate = Foxwarm.Images.ProviderImageDedup.IsDeduplicated(part);
        Omitted.TryGetValue(part, out var omission);
        if (image is null && !duplicate && omission is null)
            return;
        var metadata = part["imageMeta"] as JsonObject;
        var reference = part["inlineDataRef"] as JsonObject;
        var id = SessionWait.Text(metadata?["imageId"]) ?? SessionWait.Text(reference?["imageId"]);
        var textType = protocol == "responses" ? "input_text" : "text";
        var reason = omission?.Reason;
        if (!string.IsNullOrEmpty(id) || reason is not null)
        {
            var width = SessionWait.Number(reference?["width"] ?? metadata?["width"]);
            var height = SessionWait.Number(reference?["height"] ?? metadata?["height"]);
            var size =
                width is > 0
                && height is > 0
                && double.IsFinite(width.Value)
                && double.IsFinite(height.Value)
                && Math.Truncate(width.Value) == width
                && Math.Truncate(height.Value) == height
                    ? ", size="
                        + width.Value.ToString(
                            "0",
                            System.Globalization.CultureInfo.InvariantCulture
                        )
                        + "x"
                        + height.Value.ToString(
                            "0",
                            System.Globalization.CultureInfo.InvariantCulture
                        )
                    : "";
            var resized =
                reason is null
                && size.Length > 0
                && SentDimensions.TryGetValue(part, out var sent)
                && (sent.Width != width || sent.Height != height)
                    ? FormattableString.Invariant($", sent_size={sent.Width}x{sent.Height}")
                    : "";
            var label = string.IsNullOrEmpty(id)
                ? size.TrimStart(',', ' ')
                : "id=" + JsonValue.Create(id)!.ToJsonText() + size + resized;
            if (reason is not null)
                label += (label.Length == 0 ? "" : ", ") + "omitted=" + reason;
            blocks.Add(
                new JsonObject
                {
                    ["type"] = textType,
                    ["text"] =
                        "[IMAGE: " + label + "]"
                        + (
                            resized.Length > 0
                                ? " `ctl image crop` coordinates use the original size."
                                : ""
                        ),
                }
            );
        }
        if (reason is not null)
            return;
        if (omission is not null)
            blocks.Add(new JsonObject { ["type"] = textType, ["text"] = UnsupportedInputText });
        else if (duplicate)
            blocks.Add(
                new JsonObject
                {
                    ["type"] = textType,
                    ["text"] =
                        "The same image data appears earlier in the context; it is not repeated here.",
                }
            );
        else
            blocks.Add(image);
    }

    internal static List<(string Id, List<JsonObject> Parts)> ToolGroups(
        IEnumerable<JsonObject> parts
    )
    {
        var groups = new List<(string Id, List<JsonObject> Parts)>();
        var lookup = new Dictionary<string, List<JsonObject>>(StringComparer.Ordinal);
        var pending = new List<JsonObject>();
        List<JsonObject> Group(string id)
        {
            if (lookup.TryGetValue(id, out var values))
                return values;
            values = [];
            lookup.Add(id, values);
            groups.Add((id, values));
            return values;
        }
        foreach (var part in parts)
        {
            var response = part["functionResponse"] as JsonObject;
            var id =
                SessionWait.Text(response?["tool_use_id"]) ?? SessionWait.Text(part["toolUseId"]);
            if (response is not null)
            {
                if (string.IsNullOrEmpty(id))
                    throw new ModelPreparationException("Tool response needs a stable call ID.");
                var group = Group(id);
                group.AddRange(pending);
                pending.Clear();
                group.Add(part);
            }
            else if (IsMedia(part))
            {
                if (string.IsNullOrEmpty(id))
                    pending.Add(part);
                else
                    Group(id).Add(part);
            }
        }
        return groups;
    }

    internal static JsonArray GroupBlocks(IEnumerable<JsonObject> parts, string protocol)
    {
        var result = new JsonArray();
        var textType = protocol == "responses" ? "input_text" : "text";
        foreach (var part in parts)
        {
            if (part["functionResponse"] is JsonObject response)
            {
                if (OpenAIRequestText.PreviousRequest(response) is { } timing)
                    result.Insert(0, new JsonObject { ["type"] = textType, ["text"] = timing });
                var text = ToolResponseFormatting.Format(response["response"]);
                if (text.Length > 0)
                    result.Add(new JsonObject { ["type"] = textType, ["text"] = text });
            }
            else
            {
                if (SessionWait.Text(part["text"]) is { Length: > 0 } text)
                    result.Add(new JsonObject { ["type"] = textType, ["text"] = text });
                AddOccurrence(result, part, protocol);
            }
        }
        return result;
    }
}
