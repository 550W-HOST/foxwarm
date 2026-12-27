using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Tools;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

// Simple mode's plain reading of an Activity, projected for the browser. The same call/outcome
// rules as the WebUI's old plain steps, but only the displayed safe facts leave the server:
// a phrase key plus a file name, search term or site, or the call's own stated summary.
internal static class ConversationSteps
{
    private static readonly Regex Whitespace = new(@"\s+", RegexOptions.CultureInvariant);
    private static readonly Regex TrailingSlashes = new(@"[\\/]+$", RegexOptions.CultureInvariant);
    private static readonly Regex PatchFileLine = new(@"^\*\*\* (?:Add|Update|Delete) File: ([^\r\n]+)",
        RegexOptions.Multiline | RegexOptions.CultureInvariant);
    private static readonly Regex ExitCodeLine = new(@"^Exit code: (-?\d+)\s*$",
        RegexOptions.Multiline | RegexOptions.CultureInvariant);
    private static readonly Regex HttpUrl = new(@"\Ahttps?://", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex UnsafeUrlChars = new(@"[\u0000-\u0020\u007f\\]", RegexOptions.CultureInvariant);

    private static readonly HashSet<string> Change = new(new[] { "write", "edit", "apply_patch", "delete", "move", "rename", "copy", "mkdir" },
        StringComparer.Ordinal);
    private static readonly HashSet<string> Command = new(new[] { "exec", "run_script", "continue_script" }, StringComparer.Ordinal);
    private static readonly HashSet<string> Background = new(new[] { "create_child_session", "task" }, StringComparer.Ordinal);
    private static readonly Dictionary<string, string> OwnSources = new(StringComparer.Ordinal)
    {
        ["exec"] = "node",
        ["run_script"] = "builtin",
        ["wait"] = "builtin",
    };

    private sealed record SearchAction(string Type, string? Query, string? Url, string? Error);

    // One row per step, in source order. A call without a result is in progress while `live`,
    // otherwise it never finished (a Stop or an interrupted turn).
    internal static JsonArray Project(IReadOnlyList<JsonObject> messages, bool live = false)
    {
        var responses = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        var allParts = new List<JsonObject>();
        foreach (var message in messages)
        foreach (var part in Parts(message))
        {
            allParts.Add(part);
            if (part["functionResponse"] is JsonObject response
                && Text(response["tool_use_id"]) is { Length: > 0 } id)
                responses[id] = response;
        }
        var steps = new JsonArray();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var message in messages)
        {
            var meta = message["__meta"] as JsonObject;
            if (Bool(meta?["temporary"]) == true || Bool(meta?["optimistic"]) == true
                || Truthy(meta?["queuedPreview"]))
                continue;
            var seq = Seq(message);
            var parts = message["parts"] as JsonArray ?? [];
            for (var partIndex = 0; partIndex < parts.Count; partIndex++)
            {
                if (parts[partIndex] is not JsonObject part) continue;
                var fallbackKey = $"{seq}:{partIndex}";
                var action = PartWebSearchAction(part, allParts);
                var outputItem = OutputItem(part);
                if (action is not null
                    && !(outputItem is JsonObject item && Text(item["type"]) == "web_search_tool_result"))
                {
                    var outputId = outputItem is JsonObject output ? IdText(output["id"]) : null;
                    if (!seen.Add(outputId ?? fallbackKey)) continue;
                    if (action.Type == "search")
                    {
                        var text = action.Query is { Length: > 0 } query
                            ? new JsonObject { ["key"] = "search", ["query"] = query }
                            : Phrase("webSearch");
                        steps.Add(Step(seq, partIndex, fallbackKey, outputId,
                            action.Error is not null ? "failed" : "done", text));
                    }
                    else if (action.Type == "open_page" && action.Url is { Length: > 0 } url)
                    {
                        steps.Add(Step(seq, partIndex, fallbackKey, outputId, "done",
                            new JsonObject { ["key"] = "openPage", ["site"] = Site(url) }));
                    }
                    continue;
                }
                if (part["functionCall"] is not JsonObject call) continue;
                var callId = CallId(call);
                var stepKey = callId ?? fallbackKey;
                if (!seen.Add(stepKey)) continue;
                JsonObject? receipt = callId is not null && responses.TryGetValue(callId, out var found) ? found : null;
                var state = receipt is not null
                    ? ResponseError(receipt) || CommandFailed(call, receipt) ? "failed" : "done"
                    : live ? "running" : "unfinished";
                steps.Add(Step(seq, partIndex, stepKey, callId, state, CallText(call)));
            }
        }
        return steps;
    }

