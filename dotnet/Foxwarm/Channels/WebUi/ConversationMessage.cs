using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

// Classify persisted shapes, never arbitrary words in a user's message or a tool result.
internal static class ConversationMessage
{
    internal static long Seq(JsonObject message) => (long)(Number(message["__meta"]?["seq"]) ?? 0);
    internal static double? Time(JsonObject message) => Number(message["__meta"]?["timestamp"]);
    internal static IEnumerable<JsonObject> Parts(JsonObject message) =>
        (message["parts"] as JsonArray ?? []).OfType<JsonObject>();
    internal static bool Body(JsonObject part) => !string.IsNullOrWhiteSpace(Text(part["text"]))
        && part["toolUseId"] is null && part["functionResponse"] is null;
    internal static bool Image(JsonObject part) =>
        (part["inlineData"] ?? part["inlineDataRef"] ?? part["inlineDataUnavailable"]) is not null
        && part["toolUseId"] is null && part["functionResponse"] is null;
    internal static bool Retry(JsonObject message) => Text(message["role"]) == "model"
        && Text(message["__meta"]?["noticeType"]) == "llm-retry"
        && message["parts"] is JsonArray { Count: 1 } parts && parts[0] is JsonObject part
        && part["text"] is JsonValue text && text.TryGetValue<string>(out _)
        && !part.Any(field => field.Key is "system" or "thinking" or "functionCall" or "functionResponse"
            or "toolUseId" or "inlineData" or "inlineDataRef" or "inlineDataUnavailable");
    internal static bool Notice(JsonObject message) => Text(message["role"]) == "model"
        && message["modelVisible"]?.GetValue<bool>() == false
        && Text(message["__meta"]?["noticeType"]) switch
        {
            "system-event" => message["__meta"]?["sessionNotice"] is JsonObject notice
                && Number(notice["version"]) == 1 && Text(notice["id"]) is not null
                && Text(notice["severity"]) is "error" or "warning" or "info",
            "llm-retry" => !Retry(message) && Parts(message).All(part => part.Count == 1 && part["text"] is JsonValue),
            _ => false,
        };

    internal static bool Question(JsonObject call)
    {
        var args = call["args"] as JsonObject;
        var name = Text(call["name"]);
        if (name == "call_tool" && (Text(args?["toolId"]) == "builtin:ask_user"
            || Text(args?["source"]) == "builtin" && Text(args?["name"]) == "ask_user"))
        {
            name = "ask_user";
            args = args?["args"] as JsonObject;
        }
        return name == "ask_user" && !(args?["close"] is JsonValue close && close.TryGetValue<string>(out _));
    }

    private static bool Lightweight(string system) => system.StartsWith("FROM:", StringComparison.Ordinal)
        || system.StartsWith("The following message is a direct user message via channel;", StringComparison.Ordinal)
        || system.StartsWith("current time =", StringComparison.Ordinal)
        || system.StartsWith("current session ID =", StringComparison.Ordinal)
        || system.StartsWith("</foxwarm-", StringComparison.Ordinal)
        || system.StartsWith("<foxwarm-file", StringComparison.Ordinal)
        || system.StartsWith("<foxwarm-image", StringComparison.Ordinal)
        || system.StartsWith("<foxwarm-metadata", StringComparison.Ordinal)
        || SessionSequenceProjection.ParseWrapper(system) is { } tag && (tag.Tag == "foxwarm-message"
            ? tag.Attributes.GetValueOrDefault("type") == "channel"
            : tag.Attributes.GetValueOrDefault("kind") is "time" or "session" or "channel-mode" or "question-answer");

    internal static bool Effort(JsonObject message) => Text(message["role"]) == "user"
        && message["modelVisible"]?.GetValue<bool>() == false && message["parts"] is JsonArray { Count: 1 } parts
        && parts[0]?["effortChange"] is not null;

    internal static bool Grouped(JsonObject message) => Retry(message) || Text(message["role"]) == "user"
        && message["parts"] is JsonArray { Count: 1 } parts && Text(parts[0]?["system"]) is { } system
        && SessionSequenceProjection.ParseWrapper(system) is { Tag: "foxwarm-system" } tag
        && tag.Attributes.GetValueOrDefault("kind") is "event" or "goal-reminder" or "task-reminder";

    internal static bool Hidden(JsonObject message)
    {
        if (TaskReminder.IsRow(message)) return true;
        var meta = message["__meta"];
        if (Text(meta?["synthetic"]) == "persistentMemorySnapshot"
            || meta?["compactPreview"]?.GetValue<bool>() == true && meta["temporary"]?.GetValue<bool>() == true
            || Effort(message)) return true;
        if (Text(message["role"]) != "user") return false;
        var bookkeeping = false;
        foreach (var part in Parts(message))
        {
            if (part.Count != 1 || Text(part["system"]) is not string system) return false;
            var tag = SessionSequenceProjection.ParseWrapper(system);
            if (tag?.Tag == "foxwarm-system" && tag.Attributes.GetValueOrDefault("kind") switch
                {
                    "session-settings-changed" => true,
                    "session-boundary" => tag.Attributes.GetValueOrDefault("event") == "first-run",
                    _ => false,
                }) bookkeeping = true;
            else if (!Lightweight(system)) return false;
        }
        return bookkeeping;
    }

    internal static string Input(JsonObject message)
    {
        var direct = Text(message["__meta"]?["clientMessageId"]) is not null
            || Text(message["__meta"]?["queueType"]) == "user";
        foreach (var part in Parts(message))
        {
            if (Text(part["system"]) is not string system) continue;
            if (!Lightweight(system)) return "activity";
            if (system.StartsWith("<foxwarm-message", StringComparison.Ordinal)
                || system.StartsWith("The following message is a direct user message via channel;", StringComparison.Ordinal))
                direct = true;
        }
        if (direct) return "user";
        var texts = Parts(message).Select(part => Text(part["text"])?.Trim()).Where(text => !string.IsNullOrEmpty(text)).ToArray();
        if (texts.Length == 0) return Parts(message).Any(Image) ? "user" : "activity";
        if (texts.Length != 1) return "user";
        var text = texts[0]!;
        if (text.Contains("<quote ", StringComparison.Ordinal)) return "user";
        if (SessionSequenceProjection.ParseWrapper(text) is { } tag)
        {
            var end = text.IndexOf('>') + 1;
            if (end == text.Length || text[end] is '\r' or '\n' && text.EndsWith($"</{tag.Tag}>", StringComparison.Ordinal))
                return tag.Tag == "foxwarm-message" && tag.Attributes.GetValueOrDefault("type") == "channel" ? "legacy-user" : "activity";
        }
        return text.StartsWith("[SYSTEM:", StringComparison.Ordinal) && text.EndsWith(']')
            && !text.StartsWith("[SYSTEM: current time", StringComparison.Ordinal)
            && !text.StartsWith("[SYSTEM: current session ID =", StringComparison.Ordinal)
            && !text.StartsWith("[SYSTEM: The following message is a direct user message via channel;", StringComparison.Ordinal)
            ? "activity" : "user";
    }
}
