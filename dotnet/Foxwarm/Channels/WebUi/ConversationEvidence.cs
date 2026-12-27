using System.Text.Json.Nodes;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

// The underlying JsonElement of even a small leaf can own an entire Archive document.
// Copy the evidence into independent values so a long activity never pins its tool logs.
internal static class ConversationEvidence
{
    private static JsonNode? Copy(JsonNode? node) => node switch
    {
        JsonObject obj => new JsonObject(obj.Select(pair => KeyValuePair.Create(pair.Key, Copy(pair.Value)))),
        JsonArray array => new JsonArray(array.Select(Copy).ToArray()),
        JsonValue value when value.TryGetValue<string>(out var text) => JsonValue.Create(text),
        JsonValue value when value.TryGetValue<bool>(out var flag) => JsonValue.Create(flag),
        JsonValue value when value.TryGetValue<long>(out var number) => JsonValue.Create(number),
        JsonValue value => JsonValue.Create(Number(value)),
        _ => null,
    };

    private static JsonObject Select(JsonObject obj, params ReadOnlySpan<string> fields)
    {
        var result = new JsonObject();
        foreach (var key in fields)
            if (obj.TryGetPropertyValue(key, out var value)) result[key] = Copy(value);
        return result;
    }

    internal static JsonObject Read(JsonObject message)
    {
        var role = Text(message["role"]);
        // User inputs and standalone notices already are display content. Their wrappers
        // determine whether they belong in the activity or are independent messages.
        if (role == "user" || ConversationMessage.Notice(message) || ConversationMessage.Retry(message)
            || role == "model" && ConversationMessage.Parts(message).All(part => part.Count == 1 && ConversationMessage.Body(part)))
        {
            WebUiMessageTransport.ProjectMessage(message);
            return message;
        }
        var meta = (JsonObject)message["__meta"]!;
        var facts = new JsonObject
        {
            ["role"] = role,
            ["__meta"] = Select(meta, "seq", "timestamp", "llmRequestId", "llmRequestTiming", "llmSegment", "usage",
                "modelId", "virtualModelKey", "effort", "textRedaction", "temporary", "synthetic", "compactPreview",
                "streaming", "queuedPreview", "retry", "node", "placementBefore", "placementAfter"),
        };
        var parts = new JsonArray();
        foreach (var part in ConversationMessage.Parts(message))
        {
            var item = Select(part, "phase", "toolUseId");
            if (part.ContainsKey("text")) item["text"] = ConversationMessage.Body(part) ? "…" : "";
            if (part["system"] is not null) item["system"] = "…";
            if (ConversationMessage.Image(part)) item["inlineDataUnavailable"] = true;
            if (part["thinking"] is not null || part["providerMeta"] is JsonObject provider && provider.Any(field =>
                    field.Key is "thinkingSummaries" or "encryptedThinking" or "encryptedThinkingLength" or "redactedThinking" or "redactedThinkingLength"))
                item["thinking"] = "";
            if (ConversationUsage.PartWebSearchOutputItem(part) is JsonObject search)
                item["providerMeta"] = new JsonObject { ["openaiResponses"] = new JsonObject
                    { ["outputItem"] = Select(search, "type", "id", "tool_use_id", "name", "action", "input") } };
            if (part["functionCall"] is JsonObject call)
            {
                var summary = Select(call, "id", "name", "argsParseError");
                if (Text(call["name"]) is "send_to_session" or "functions.send_to_session" or "call_tool" or "ctl" or "create_child_session" or "ask_user")
                    summary["args"] = Copy(call["args"]);
                else if (call["args"] is JsonObject args && args.ContainsKey("currentSessionTurnAction"))
                    summary["args"] = Select(args, "currentSessionTurnAction");
                item["functionCall"] = summary;
            }
            if (part["functionResponse"] is JsonObject response)
            {
                var summary = Select(response, "name", "tool_use_id", "executionTiming");
                if (response["__meta"] is JsonObject metadata)
                    summary["__meta"] = Select(metadata, "approval", "sessionMessages", "toolScriptSubCalls", "placementBefore", "placementAfter");
                if (response["response"] is JsonObject body)
                {
                    var receipt = Select(body, "canceled", "sentNotifications");
                    if (body["error"] is not null) receipt["error"] = true;
                    if (Text(response["name"]) is null or "task" or "send_to_session" or "send_to_channel" or "create_child_session" or "call_tool" or "ctl")
                        receipt["output"] = Text(body["output"]);
                    summary["response"] = receipt;
                }
                item["functionResponse"] = summary;
            }
            if (item.Count == 0 && part.Count > 0) item["other"] = true;
            parts.Add(item);
        }
        facts["parts"] = parts;
        return facts;
    }
}
