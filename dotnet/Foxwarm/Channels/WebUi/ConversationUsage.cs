using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

// Conversation-mode usage facts and logical request grouping, ported from the WebUI timeline
// rules in timelineRows.ts and usageTiming.ts. Output stays camelCase JSON for the existing
// WebUI usage badge; message lookup uses object identity like the TS Map<Message, ...>.
internal static partial class ConversationUsage
{
    private const double MaxSafeInteger = 9_007_199_254_740_991d;
    private const double MaxDateMilliseconds = 8_640_000_000_000_000d;

    // One logical model request in the loaded effective source, linked by a non-empty
    // __meta.llmRequestId; a request without an ID owns one message.
    internal sealed class Request
    {
        private readonly List<JsonObject> messages = [];

        internal IReadOnlyList<JsonObject> Messages => messages;

        internal bool Tools { get; set; }

        internal bool Complete { get; set; }

        internal bool HasModelUsage => messages.Any(message => GetModelMessageUsage(message) is not null);

        internal void Add(JsonObject message) => messages.Add(message);
    }

    internal sealed class RequestMap
    {
        private readonly Dictionary<JsonObject, Request> byMessage = new(ReferenceEqualityComparer.Instance);

        internal Request? For(JsonObject? message) =>
            message is not null && byMessage.TryGetValue(message, out var request) ? request : null;

        internal void Set(JsonObject message, Request request) => byMessage[message] = request;
    }

    internal static JsonObject? NormalizeMessageUsage(JsonNode? value)
    {
        if (value is not JsonObject raw) return null;
        var cached = TokenCount(raw["cachedTokens"]) ?? TokenCount(raw["cachedContentTokenCount"]);
        var input = TokenCount(raw["inputTokens"]) ?? TokenCount(raw["promptTokenCount"]);
        var output = TokenCount(raw["outputTokens"]) ?? TokenCount(raw["candidatesTokenCount"]);
        if (cached is null && input is null && output is null) return null;
        var usage = new JsonObject
        {
            ["cachedTokens"] = NumberNode(cached ?? 0), ["inputTokens"] = NumberNode(input ?? 0),
            ["outputTokens"] = NumberNode(output ?? 0),
        };
        if (Number(raw["cost"]) is double cost && double.IsFinite(cost) && cost >= 0) usage["cost"] = NumberNode(cost);
        return usage;
    }

    internal static JsonObject? GetModelMessageUsage(JsonObject message) =>
        Text(message["role"]) == "model"
            ? NormalizeMessageUsage((message["__meta"] as JsonObject)?["usage"])
            : null;

    internal static string? FormatUsageModel(JsonObject message)
    {
        var meta = message["__meta"] as JsonObject;
        var modelId = Trimmed(meta?["modelId"]);
        var effort = Trimmed(meta?["effort"]);
        var virtualModelKey = Trimmed(meta?["virtualModelKey"]);
        if (modelId is null) return null;
        var model = effort is not null ? $"{modelId} ({effort})" : modelId;
        return virtualModelKey is not null ? $"{virtualModelKey} \u2192 {model}" : model;
    }

    internal static RequestMap BuildRequests(IReadOnlyList<JsonObject> history)
    {
        var map = new RequestMap();
        var requests = new Dictionary<string, Request>(StringComparer.Ordinal);
        foreach (var message in history)
        {
            if (Text(message["role"]) != "model" || ConversationMessage.Retry(message)) continue;
            var id = RequestId(message);
            Request request;
            if (id is not null)
            {
                if (!requests.TryGetValue(id, out request!))
                {
                    request = new Request();
                    requests[id] = request;
                }
            }
            else request = new Request();
            request.Add(message);
            request.Tools = request.Tools || HasTool(message);
            request.Complete = request.Complete || IsComplete(message);
            map.Set(message, request);
        }
        return map;
    }

