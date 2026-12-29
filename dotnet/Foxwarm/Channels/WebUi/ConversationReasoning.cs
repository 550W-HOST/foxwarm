using System.Text.Json.Nodes;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;
namespace Foxwarm.Channels.WebUi;
// Ports deriveReasoningPresentation: empty reasoning runs hand badges to the next visible
// prose (or consume on a tool call); output carries token counts only, never hidden content.
internal static class ConversationReasoning
{
    internal static void CopyEvidence(JsonObject part, JsonObject evidence)
    {
        if (!IsReasoningPart(part)) return;
        evidence["thinking"] = string.IsNullOrWhiteSpace(ThinkingText(part)) ? "" : "\u2026";
        if (HasOtherContent(part) && !(Text(part["text"]) is not null || Text(part["system"]) is not null
            || part["functionCall"] is JsonObject || part["functionResponse"] is JsonObject
            || Image(part) || ConversationUsage.PartWebSearchOutputItem(part) is JsonObject)) evidence["other"] = true;
    }
    internal static void Apply(IReadOnlyList<JsonObject> history, IReadOnlyList<ConversationRow> rows)
    {
        var targets = rows.Where(row => row.Kind == "text").ToDictionary(row => (row.Message, row.PartIndex));
        if (targets.Count == 0) return;
        var pending = new List<JsonObject>();
        foreach (var message in history)
        {
            if (Hidden(message)) continue;
            if (Boundary(message)) { pending.Clear(); continue; }
            if (Text(message["role"]) != "model" || Text(message["__meta"]?["noticeType"]) == "llm-retry") continue;
            var parts = Parts(message).ToList();
            var runs = Runs(parts);
            var tokens = Number(message["__meta"]?["usage"]?["reasoningTokens"]);
            for (var index = 0; index < parts.Count; index++)
            {
                var part = parts[index];
                if (runs.TryGetValue(index, out var run) && run.Empty)
                    pending.Add(run.First && tokens is double value && double.IsFinite(value) && value >= 0
                        ? new JsonObject { ["reasoningTokens"] = JsonValue.Create(value) } : new JsonObject());
                if (pending.Count == 0 || !(Prose(part) || part["functionCall"] is not null)) continue;
                if (Prose(part) && targets.TryGetValue((message, index), out var row))
                    row.ReasoningBadges = new JsonArray(pending.ToArray());
                pending.Clear();
            }
        }
    }
    private static Dictionary<int, (bool Empty, bool First)> Runs(IReadOnlyList<JsonObject> parts)
    {
        var result = new Dictionary<int, (bool Empty, bool First)>();
        var open = false;
        var start = 0;
        for (var index = 0; index < parts.Count; index++)
        {
            var part = parts[index];
            if (!IsReasoningPart(part)) { open = false; continue; }
            var mixed = HasOtherContent(part);
            if (!open || mixed) { start = index; result[index] = (true, result.Count == 0); open = true; }
            var run = result[start];
            result[start] = (run.Empty && string.IsNullOrWhiteSpace(ThinkingText(part)), run.First);
            if (mixed) open = false;
        }
        return result;
    }
    private static bool IsReasoningPart(JsonObject part)
    {
        var provider = part["providerMeta"] as JsonObject;
        return Text(part["thinking"]) is not null
            || provider?["thinkingSummaries"] is JsonArray summaries && summaries.All(item => Text(item) is not null)
            || Text(provider?["encryptedThinking"]) is not null || Text(provider?["redactedThinking"]) is not null
            || Number(provider?["encryptedThinkingLength"]) is not null || Number(provider?["redactedThinkingLength"]) is not null;
    }
    private static string ThinkingText(JsonObject part) => Text(part["thinking"]) is { } thinking ? thinking
        : part["providerMeta"]?["thinkingSummaries"] is JsonArray summaries && summaries.All(item => Text(item) is not null)
            ? string.Join("\n", summaries.Select(item => Text(item) ?? "")) : "";
    private static bool HasOtherContent(JsonObject part) =>
        Text(part["text"]) is not null || Text(part["system"]) is not null
        || part["functionCall"] is not null || part["functionResponse"] is not null
        || part["inlineData"] is not null || part["inlineDataRef"] is not null || part["inlineDataUnavailable"] is not null
        || part["providerMeta"]?["openaiResponses"]?["outputItem"] is not null
        || part["providerMeta"]?["anthropic"]?["contentBlocks"] is JsonArray { Count: > 0 } || part["other"] is not null;
    private static bool Prose(JsonObject part) =>
        Text(part["text"]) is { } text && !string.IsNullOrWhiteSpace(text) && (part["system"] is null || Text(part["system"]) == "");
    private static bool Boundary(JsonObject message) =>
        message["__meta"]?["contextBlock"] is not null || Text(message["role"]) == "user" && !Grouped(message);
}