    private static JsonObject Step(long seq, int partIndex, string key, string? id, string state, JsonObject text)
    {
        var step = new JsonObject
        {
            ["seq"] = seq,
            ["partIndex"] = partIndex,
            ["key"] = key,
            ["state"] = state,
            ["text"] = text,
        };
        if (id is not null) step["id"] = id;
        return step;
    }

    private static JsonObject Phrase(string key) => new() { ["key"] = key };

    private static string? CallId(JsonObject call) =>
        Text(call["id"]) is { Length: > 0 } id ? id : null;

    private static bool Bool(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var flag) ? flag : false;

    private static bool Truthy(JsonNode? node) => node switch
    {
        null => false,
        JsonObject or JsonArray => true,
        JsonValue value when value.TryGetValue<bool>(out var flag) => flag,
        JsonValue value when value.TryGetValue<string>(out var text) => text.Length > 0,
        JsonValue => Number(node) is double number ? number != 0 && !double.IsNaN(number) : true,
        _ => true,
    };

    private static JsonObject Record(JsonNode? value)
    {
        var current = value;
        for (var depth = 0; depth < 16; depth++)
        {
            if (current is JsonObject obj) return obj;
            if (current is JsonValue json && json.TryGetValue<string>(out var text))
            {
                try
                {
                    current = JsonNode.Parse(text);
                    continue;
                }
                catch (JsonException)
                {
                    return new JsonObject();
                }
            }
            break;
        }
        return new JsonObject();
    }

    private static string Normalize(JsonNode? value)
    {
        if (Text(value) is not string text) return "";
        return Whitespace.Replace(text, " ").Trim();
    }

    private static string? CleanString(JsonNode? value)
    {
        if (Text(value) is not string text) return null;
        var trimmed = text.Trim();
        return trimmed.Length > 0 ? trimmed : null;
    }

    private static string? IdText(JsonNode? value)
    {
        if (value is not JsonValue json) return null;
        if (json.TryGetValue<string>(out var text)) return text.Length > 0 ? text : null;
        if (json.TryGetValue<long>(out var integer))
            return integer != 0 ? integer.ToString(CultureInfo.InvariantCulture) : null;
        if (json.TryGetValue<double>(out var number))
            return double.IsFinite(number) && number != 0 ? number.ToString("R", CultureInfo.InvariantCulture) : null;
        if (json.TryGetValue<bool>(out var flag)) return flag ? "true" : null;
        return null;
    }

    private static string FileName(JsonNode? value)
    {
        var text = Normalize(value);
        if (text.Length == 0) return "";
        var trimmed = TrailingSlashes.Replace(text, "");
        var slash = trimmed.LastIndexOfAny(new[] { '/', '\\' });
        return slash >= 0 ? trimmed[(slash + 1)..] : trimmed;
    }

    private static string PatchFile(JsonNode? patch)
    {
        if (Text(patch) is not string source) return "";
        var match = PatchFileLine.Match(source);
        return match.Success ? FileName(JsonValue.Create(match.Groups[1].Value)) : "";
    }

    private static JsonNode? Coalesce(JsonObject args, string first, string second) =>
        args.TryGetPropertyValue(first, out var value) && value is not null ? value : args[second];

    // The call's own caption: a ctl summary unless the concrete target states one itself
    // (Node exec / builtin run_script), otherwise its tool summary or wait reason.
    private static string? StatedSummary(JsonObject call)
    {
        if (CtlSummary(call) is { } caption) return caption;
        var target = RunTarget(call);
        var value = target.Own && target.Name == "wait" ? target.Args["reason"] : target.Args["summary"];
        return Text(value) is string text && !string.IsNullOrWhiteSpace(text) ? text : null;
    }

    private static string? CtlSummary(JsonObject call)
    {
        if (Text(call["name"]) != "ctl") return null;
        var args = Record(call["args"]);
        var summary = Text(args["summary"]);
        if (string.IsNullOrWhiteSpace(summary)) return null;
        if (CtlParser.Describe(args) is { } described)
        {
            var own = described.Source == "node" && described.Name == "exec"
                || described.Source == "builtin" && described.Name == "run_script";
            if (own && Text(described.Args["summary"]) is string targetSummary
                && !string.IsNullOrWhiteSpace(targetSummary))
                return null;
        }
        return summary;
    }