    internal static JsonObject SummarizeActivity(IEnumerable<Request> ownedRequests)
    {
        var cachedTokens = 0d;
        var inputTokens = 0d;
        var outputTokens = 0d;
        var cost = 0d;
        var hasCost = false;
        long callCount = 0, pendingRequests = 0, missingRequests = 0;
        var models = new JsonArray();
        var timestamps = new JsonArray();
        var apiDurationsMs = new JsonArray();
        var messageSeqs = new JsonArray();
        var textRedaction = new JsonArray();

        foreach (var request in ownedRequests)
        {
            var candidates = request.Messages.Where(message => !Synthetic(message)).ToList();
            JsonObject? sample = null;
            for (var index = candidates.Count - 1; index >= 0; index--)
                if (GetModelMessageUsage(candidates[index]) is not null) { sample = candidates[index]; break; }
            if (candidates.Count == 0 && request.Complete) continue;
            if (sample is null)
            {
                if (request.Complete) missingRequests++; else pendingRequests++;
                continue;
            }
            var usage = GetModelMessageUsage(sample)!;
            cachedTokens += Number(usage["cachedTokens"]) ?? 0;
            inputTokens += Number(usage["inputTokens"]) ?? 0;
            outputTokens += Number(usage["outputTokens"]) ?? 0;
            if (usage.TryGetPropertyValue("cost", out var costNode) && Number(costNode) is double amount)
            {
                cost += amount;
                hasCost = true;
            }
            callCount++;
            var meta = sample["__meta"] as JsonObject;
            models.Add(JsonValue.Create(FormatUsageModel(sample)));
            timestamps.Add(UsageTimestamp(meta));
            apiDurationsMs.Add(ApiDuration(sample));
            messageSeqs.Add(ValidMessageSeq(meta));
            textRedaction.Add(ReadTextRedaction(meta?["textRedaction"]));
        }

        JsonObject? badge = null;
        if (callCount > 0)
        {
            var total = new JsonObject
            {
                ["cachedTokens"] = NumberNode(cachedTokens), ["inputTokens"] = NumberNode(inputTokens),
                ["outputTokens"] = NumberNode(outputTokens),
            };
            if (hasCost) total["cost"] = NumberNode(cost);
            badge = new JsonObject
            {
                ["usage"] = total,
                ["callCount"] = JsonValue.Create(callCount),
                ["attribution"] = new JsonObject
                {
                    ["models"] = models, ["timestamps"] = timestamps, ["apiDurationsMs"] = apiDurationsMs,
                    ["messageSeqs"] = messageSeqs, ["textRedaction"] = textRedaction,
                },
            };
        }
        return new JsonObject
        {
            ["usage"] = badge, ["pendingRequests"] = JsonValue.Create(pendingRequests),
            ["missingRequests"] = JsonValue.Create(missingRequests),
        };
    }

    // Managed web-search recognition matching getPartWebSearchAction in webSearchAction.ts.
    internal sealed record SearchAction(string Type, string? Query, string? Url, string? Error);

    internal static bool WebSearch(JsonObject part, JsonObject message) =>
        WebSearchAction(part, ConversationMessage.Parts(message)) is not null;

