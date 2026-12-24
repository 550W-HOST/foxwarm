using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.ChatGpt;

/// <summary>One model of the ChatGPT account, with the facts OpenAI's list returns for it.</summary>
internal sealed record ChatGptModel(
    string Id,
    string Name,
    int? ContextWindow,
    bool ImageInput,
    IReadOnlyList<string> Efforts,
    string? DefaultEffort
)
{
    /// <summary>Models meant for display, in the server's order.</summary>
    internal static IReadOnlyList<ChatGptModel> ParseListed(JsonArray rows) =>
        rows.OfType<JsonObject>()
            .Where(row => SessionWait.Text(row["visibility"]) is null or "list")
            .Select(row =>
                SessionWait.Text(row["slug"]) is { Length: > 0 } id
                    ? new ChatGptModel(
                        id,
                        SessionWait.Text(row["display_name"]) is { Length: > 0 } name ? name : id,
                        Limit(row["context_window"]),
                        Texts(row["input_modalities"]).Contains("image"),
                        (row["supported_reasoning_levels"] as JsonArray ?? [])
                            .Select(level => SessionWait.Text(level?["effort"]))
                            .OfType<string>()
                            .ToArray(),
                        SessionWait.Text(row["default_reasoning_level"])
                    )
                    : null
            )
            .OfType<ChatGptModel>()
            .DistinctBy(model => model.Id)
            .ToArray();

    internal static IReadOnlyList<ChatGptModel> ParseSaved(JsonNode? rows) =>
        (rows as JsonArray ?? [])
            .OfType<JsonObject>()
            .Where(row => SessionWait.Text(row["id"]) is not null)
            .Select(row => new ChatGptModel(
                SessionWait.Text(row["id"])!,
                SessionWait.Text(row["name"]) ?? SessionWait.Text(row["id"])!,
                Limit(row["contextLimit"]),
                row["imageInput"] is JsonValue flag
                    && flag.TryGetValue<bool>(out var image)
                    && image,
                Texts(row["efforts"]),
                SessionWait.Text(row["defaultEffort"])
            ))
            .ToArray();

    internal JsonObject ToJson() =>
        new()
        {
            ["id"] = Id,
            ["name"] = Name,
            ["contextLimit"] = ContextWindow,
            ["imageInput"] = ImageInput,
            ["efforts"] = new JsonArray(Efforts.Select(effort => (JsonNode?)effort).ToArray()),
            ["defaultEffort"] = DefaultEffort,
        };

    private static int? Limit(JsonNode? node) =>
        SessionWait.Number(node) is > 0 and <= int.MaxValue and var value ? (int)value : null;

    private static string[] Texts(JsonNode? node) =>
        (node as JsonArray ?? []).Select(SessionWait.Text).OfType<string>().ToArray();
}
