using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// Context occupancy and cost are Session gauges. The optional prompt result describes one
// turn, including its tool round trips. Neither is a Foxwarm provider request or bill.
internal static class AcpUsage
{
    private static bool IsCount(JsonNode? value) =>
        SessionWait.Number(value) is double n
        && n >= 0
        && n <= 9_007_199_254_740_991
        && n == Math.Truncate(n);

    internal static bool Update(JsonObject checkpoint, JsonObject update)
    {
        var last =
            checkpoint["lastResult"] as JsonObject
            ?? new JsonObject { ["source"] = ExternalRuntimeState.Acp };
        var changed = false;
        if (
            IsCount(update["used"])
            && IsCount(update["size"])
            && SessionWait.Number(update["size"]) > 0
            && (
                !JsonNode.DeepEquals(last["contextUsed"], update["used"])
                || !JsonNode.DeepEquals(last["contextSize"], update["size"])
            )
        )
        {
            last["contextUsed"] = update["used"]!.DeepClone();
            last["contextSize"] = update["size"]!.DeepClone();
            changed = true;
        }
        if (
            update["cost"] is JsonObject cost
            && SessionWait.Number(cost["amount"]) is double amount
            && double.IsFinite(amount)
            && SessionWait.Text(cost["currency"]) is { Length: > 0 } currency
        )
        {
            var reported = new JsonObject { ["amount"] = amount, ["currency"] = currency };
            if (!JsonNode.DeepEquals(last["cost"], reported))
            {
                last["cost"] = reported;
                changed = true;
            }
        }
        if (changed)
            checkpoint["lastResult"] ??= last;
        return changed;
    }

    internal static JsonObject Result(JsonObject checkpoint, string stopReason, JsonObject? usage)
    {
        var result = new JsonObject
        {
            ["source"] = ExternalRuntimeState.Acp,
            ["stopReason"] = stopReason,
        };
        foreach (var key in new[] { "contextUsed", "contextSize", "cost" })
            if (checkpoint["lastResult"]?[key] is { } value)
                result[key] = value.DeepClone();
        if (usage is not null)
        {
            var counts = new JsonObject();
            foreach (
                var key in new[]
                {
                    "inputTokens",
                    "outputTokens",
                    "cachedReadTokens",
                    "cachedWriteTokens",
                    "thoughtTokens",
                    "totalTokens",
                }
            )
                if (IsCount(usage[key]))
                    counts[key] = usage[key]!.DeepClone();
            if (counts.Count > 0)
                result["usage"] = counts;
        }
        return result;
    }
}