    internal static SearchAction? WebSearchAction(JsonObject part, IEnumerable<JsonObject> parts)
    {
        var block = PartWebSearchOutputItem(part);
        if (block is not JsonObject item) return null;
        var type = Text(item["type"]);
        if (type == "web_search_tool_result")
        {
            var paired = parts.Any(candidate =>
                AnthropicContentBlocks(candidate).Any(call =>
                    call is JsonObject callObject
                    && Text(callObject["type"]) == "server_tool_use"
                    && Text(callObject["name"]) == "web_search"
                    && SameId(callObject["id"], item["tool_use_id"])));
            if (paired) return null;
            var resultError = item["content"] is JsonObject resultContent
                && Text(resultContent["type"]) == "web_search_tool_result_error"
                ? Trimmed(resultContent["error_code"]) : null;
            return new SearchAction("search_result", null, null, resultError);
        }
        if (type == "server_tool_use" && Text(item["name"]) == "web_search")
        {
            var input = item["input"] as JsonObject;
            var query = Trimmed(input?["query"]);
            if (query is null) return null;
            JsonObject? result = null;
            foreach (var candidate in parts)
            {
                if (result is not null) break;
                foreach (var call in AnthropicContentBlocks(candidate))
                    if (call is JsonObject callObject
                        && Text(callObject["type"]) == "web_search_tool_result"
                        && SameId(callObject["tool_use_id"], item["id"]))
                    {
                        result = callObject;
                        break;
                    }
            }
            var error = result?["content"] is JsonObject content
                && Text(content["type"]) == "web_search_tool_result_error"
                ? Trimmed(content["error_code"]) : null;
            return new SearchAction("search", query, null, error);
        }
        if (type != "web_search_call" || item["action"] is not JsonObject action) return null;
        var actionType = Text(action["type"]);
        if (actionType == "search")
        {
            var primary = Trimmed(action["query"]);
            if (primary is null && action["queries"] is JsonArray queries)
                foreach (var node in queries)
                    if (Trimmed(node) is { } candidate)
                    {
                        primary = candidate;
                        break;
                    }
            return primary is null ? null : new SearchAction("search", primary, null, null);
        }
        if (actionType == "open_page")
        {
            var url = SafeWebSearchUrl(action["url"]);
            return url is null ? null : new SearchAction("open_page", null, url, null);
        }
        return null;
    }

    private static JsonNode NumberNode(double value) => JsonValue.Create(value == 0 ? 0d : value);

    private static double? TokenCount(JsonNode? node) =>
        Number(node) is double value && double.IsFinite(value) ? value : null;

    private static string? Trimmed(JsonNode? node)
    {
        if (Text(node) is not string text) return null;
        var trimmed = text.Trim();
        return trimmed.Length > 0 ? trimmed : null;
    }

    private static JsonNode? UsageTimestamp(JsonObject? meta)
    {
        var node = meta?["timestamp"];
        if (node is null) return null;
        return Number(node) is double timestamp && double.IsFinite(timestamp) && Math.Abs(timestamp) <= MaxDateMilliseconds
            ? NumberNode(timestamp) : JsonValue.Create("invalid");
    }

    private static JsonNode? ValidMessageSeq(JsonObject? meta)
    {
        var seq = Number(meta?["seq"]);
        return seq is double value && double.IsFinite(value) && value > 0 && value <= MaxSafeInteger
            && Math.Floor(value) == value ? JsonValue.Create((long)value) : null;
    }

    private static JsonNode? ApiDuration(JsonObject message)
    {
        if (Text(message["role"]) != "model") return null;
        var timingNode = (message["__meta"] as JsonObject)?["llmRequestTiming"];
        if (timingNode is null) return null;
        if (timingNode is not JsonObject timing) return JsonValue.Create("invalid");
        return Number(timing["startedAt"]) is double startedAt && double.IsFinite(startedAt) && startedAt >= 0
            && Number(timing["completedAt"]) is double completedAt && double.IsFinite(completedAt) && completedAt >= startedAt
            && Number(timing["durationMs"]) is double durationMs && double.IsFinite(durationMs) && durationMs >= 0
            ? NumberNode(durationMs) : JsonValue.Create("invalid");
    }

