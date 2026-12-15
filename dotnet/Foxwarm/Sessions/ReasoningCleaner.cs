using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// Removes persisted provider reasoning from active-history rows without rewriting Archive.
internal static class SessionReasoningCleaner
{
    private static readonly HashSet<string> OpaqueReasoningFields = new(
        StringComparer.OrdinalIgnoreCase
    )
    {
        "reasoning",
        "reasoning_content",
        "reasoning_text",
        "reasoning_signature",
        "reasoning_details",
        "reasoning_summary",
        "reasoning_summaries",
        "thinking",
        "thinking_content",
        "thinking_summaries",
        "encrypted_thinking",
        "redacted_thinking",
        "thought",
        "thoughts",
        "thought_signature",
    };

    private static readonly HashSet<string> MetadataOnlyPartFields = new(StringComparer.Ordinal)
    {
        "providerMeta",
        "imageMeta",
        "toolUseId",
        "phase",
        "systemPayload",
    };

    private static readonly HashSet<string> ReasoningBlockTypes = new(StringComparer.Ordinal)
    {
        "thinking",
        "redacted_thinking",
        "reasoning",
    };

    internal static bool Clear(JsonObject message, out int removed)
    {
        removed = 0;
        return ClearMessage(message, ref removed);
    }

    private static bool ClearMessage(JsonObject message, ref int removed)
    {
        var changed = false;
        if (message["parts"] is JsonArray parts)
        {
            for (var index = parts.Count - 1; index >= 0; index--)
            {
                if (parts[index] is not JsonObject part)
                    continue;
                var partChanged = ClearPart(part, ref removed);
                if (partChanged)
                {
                    changed = true;
                    if (!HasContent(part))
                        parts.RemoveAt(index);
                }
            }
        }
        if (message["providerMeta"] is JsonObject messageMeta)
        {
            var metaChanged = false;
            foreach (var field in new[] { "extraFields", "providerSpecificFields" })
            {
                if (messageMeta[field] is not JsonObject opaque)
                    continue;
                var before = removed;
                ClearOpaqueFields(opaque, ref removed);
                if (removed == before)
                    continue;
                metaChanged = true;
                changed = true;
                if (opaque.Count == 0)
                    messageMeta.Remove(field);
            }
            if (metaChanged && messageMeta.Count == 0)
                message.Remove("providerMeta");
        }
        if (message["content"] is JsonArray content)
        {
            var contentChanged = false;
            for (var index = content.Count - 1; index >= 0; index--)
            {
                if (
                    content[index] is JsonObject block
                    && ReasoningBlockTypes.Contains(SessionWait.Text(block["type"]) ?? "")
                )
                {
                    content.RemoveAt(index);
                    removed++;
                    contentChanged = true;
                }
            }
            if (contentChanged)
            {
                changed = true;
                if (content.Count == 0)
                    message.Remove("content");
            }
        }
        if (
            message["compaction"] is JsonObject compaction
            && compaction["planner"] is JsonObject planner
            && planner["messages"] is JsonArray plannerMessages
        )
        {
            var plannerChanged = false;
            foreach (var nested in plannerMessages.OfType<JsonObject>())
                if (ClearMessage(nested, ref removed))
                    plannerChanged = true;
            if (plannerChanged)
                changed = true;
        }
        return changed;
    }

    internal static bool IsEmptyAfterClear(JsonObject message)
    {
        if (message["parts"] is JsonArray { Count: > 0 })
            return false;
        if (message["content"] is JsonArray { Count: > 0 })
            return false;
        return message["content"] is not JsonValue value
            || !value.TryGetValue<string>(out var text)
            || text.Length == 0;
    }

    private static bool ClearPart(JsonObject part, ref int removed)
    {
        var changed = false;
        if (part.Remove("thinking"))
        {
            removed++;
            changed = true;
        }
        if (part["providerMeta"] is not JsonObject meta)
            return changed;
        foreach (var field in new[]
        {
            "signature",
            "redactedThinking",
            "encryptedThinking",
            "thinkingSummaries",
        })
        {
            if (meta.Remove(field))
            {
                removed++;
                changed = true;
            }
        }
        var metaChanged = changed;
        if (meta["anthropic"] is JsonObject anthropic)
        {
            var emptied = false;
            if (anthropic["contentBlocks"] is JsonArray blocks)
            {
                for (var index = blocks.Count - 1; index >= 0; index--)
                {
                    if (
                        blocks[index] is JsonObject block
                        && ReasoningBlockTypes.Contains(SessionWait.Text(block["type"]) ?? "")
                    )
                    {
                        blocks.RemoveAt(index);
                        removed++;
                        changed = true;
                        metaChanged = true;
                        emptied = true;
                    }
                }
                if (emptied && blocks.Count == 0)
                {
                    anthropic.Remove("contentBlocks");
                    changed = true;
                }
            }
            if (emptied && !anthropic.ContainsKey("contentBlocks"))
            {
                meta.Remove("anthropic");
                changed = true;
                metaChanged = true;
            }
        }
        if (
            meta["openaiResponses"] is JsonObject responses
            && responses["outputItem"] is JsonObject item
            && SessionWait.Text(item["type"]) == "reasoning"
        )
        {
            meta.Remove("openaiResponses");
            removed++;
            changed = true;
            metaChanged = true;
        }
        if (metaChanged && meta.Count == 0)
            part.Remove("providerMeta");
        return changed;
    }

    private static bool HasContent(JsonObject part)
    {
        foreach (var (key, value) in part)
        {
            if (key == "providerMeta")
            {
                if (
                    value is JsonObject meta
                    && meta.Any(pair => pair.Key != "sourceModelId")
                )
                    return true;
                continue;
            }
            if (!MetadataOnlyPartFields.Contains(key))
                return true;
        }
        return false;
    }

    private static void ClearOpaqueFields(JsonNode? node, ref int removed)
    {
        if (node is JsonObject value)
        {
            foreach (var key in value.Select(pair => pair.Key).ToArray())
            {
                if (OpaqueReasoningFields.Contains(key))
                {
                    value.Remove(key);
                    removed++;
                    continue;
                }
                ClearOpaqueFields(value[key], ref removed);
            }
        }
        else if (node is JsonArray array)
            foreach (var item in array)
                ClearOpaqueFields(item, ref removed);
    }
}
