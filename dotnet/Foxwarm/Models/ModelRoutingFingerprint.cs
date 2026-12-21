using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal static class ModelRoutingFingerprint
{
    internal static string Build(
        string strategy,
        string[] targets,
        IReadOnlyList<ConcreteHostModel> leaves,
        int threshold,
        int cooldown
    )
    {
        var data = new JsonObject
        {
            ["strategy"] = strategy,
            ["targets"] = new JsonArray(
                targets.Select(target => (JsonNode?)JsonValue.Create(target)).ToArray()
            ),
            ["failureThreshold"] = threshold,
            ["cooldownMs"] = cooldown,
        };
        var entries = new JsonArray();
        for (var index = 0; index < leaves.Count; index++)
        {
            var leaf = leaves[index];
            var config = leaf.Configuration;
            var entry = new JsonObject
            {
                ["target"] = targets[index],
                ["providerType"] = leaf.ProviderType,
                ["model"] = leaf.ModelId,
                ["upstreamModelId"] = leaf.UpstreamModelId,
                ["baseUrl"] = leaf.BaseUrl,
                ["requestCompression"] = config["requestCompression"]?.DeepClone(),
                ["contextLimit"] = leaf.ContextLimit,
                ["maxOutput"] = leaf.MaxOutput,
                ["providerImageOutputFormat"] = leaf.ProviderImageOutputFormat,
                ["imageInput"] = leaf.ImageInput,
                ["audioInput"] = leaf.AudioInput,
                ["streamContentInactivityTimeoutMs"] =
                    config["streamContentInactivityTimeoutMs"]?.DeepClone()
                    ?? JsonValue.Create(60000),
                ["asyncCompact"] = !False(config["asyncCompact"]),
                ["compactPrewarm"] = leaf.CompactPrewarm,
                ["disallowEmptyResponse"] = True(config["disallowEmptyResponse"]),
                ["keepReasoningOnError"] = True(config["keepReasoningOnError"]),
                ["messageThreads"] = True(config["messageThreads"]),
                [MessageEffort.Option] = True(config[MessageEffort.Option]),
                ["effort"] = new JsonObject
                {
                    ["allowed"] = new JsonArray(
                        leaf.AllowedEfforts.Select(effort => (JsonNode?)JsonValue.Create(effort))
                            .ToArray()
                    ),
                    ["default"] = leaf.DefaultEffort,
                },
                ["historyReasoningField"] = SessionWait.Text(config["historyReasoningField"]),
                ["apiKeyHash"] = Hash(JsonValue.Create(leaf.Token)),
                ["extraFieldsHash"] = Hash(config["extraFields"] ?? new JsonObject()),
                ["extraHeadersHash"] = Hash(config["extraHeaders"] ?? new JsonObject()),
                ["webSearchHash"] = Hash(config["webSearch"] ?? new JsonObject()),
                ["textRedactionHash"] = Hash(config["textRedaction"] ?? new JsonObject()),
                ["imageGenerationHash"] = Hash(ImageGenerationRouting(config["imageGeneration"])),
            };
            if (leaf.ProviderType != "anthropic")
            {
                entry["maxRequestImageBytes"] = leaf.MaxRequestImageBytes;
                entry["maxRequestImages"] = leaf.MaxRequestImages;
            }
            if (leaf.ProviderType == "openai-ws")
            {
                if (leaf.WsSettings.Steering)
                    entry["wsSteering"] = true;
                entry["wsKeepAliveMs"] = leaf.WsSettings.KeepAliveMs;
                entry["wsIdleTimeoutMs"] = leaf.WsSettings.IdleTimeoutMs;
                entry["wsMaxAgeMs"] = leaf.WsSettings.MaxAgeMs;
                entry["wsMaxIdleConnections"] = leaf.WsSettings.MaxIdleConnections;
            }
            entries.Add(entry);
        }
        data["leaves"] = entries;
        return Hash(data);
    }

    // Prices never change a request, so editing them keeps routing state, like model pricing.
    private static JsonNode ImageGenerationRouting(JsonNode? node)
    {
        var result = node?.DeepClone() as JsonObject ?? new JsonObject();
        result.Remove("pricing");
        return result;
    }

    internal static bool True(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var flag) && flag;

    internal static bool False(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var flag) && !flag;

    internal static string Hash(JsonNode? node) =>
        Convert
            .ToHexString(
                SHA256.HashData(
                    Encoding.UTF8.GetBytes(
                        (node is null ? "null" : EcmaJson.Stringify(Sorted(node)!))
                    )
                )
            )
            .ToLowerInvariant();

    private static JsonNode? Sorted(JsonNode? node)
    {
        if (node is JsonArray array)
            return new JsonArray(array.Select(Sorted).ToArray());
        if (node is JsonObject obj)
        {
            var result = new JsonObject();
            foreach (var key in obj.Select(pair => pair.Key).Order(StringComparer.Ordinal))
                result[key] = Sorted(obj[key]);
            return result;
        }
        return node?.DeepClone();
    }
}
