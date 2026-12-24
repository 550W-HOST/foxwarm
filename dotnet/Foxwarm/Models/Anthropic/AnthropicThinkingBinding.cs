using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

// Compaction and other history changes leave kept thinking blocks bound to a prefix that no
// longer exists; the API then rejects the request unless it may drop those blocks.
internal static class AnthropicThinkingBinding
{
    internal const string Beta = "thinking-binding-controls-2026-08-01";

    /// <summary>
    /// Adds the field to adaptive thinking. A request without a thinking field gets
    /// <c>adaptive</c>, which these models already run when the field is omitted. Other
    /// thinking types reject the field, and a configured <c>block_binding</c> is kept.
    /// </summary>
    internal static void Apply(JsonObject body)
    {
        if (!body.ContainsKey("thinking"))
            body["thinking"] = new JsonObject { ["type"] = "adaptive" };
        if (
            body["thinking"] is JsonObject thinking
            && SessionWait.Text(thinking["type"]) == "adaptive"
            && !thinking.ContainsKey("block_binding")
        )
            thinking["block_binding"] = new JsonObject
            {
                ["prefix_mismatch_behavior"] = "drop_block",
            };
    }

    internal static bool Uses(JsonObject body) =>
        (body["thinking"] as JsonObject)?.ContainsKey("block_binding") == true;
}
