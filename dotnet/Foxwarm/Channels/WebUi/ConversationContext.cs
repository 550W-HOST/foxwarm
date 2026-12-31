using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

// The Conversation rail needs totals, not a minimap. Match contextScrollbarModel's
// per-message rounding and component split; keep capacity out of this observation
// because the selected model and its compaction threshold can change independently.
internal static class ConversationContext
{
    // History roots share immutable records across snapshots, appends and forks.
    // Cache just their numeric contributions. Pairing, memory and rewrite boundaries
    // belong to the individual snapshot and are folded again in its own order.
    private sealed record Weight(string Category, double Full, double Content, double Reasoning, double Calls,
        double? Responses, bool HasCall, double? Measured, bool Estimated, double? Compaction, long? Seq);
    private static readonly ConditionalWeakTable<HistoryMessage, Weight> Weights = new();
    private static readonly Weight Ignored = new("", 0, 0, 0, 0, null, false, null, false, null, null);

    private static Weight Measure(HistoryMessage record)
    {
        var message = record.ToJson();
        var meta = message["__meta"] as JsonObject;
        if (meta?["temporary"]?.GetValue<bool>() == true || meta?["synthetic"] is not null) return Ignored;
        var model = record.Role == "model";
        var usage = model ? meta?["usage"] as JsonObject : null;
        var parts = Parts(message).ToArray();
        int Estimate(string mode = "all") => record.IsModelVisible ? Tokens(string.Join('\n', Lines(parts, mode))) : 0;
        var full = Estimate();
        var category = model ? Retry(message) ? "system" : "model" : Category(message, parts);
        var reasoning = !model ? 0 : Number(usage?["reasoningTokens"]) is >= 0 and double count
            ? count : parts.Sum(part => Tokens(Text(part["thinking"]) ?? ""));
        return new Weight(category, full, model ? Estimate("content") : full, reasoning, model ? Estimate("calls") : 0,
            record.Role == "tool" && parts.Any(part => part["functionResponse"] is not null) ? Estimate("responses") : null,
            model && parts.Any(part => part["functionCall"] is not null), Measured(usage),
            Text(usage?["contextTokensSource"]) is "estimated" or "reported-input-plus-estimate",
            message["compaction"] is JsonObject || ConversationTiming.IsCompactCompletionMaintenance(message)
                ? Scale(1, message["compaction"]?["estimatedTokens"]) : null, record.Sequence);
    }

    internal static JsonObject Project(SessionHistory history, string memory, CancellationToken token, JsonObject? pruning = null)
    {
        var totals = new Dictionary<string, double>
        {
            ["snapshot"] = string.IsNullOrWhiteSpace(memory) ? 0 : Tokens(memory),
            ["system"] = 0, ["tools"] = 0, ["user"] = 0, ["reasoning"] = 0, ["model"] = 0,
        };
        double? measured = null;
        var estimated = false;
        var after = 0d;
        double? rewritten = null;
        var boundary = Number(pruning?["seq"]);
        var paired = false;
        foreach (var message in history)
        {
            token.ThrowIfCancellationRequested();
            var weight = Weights.GetValue(message, Measure);
            if (ReferenceEquals(weight, Ignored)) continue;
            if (paired && weight.Responses is double responses) totals["tools"] += responses;
            else totals[weight.Category] += weight.Content;
            totals["reasoning"] += weight.Reasoning;
            totals["tools"] += weight.Calls;
            paired = weight.HasCall;

            if (weight.Measured is double value)
            {
                measured = value;
                estimated = weight.Estimated;
                after = 0;
                rewritten = null;
            }
            else if (measured is double anchor)
            {
                // Only the latest rewrite counts. A completion excludes its new
                // marker; a pruning estimate includes the row at its boundary.
                if (weight.Compaction is double ratio)
                {
                    rewritten = (anchor + after) * ratio;
                    estimated = true;
                }
                after += weight.Full;
                rewritten += weight.Full;
            }
            if (boundary.HasValue && weight.Seq == boundary && measured.HasValue)
            {
                rewritten = Scale(measured.Value + after, pruning);
                estimated = true;
            }
        }
        var legend = new JsonArray();
        var sum = totals.Values.Sum();
        foreach (var (category, weight) in totals)
            legend.Add(new JsonObject { ["category"] = category, ["estimatedTokens"] = weight, ["percentage"] = sum > 0 ? weight / sum * 100 : 0 });
        var used = rewritten ?? measured + after;
        return new JsonObject { ["legendStats"] = legend, ["usedTokens"] = used is double n && double.IsFinite(n) ? n : null, ["estimated"] = estimated };
    }

    private static double Scale(double tokens, JsonNode? estimate)
    {
        var before = Number(estimate?["before"]);
        var after = Number(estimate?["after"]);
        return before > 0 && after >= 0 ? tokens * Math.Min(1, after.Value / before.Value) : double.NaN;
    }

    private static int Tokens(string text) => CompactCandidateBuilder.Tokens(text);

    private static double? Measured(JsonObject? usage)
    {
        if (usage is null) return null;
        if (Number(usage["contextTokens"]) is >= 0 and double measured) return measured;
        if ((Number(usage["inputTokens"]) ?? Number(usage["promptTokenCount"])) is not double input) return null;
        return Math.Max(0, input + (Number(usage["cachedTokens"]) ?? Number(usage["cachedContentTokenCount"]) ?? 0)
            + (Number(usage["outputTokens"]) ?? Number(usage["candidatesTokenCount"]) ?? 0));
    }

    private static string Category(JsonObject message, JsonObject[] parts)
    {
        if (message["__meta"]?["contextBlock"] is not null) return "model";
        if (parts.Any(part => Text(part["system"]) is { Length: > 0 } system && !Lightweight(system)
            || Text(part["text"])?.Split('\n').Any(Heavy) == true)) return "system";
        if (Text(message["role"]) == "user") return "user";
        return parts.Any(part => part["functionResponse"] is not null || part["functionCall"] is not null) ? "tools" : "model";
    }

    private static bool Heavy(string text) => text.StartsWith("[SYSTEM:", StringComparison.Ordinal)
        ? !text.StartsWith("[SYSTEM: current time", StringComparison.Ordinal) && !(text.Length > 9 && Lightweight(text[9..]))
        : text.StartsWith("<foxwarm-", StringComparison.Ordinal) && !Lightweight(text);

    private static IEnumerable<string> Lines(JsonObject[] parts, string mode)
    {
        foreach (var part in parts)
        {
            if (mode is "all" or "content")
            {
                if (Text(part["system"]) is string system) yield return $"[system] {system}";
                if (Text(part["text"]) is { Length: > 0 } text) yield return text;
            }
            if (mode is "all" or "calls" && part["functionCall"] is JsonObject call)
                yield return $"[call:{Text(call["name"]) ?? "undefined"}] {Stringify(call["args"])}";
            if (mode is "all" or "responses" && part["functionResponse"] is JsonObject response)
                yield return $"[tool:{Text(response["name"]) ?? "unknown"}] {Stringify(response["response"])}";
            if (mode is "all" or "content" && (part["inlineData"] ?? part["inlineDataRef"]) is JsonObject image)
                yield return $"[image:{Text(image["mimeType"]) ?? "application/octet-stream"}]";
        }
    }

    private static string Stringify(JsonNode? node) => Text(node) ?? node?.ToJsonString(JsonData.Options) ?? "{}";
}