    // ctlCall.ts ctlAsUnified: a ctl command naming a capability becomes the unified call shape.
    private static JsonObject CtlUnified(JsonObject call)
    {
        if (Text(call["name"]) != "ctl") return call;
        var described = CtlParser.Describe(Record(call["args"]));
        if (described is null) return call;
        var descriptor = new JsonObject
        {
            ["source"] = described.Source,
            ["name"] = described.Name,
            ["args"] = described.Args.DeepClone(),
        };
        if (described.Server is not null) descriptor["server"] = described.Server;
        if (described.Node is not null) descriptor["nodeId"] = described.Node;
        return new JsonObject { ["name"] = "call_tool", ["args"] = descriptor };
    }

    // toolCardTitles.ts runTarget: the concrete tool and whether its own summary/reason applies.
    private static (string Name, JsonObject Args, bool Own) RunTarget(JsonObject call)
    {
        var unified = CtlUnified(call);
        var unifiedName = Text(unified["name"]) ?? "";
        if (unifiedName != "call_tool")
            return (unifiedName, Record(unified["args"]), OwnSources.ContainsKey(unifiedName));
        var descriptor = Record(unified["args"]);
        var target = ToolActivityTarget(unified);
        if (target.Unchanged) return (unifiedName, descriptor, false);
        var toolId = Text(descriptor["toolId"])?.Trim() ?? "";
        var colon = toolId.IndexOf(':');
        var source = colon > 0 ? toolId[..colon] : (Text(descriptor["source"]) ?? "").Trim();
        var own = OwnSources.TryGetValue(target.Name, out var expected) && expected == source;
        return (target.Name, target.Args, own);
    }

    // packages/shared/src/toolActivity.ts toolActivityTarget: the displayed tool and its arguments.
    private static (string Name, JsonObject Args, bool Unchanged) ToolActivityTarget(JsonObject call)
    {
        var callName = Text(call["name"]) ?? "";
        var args = Record(call["args"]);
        if (callName != "call_tool") return (callName, args, true);
        var id = Text(args["toolId"]) is string toolId ? toolId : "";
        var separator = id.StartsWith("builtin:", StringComparison.Ordinal) ? id.IndexOf(':')
            : id.StartsWith("mcp:", StringComparison.Ordinal) ? id.IndexOf('/')
            : id.LastIndexOf('/');
        var name = separator >= 0 ? id[(separator + 1)..] : (Text(args["name"]) ?? "");
        if (string.IsNullOrWhiteSpace(name)) return (callName, args, true);
        JsonNode? inner = args["args"];
        if (!Truthy(inner) && Text(args["argsJson"]) is string json)
        {
            try { inner = JsonNode.Parse(json); }
            catch (JsonException) { inner = null; }
        }
        return (name, inner as JsonObject ?? new JsonObject(), false);
    }

    private static JsonObject CallText(JsonObject call)
    {
        if (StatedSummary(call) is { } stated)
            return new JsonObject { ["summary"] = Normalize(JsonValue.Create(stated)) };
        var target = ToolActivityTarget(CtlUnified(call));
        var name = LastSegment(target.Name);
        var args = target.Args;
        if (name == "read")
        {
            var file = FileName(Coalesce(args, "filePath", "path"));
            return file.Length > 0
                ? new JsonObject { ["key"] = "read", ["name"] = file }
                : Phrase("readFile");
        }
        if (Change.Contains(name))
        {
            var file = name == "apply_patch"
                ? PatchFile(Coalesce(args, "patch", "apply_patch"))
                : FileName(Coalesce(args, "filePath", "path"));
            return file.Length > 0
                ? new JsonObject { ["key"] = "change", ["name"] = file }
                : Phrase("changeFiles");
        }
        if (Command.Contains(name)) return Phrase("command");
        if (name == "ask_user") return Phrase("question");
        if (name == "wait") return Phrase("wait");
        if (name == "task" && Text(args["action"]) == "complete") return Phrase("handBack");
        if (name == "task" && Text(args["action"]) == "update") return Phrase("progressNote");
        if (name == "send_to_session") return Phrase("message");
        if (Background.Contains(name)) return Phrase("background");
        if (name == "generate_image") return Phrase("image");
        return Phrase("other");
    }

    private static string LastSegment(string name)
    {
        var last = name.Split(new[] { '.', ':', '/' }).LastOrDefault();
        return string.IsNullOrEmpty(last) ? name : last;
    }

    private static bool ResponseError(JsonObject response)
    {
        if (response["response"] is not JsonObject body) return false;
        return body.TryGetPropertyValue("error", out var error) && error is not null;
    }