    private static JsonObject? ReadTextRedaction(JsonNode? value)
    {
        if (value is not JsonObject raw) return null;
        if (!SafeCount(raw["replaced"], out var replaced) || !SafeCount(raw["slots"], out var slots)
            || !SafeCount(raw["cachedSlots"], out var cachedSlots)
            || Number(raw["detectionMs"]) is not double detectionMs || !double.IsFinite(detectionMs) || detectionMs < 0
            || raw["labels"] is not JsonObject labels) return null;
        var outputLabels = new JsonObject();
        foreach (var (label, itemNode) in labels)
        {
            if (itemNode is not JsonObject item || !SafeCount(item["detected"], out var detected)
                || !SafeCount(item["literal"], out var literal)) return null;
            outputLabels[label] = new JsonObject
            {
                ["detected"] = JsonValue.Create(detected), ["literal"] = JsonValue.Create(literal),
            };
        }
        var result = new JsonObject
        {
            ["replaced"] = JsonValue.Create(replaced), ["labels"] = outputLabels,
            ["slots"] = JsonValue.Create(slots), ["cachedSlots"] = JsonValue.Create(cachedSlots),
            ["detectorCalls"] = JsonValue.Create(SafeCount(raw["detectorCalls"], out var detectorCalls) ? detectorCalls : 0),
            ["detectionMs"] = NumberNode(detectionMs),
        };
        if (Bool(raw["omitted"]) == true) result["omitted"] = JsonValue.Create(true);
        return result;
    }

    private static bool SafeCount(JsonNode? node, out long value)
    {
        if (Number(node) is double number && double.IsFinite(number) && number >= 0
            && number <= MaxSafeInteger && Math.Floor(number) == number)
        {
            value = (long)number;
            return true;
        }
        value = 0;
        return false;
    }

    private static bool Synthetic(JsonObject message) =>
        !string.IsNullOrEmpty(Text((message["__meta"] as JsonObject)?["synthetic"]));

    private static string? RequestId(JsonObject message)
    {
        var id = Text((message["__meta"] as JsonObject)?["llmRequestId"]);
        return string.IsNullOrEmpty(id) ? null : id;
    }

    internal static bool HasTool(JsonObject message) => ConversationMessage.Parts(message)
        .Any(part => part["functionCall"] is not null || WebSearch(part, message));

    private static bool IsComplete(JsonObject message)
    {
        var meta = message["__meta"] as JsonObject;
        return Bool(meta?["streaming"]) != true && Bool(meta?["temporary"]) != true
            && Bool(meta?["optimistic"]) != true
            && !(meta?["llmSegment"] is JsonObject segment && Bool(segment["complete"]) == false);
    }

    internal static JsonNode? PartWebSearchOutputItem(JsonObject part)
    {
        var provider = part["providerMeta"] as JsonObject;
        var openai = provider?["openaiResponses"] as JsonObject;
        var outputItem = openai?["outputItem"];
        if (outputItem is not null) return outputItem;
        foreach (var block in AnthropicContentBlocks(part))
            if (block is JsonObject blockObject && Text(blockObject["type"]) is "server_tool_use" or "web_search_tool_result")
                return blockObject;
        return null;
    }

    private static IEnumerable<JsonNode?> AnthropicContentBlocks(JsonObject part)
    {
        var anthropic = (part["providerMeta"] as JsonObject)?["anthropic"] as JsonObject;
        return anthropic?["contentBlocks"] is JsonArray blocks ? blocks : [];
    }

    private static bool SameId(JsonNode? left, JsonNode? right)
    {
        if (left is null || right is null) return left is null && right is null;
        if (Text(left) is string leftText) return Text(right) == leftText;
        if (Number(left) is double leftNumber && Number(right) is double rightNumber) return leftNumber == rightNumber;
        return JsonNode.DeepEquals(left, right);
    }

    private static string? SafeWebSearchUrl(JsonNode? node)
    {
        if (Text(node) is not string value) return null;
        var url = value.Trim();
        if (!HttpUrl().IsMatch(url) || UnsafeUrlChars().IsMatch(url)) return null;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed)) return null;
        return (parsed.Scheme is "http" or "https") && !string.IsNullOrEmpty(parsed.Host) && parsed.UserInfo.Length == 0
            ? url : null;
    }

    private static bool? Bool(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var flag) ? flag : null;

    [GeneratedRegex(@"\Ahttps?://", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex HttpUrl();

    [GeneratedRegex(@"[\u0000-\u0020\u007f\\]")]
    private static partial Regex UnsafeUrlChars();
}
