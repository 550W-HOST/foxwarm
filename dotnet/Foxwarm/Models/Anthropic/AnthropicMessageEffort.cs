using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal static class AnthropicMessageEffort
{
    internal const string Beta = "mid-conversation-output-config-2026-07-01";
    private const string BetaHeader = "anthropic-beta";

    // The API rejects a per-message effort at a new level in these thinking modes.
    internal static bool FixedThinking(JsonObject? extraFields) =>
        SessionWait.Text((extraFields?["thinking"] as JsonObject)?["type"])
            is "disabled"
                or "between_tools";

    internal static JsonObject Message(EffortChangeRecord change) =>
        new()
        {
            ["role"] = "system",
            ["content"] = new JsonArray(),
            ["output_config"] = new JsonObject { ["effort"] = change.Effort },
        };

    internal static bool Uses(JsonObject body) =>
        (body["messages"] as JsonArray)
            ?.OfType<JsonObject>()
            .Any(message =>
                SessionWait.Text(message["role"]) == "system" && message["output_config"] is not null
            ) == true;

    /// <summary>
    /// Adds the beta to the header list a request would otherwise send: a configured
    /// <c>anthropic-beta</c> header replaces the adapter default as before, and the required
    /// beta is merged into that list rather than replacing it. Returns request options without
    /// the configured header so it cannot overwrite the merged value.
    /// </summary>
    internal static ResponsesClientOptions MergeBetaHeader(
        IDictionary<string, string> headers,
        ResponsesClientOptions options,
        string beta = Beta
    )
    {
        var current = headers.TryGetValue(BetaHeader, out var value) ? value : null;
        JsonObject? remaining = null;
        if (options.ExtraHeaders is { } configured)
        {
            remaining = new JsonObject();
            foreach (var (name, header) in configured)
                if (string.Equals(name, BetaHeader, StringComparison.OrdinalIgnoreCase))
                    current = header?.ToString() ?? "";
                else
                    remaining[name] = header?.DeepClone();
        }
        headers[BetaHeader] = string.Join(
            ",",
            (current ?? "")
                .Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
                .Append(beta)
                .Distinct(StringComparer.Ordinal)
        );
        return remaining is null ? options : options with { ExtraHeaders = remaining };
    }
}