    private static bool CommandFailed(JsonObject call, JsonObject response)
    {
        if (ToolActivityTarget(CtlUnified(call)).Name != "exec") return false;
        var output = "";
        if (response["response"] is JsonObject body && Text(body["output"]) is string value) output = value;
        var matches = ExitCodeLine.Matches(output);
        return matches.Count > 0 && matches[^1].Groups[1].Value != "0";
    }

    private static JsonNode? OutputItem(JsonObject part)
    {
        var provider = part["providerMeta"] as JsonObject;
        if ((provider?["openaiResponses"] as JsonObject)?["outputItem"] is { } outputItem) return outputItem;
        foreach (var block in AnthropicBlocks(part))
            if (Text(block["type"]) is "server_tool_use" or "web_search_tool_result") return block;
        return null;
    }

    private static IEnumerable<JsonObject> AnthropicBlocks(JsonObject part)
    {
        if ((part["providerMeta"] as JsonObject)?["anthropic"] is not JsonObject anthropic
            || anthropic["contentBlocks"] is not JsonArray blocks)
            yield break;
        foreach (var node in blocks)
            if (node is JsonObject block) yield return block;
    }

    // webSearchAction.ts getPartWebSearchAction: a deferred result pairs with the Anthropic
    // server_tool_use anywhere in the supplied messages, even in a later message.
    private static SearchAction? PartWebSearchAction(JsonObject part, IReadOnlyList<JsonObject> allParts)
    {
        var block = OutputItem(part);
        if (block is JsonObject result && Text(result["type"]) == "web_search_tool_result"
            && allParts.Any(candidate => AnthropicBlocks(candidate).Any(call =>
                Text(call["type"]) == "server_tool_use" && Text(call["name"]) == "web_search"
                && SameId(call["id"], result["tool_use_id"]))))
            return null;
        return WebSearchAction(block, allParts);
    }

    private static SearchAction? WebSearchAction(JsonNode? block, IReadOnlyList<JsonObject> allParts)
    {
        if (block is not JsonObject item) return null;
        var type = Text(item["type"]);
        if (type == "web_search_tool_result")
        {
            var resultError = item["content"] is JsonObject resultContent
                && Text(resultContent["type"]) == "web_search_tool_result_error"
                ? CleanString(resultContent["error_code"]) : null;
            return new SearchAction("search_result", null, null, resultError);
        }
        if (type == "server_tool_use" && Text(item["name"]) == "web_search")
        {
            var input = item["input"] as JsonObject;
            var query = CleanString(input?["query"]);
            if (query is null) return null;
            JsonObject? result = null;
            foreach (var candidate in allParts)
            {
                if (result is not null) break;
                foreach (var call in AnthropicBlocks(candidate))
                    if (Text(call["type"]) == "web_search_tool_result" && SameId(call["tool_use_id"], item["id"]))
                    {
                        result = call;
                        break;
                    }
            }
            var error = result?["content"] is JsonObject content
                && Text(content["type"]) == "web_search_tool_result_error"
                ? CleanString(content["error_code"]) : null;
            return new SearchAction("search", query, null, error);
        }
        if (type != "web_search_call" || item["action"] is not JsonObject action) return null;
        var actionType = Text(action["type"]);
        if (actionType == "search")
        {
            var primary = CleanString(action["query"]);
            if (primary is null && action["queries"] is JsonArray queries)
                foreach (var node in queries)
                    if (CleanString(node) is { } candidate)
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

    private static bool SameId(JsonNode? left, JsonNode? right)
    {
        if (left is null || right is null) return left is null && right is null;
        if (Text(left) is string leftText) return Text(right) == leftText;
        if (Number(left) is double leftNumber && Number(right) is double rightNumber) return leftNumber == rightNumber;
        return JsonNode.DeepEquals(left, right);
    }

    private static string? SafeWebSearchUrl(JsonNode? node)
    {
        if (Text(node) is not string raw) return null;
        var url = raw.Trim();
        if (!HttpUrl.IsMatch(url) || UnsafeUrlChars.IsMatch(url)) return null;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed)) return null;
        return parsed.Scheme is "http" or "https"
            && !string.IsNullOrEmpty(parsed.Host) && parsed.UserInfo.Length == 0 ? url : null;
    }

    private static string Site(string url)
    {
        if (Uri.TryCreate(url, UriKind.Absolute, out var parsed) && parsed.Authority.Length > 0)
            return parsed.Authority;
        return url;
    }
}
