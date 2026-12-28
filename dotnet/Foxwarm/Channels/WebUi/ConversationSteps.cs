using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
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
                var outputItem = ConversationUsage.PartWebSearchOutputItem(part);
                var action = ConversationUsage.WebSearchAction(part, allParts);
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

    private static string Normalize(JsonNode? value)
    {
        if (Text(value) is not string text) return "";
        return Whitespace.Replace(text, " ").Trim();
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
        var summary = Text(ConversationActivity.ArgumentObject(call["args"])?["summary"]);
        if (string.IsNullOrWhiteSpace(summary)) return null;
        var target = ConversationActivity.Target(call);
        var own = target.Source == "node" && target.Name == "exec"
            || target.Source == "builtin" && target.Name == "run_script";
        if (own && Text(target.Args?["summary"]) is string targetSummary
            && !string.IsNullOrWhiteSpace(targetSummary))
            return null;
        return summary;
    }

    // toolCardTitles.ts runTarget: the concrete tool and whether its own summary/reason applies.
    private static (string Name, JsonObject Args, bool Own) RunTarget(JsonObject call)
    {
        var (unifiedName, _) = ConversationActivity.CtlAsUnified(call);
        var unified = unifiedName ?? "";
        var target = ConversationActivity.Target(call);
        if (unified != "call_tool")
            return (unified, target.Args ?? new JsonObject(), OwnSources.ContainsKey(unified));
        if (string.IsNullOrWhiteSpace(target.Name))
            return (unified, ConversationActivity.ArgumentObject(call["args"]) ?? new JsonObject(), false);
        var own = OwnSources.TryGetValue(target.Name, out var expected) && expected == target.Source;
        return (target.Name, target.Args ?? new JsonObject(), own);
    }

    private static JsonObject CallText(JsonObject call)
    {
        if (StatedSummary(call) is { } stated)
            return new JsonObject { ["summary"] = Normalize(JsonValue.Create(stated)) };
        var target = ConversationActivity.Target(call);
        var name = LastSegment(target.Name ?? "");
        var args = target.Args ?? new JsonObject();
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
        if (name is "ask_user" or "desktop_request_access") return Phrase("question");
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
        if (ConversationActivity.Target(call).Name != "exec") return false;
        var output = "";
        if (response["response"] is JsonObject body && Text(body["output"]) is string value) output = value;
        var matches = ExitCodeLine.Matches(output);
        return matches.Count > 0 && matches[^1].Groups[1].Value != "0";
    }

    private static string Site(string url)
    {
        if (Uri.TryCreate(url, UriKind.Absolute, out var parsed) && parsed.Authority.Length > 0)
            return parsed.Authority;
        return url;
    }
}
