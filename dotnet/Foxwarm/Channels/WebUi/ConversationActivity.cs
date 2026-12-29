using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

// Conversation Activity facts and Session communication projection, ported from
// conversationActivity.ts and sessionCommunications.ts. Call and outcome deduplication is
// scoped to the logical request/batch, so an ID reused by a later batch counts separately.
internal sealed partial class ConversationActivity
{
    private const double MaxSafeInteger = 9_007_199_254_740_991d;
    private const string FoxwarmMessageTag = "foxwarm-message";
    private const string FoxwarmSystemTag = "foxwarm-system";

    // IDs can recur in later requests. A receipt belongs to the most recent invocation
    // of its ID; that invocation also supplies legacy delivery arguments.
    private readonly record struct Invocation(string? Request, long Sequence, string Id);
    private readonly Dictionary<JsonObject, (Invocation Key, JsonObject Call)> receipts = [];
    internal readonly Dictionary<JsonObject, JsonObject> QuestionResults = [];
    private readonly HashSet<Invocation> calls = [];
    private readonly HashSet<Invocation> outcomes = [];
    private readonly HashSet<Invocation> hostedCalls = [];

    private static Invocation Key(JsonObject message, string id) =>
        Text(message["__meta"]?["llmRequestId"]) is { Length: > 0 } request
            ? new(request, 0, id) : new(null, Seq(message), id);

    private sealed class Counts
    {
        internal bool RequestFailed;
        internal long Called;
        internal long Created;
        internal long Sent;
        internal long Received;
    }

    internal sealed record FoxwarmTag(string TagName, bool Closing, IReadOnlyDictionary<string, string> Attributes);

    internal ConversationActivity(IReadOnlyList<JsonObject> history)
    {
        var latest = new Dictionary<string, (Invocation, JsonObject)>(StringComparer.Ordinal);
        foreach (var message in history)
        foreach (var part in Parts(message))
        {
            if (part["functionCall"] is JsonObject call && CallId(call) is { } id)
                latest[id] = (Key(message, id), call);
            if (part["functionResponse"] is JsonObject response && ToolUseId(response) is { } receiptId
                && latest.TryGetValue(receiptId, out var pair))
            {
                receipts[response] = pair;
                if (response["response"] is JsonObject body && Question(pair.Item2))
                {
                    var result = new JsonObject();
                    if (Text(body["questionId"]) is string questionId) result["questionId"] = questionId;
                    // A request for windows that needed no answer: "off" or "all".
                    if (Text(body["mode"]) is string mode) result["mode"] = mode;
                    if (body["error"] is not null) result["error"] = true;
                    QuestionResults[pair.Item2] = result;
                }
            }
        }
    }

    // Match the WebUI's complete metadata line (including spaced attributes, closing
    // tags and the five named escapes). ParseWrapper reads leading transport wrappers:
    // it accepts inline bodies, spans lines and decodes arbitrary HTML entities. Using
    // that looser boundary here would count quoted wrapper-like text as deliveries.
    internal static FoxwarmTag? ParseFoxwarmMetadataLine(string text)
    {
        var firstLine = text.IndexOf('\n') is var end && end > 0 ? text[..end] : text;
        var match = FoxwarmTagLine().Match(firstLine);
        if (!match.Success)
            return null;
        var attrs = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (Match attr in FoxwarmAttribute().Matches(match.Groups[2].Value))
            attrs[attr.Groups[1].Value] = attr.Groups[2].Value
                .Replace("&quot;", "\"", StringComparison.Ordinal)
                .Replace("&apos;", "'", StringComparison.Ordinal)
                .Replace("&lt;", "<", StringComparison.Ordinal)
                .Replace("&gt;", ">", StringComparison.Ordinal)
                .Replace("&amp;", "&", StringComparison.Ordinal);
        return new FoxwarmTag(
            "foxwarm-" + match.Groups[1].Value.ToLowerInvariant(),
            ClosingTag().IsMatch(firstLine),
            attrs
        );
    }


    // sessionCommunications.ts receivedSessionCommunication: only the trusted single outer
    // foxwarm-message system part of an input, beside a Session tag/opening boundary.
    internal static JsonObject? ReceivedSessionCommunication(JsonObject message)
    {
        if (Text(message["role"]) != "user" || message["parts"] is not JsonArray parts || parts.Count == 0)
            return null;
        foreach (var node in parts)
            if (node is not JsonObject part || Text(part["system"]) is not string)
                return null;
        JsonObject? envelope = null;
        var envelopes = 0;
        foreach (var node in parts)
        {
            var part = (JsonObject)node!;
            if (((string)Text(part["system"])!).TrimStart().StartsWith("<foxwarm-message", StringComparison.Ordinal))
            {
                envelope = part;
                envelopes++;
            }
        }
        if (envelopes != 1 || envelope is null)
            return null;
        foreach (var node in parts)
        {
            var part = (JsonObject)node!;
            if (!ReferenceEquals(part, envelope) && !IsSessionOpeningTag((string)Text(part["system"])!))
                return null;
        }
        var source = ((string)Text(envelope["system"])!).TrimStart();
        var newline = source.IndexOf('\n');
        if (newline < 0)
            return null;
        var firstEnd = newline > 0 && source[newline - 1] == '\r' ? newline - 1 : newline;
        var opening = ParseFoxwarmMetadataLine(source[..firstEnd].Trim());
        if (opening is null || opening.TagName != FoxwarmMessageTag || opening.Closing)
            return null;
        var attrs = opening.Attributes;
        var body = WrapperClose().Replace(LeadingNewline().Replace(source[firstEnd..], "", 1), "");
        var peer = Attr(attrs, "sourceSessionId")?.Trim() ?? "";
        var type = Attr(attrs, "type");
        if (type == "inter-agent")
            return peer.Length > 0
                ? new JsonObject
                {
                    ["key"] = "received",
                    ["direction"] = "received",
                    ["peerSessionId"] = peer,
                    ["message"] = body,
                }
                : null;
        var taskId = Attr(attrs, "taskId");
        var taskEvent = Attr(attrs, "event");
        if (type != "task" || string.IsNullOrEmpty(taskId) || string.IsNullOrEmpty(taskEvent))
            return null;
        var user = peer.Length == 0 && Attr(attrs, "sourceKind") == "user";
        if (peer.Length == 0 && !user)
            return null;
        var recipient = TaskRecipient(attrs);
        if (recipient is null)
            return null;
        var task = new JsonObject
        {
            ["taskId"] = taskId,
            ["event"] = taskEvent,
            ["recipient"] = recipient,
        };
        if (!IsTaskCommunication(task))
            return null;
        var result = new JsonObject
        {
            ["key"] = "received",
            ["direction"] = "received",
            ["peerSessionId"] = peer,
            ["message"] = body,
            ["task"] = task,
        };
        if (user)
            result["origin"] = "user";
        return result;
    }

    private static string? TaskRecipient(IReadOnlyDictionary<string, string> attrs)
    {
        if (attrs.TryGetValue("recipient", out var explicitRole)
            && explicitRole is "owner" or "previous-owner" or "creator")
            return explicitRole;
        attrs.TryGetValue("event", out var taskEvent);
        return taskEvent switch
        {
            "assigned" or "note" => "owner",
            "completed" => "creator",
            "released" => "previous-owner",
            "transferred" => attrs.TryGetValue("sourceKind", out var sourceKind) && sourceKind == "user"
                ? null
                : attrs.TryGetValue("hint", out var hint)
                    && hint.StartsWith("Task assignment from Foxwarm", StringComparison.Ordinal)
                    ? "owner"
                    : "previous-owner",
            _ => null,
        };
    }

    private static bool IsTaskCommunication(JsonObject? task) =>
        task is null
        || (Text(task["recipient"]) != "previous-owner"
            && Text(task["event"]) is "assigned" or "transferred" or "note" or "completed" or "cancelled");

    private static bool IsSessionOpeningTag(string text)
    {
        var trimmed = text.Trim();
        if (trimmed.Contains('\r') || trimmed.Contains('\n')
            || !trimmed.EndsWith("/>", StringComparison.Ordinal))
            return false;
        var tag = ParseFoxwarmMetadataLine(trimmed);
        if (tag is null || tag.TagName != FoxwarmSystemTag || tag.Closing)
            return false;
        var kind = Attr(tag.Attributes, "kind");
        return kind == "session"
            || kind == "session-boundary"
                && Attr(tag.Attributes, "event") is "new-child" or "history-inherited" or "user-child-created";
    }

    private static string? Attr(IReadOnlyDictionary<string, string> attrs, string key) =>
        attrs.TryGetValue(key, out var value) ? value : null;

    // sessionCommunications.ts projectSessionCommunications for one message. Repeats no
    // received/outgoing duplication; legacy receipts pair with the nearest preceding call.
    internal List<JsonObject> Communications(JsonObject message)
    {
        var result = new List<JsonObject>();
        if (ReceivedSessionCommunication(message) is { } received)
        {
            result.Add(received);
            return result;
        }
        if (Text(message["role"]) == "model")
            return result;
        var deliveries = new List<JsonObject>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        if (Text(message["role"]) == "user"
            && (message["__meta"] as JsonObject)?["sessionMessages"] is JsonArray background)
        {
            for (var index = 0; index < background.Count; index++)
                AddDelivery(deliveries, seen, background[index], $"background-{index}", "background");
        }
        if (message["parts"] is JsonArray parts)
        {
            for (var index = 0; index < parts.Count; index++)
            {
                if (parts[index] is not JsonObject part || part["functionResponse"] is not JsonObject response)
                    continue;
                var responseId = ToolUseId(response);
                var fallbackId = responseId ?? $"part-{index}";
                var meta = response["__meta"] as JsonObject;
                if (meta?["sessionMessages"] is JsonArray sessionMessages)
                    foreach (var item in sessionMessages)
                        AddDelivery(deliveries, seen, item, fallbackId);
                if (meta?["toolScriptSubCalls"] is JsonArray subCalls)
                {
                    foreach (var node in subCalls)
                    {
                        if (node is not JsonObject subCall)
                            continue;
                        var responseLabel = TemplateProperty(response, "tool_use_id");
                        var subLabel = TemplateProperty(subCall, "id");
                        if (subCall["sessionMessages"] is JsonArray list)
                        {
                            for (var subIndex = 0; subIndex < list.Count; subIndex++)
                                AddDelivery(deliveries, seen, list[subIndex], $"{responseLabel}:{subLabel}:{subIndex}");
                        }
                        else if (Text(subCall["status"]) == "completed" && subCall["sessionMessage"] is not null)
                        {
                            AddDelivery(deliveries, seen, subCall["sessionMessage"], $"{responseLabel}:{subLabel}");
                        }
                    }
                }
                var call = receipts.GetValueOrDefault(response).Call;
                var args = call is null ? null : SendArguments(call);
                var bounded = deliveries.Find(item =>
                    Text(item["key"]) == fallbackId && IsTrue(item["truncated"]));
                if (bounded is not null && Text(args?["message"]) is string argsMessage)
                {
                    bounded["message"] = argsMessage;
                    bounded.Remove("truncated");
                }
                var responseBody = response["response"];
                if (responseBody is not null
                    && Property(responseBody, "error") is null
                    && !IsTrue(Property(responseBody, "canceled"))
                    && args is not null
                    && Text(args["sessionId"]) is string sessionId
                    && Text(args["message"]) is string sentText
                    && !seen.Contains(fallbackId))
                {
                    AddDelivery(
                        deliveries,
                        seen,
                        new JsonObject { ["targetSessionId"] = sessionId, ["message"] = sentText },
                        fallbackId
                    );
                }
            }
        }
        if (deliveries.Count > 0)
            result.AddRange(deliveries);
        return result;
    }


    private static void AddDelivery(
        List<JsonObject> deliveries,
        HashSet<string> seen,
        JsonNode? value,
        string fallbackKey,
        string? origin = null
    )
    {
        if (value is not JsonObject item)
            return;
        var target = Text(item["targetSessionId"]);
        if (target is null || target.Length == 0 || target.Length > 512)
            return;
        if (Text(item["message"]) is not string message)
            return;
        JsonObject? task = null;
        if (item.TryGetPropertyValue("task", out var taskNode))
        {
            task = ParseTaskRecord(taskNode);
            if (task is null)
                return;
        }
        var key = Text(item["id"]) is string id ? id : fallbackKey;
        if (!seen.Add(key))
            return;
        if (!IsTaskCommunication(task))
            return;
        var communication = new JsonObject
        {
            ["key"] = key,
            ["direction"] = "sent",
            ["peerSessionId"] = target,
            ["message"] = message,
        };
        if (IsTrue(item["truncated"]))
            communication["truncated"] = true;
        if (task is not null)
            communication["task"] = task;
        if (!string.IsNullOrEmpty(origin))
            communication["origin"] = origin;
        deliveries.Add(communication);
    }

    private static JsonObject? ParseTaskRecord(JsonNode? value)
    {
        if (value is not JsonObject item)
            return null;
        var taskId = Text(item["taskId"]);
        var taskEvent = Text(item["event"]);
        var recipient = Text(item["recipient"]);
        if (taskId is null || taskEvent is null || recipient is not ("owner" or "previous-owner" or "creator"))
            return null;
        var task = new JsonObject
        {
            ["taskId"] = taskId,
            ["event"] = taskEvent,
            ["recipient"] = recipient,
        };
        if (Text(item["title"]) is string title)
            task["title"] = title;
        return task;
    }

    private static JsonObject? SendArguments(JsonObject original)
    {
        if (original["argsParseError"] is not null)
            return null;
        var (name, rawArgs) = CtlAsUnified(original);
        if (name is "send_to_session" or "functions.send_to_session")
            return rawArgs as JsonObject;
        if (name == "call_tool")
        {
            var target = Target(original);
            var descriptor = ArgumentObject(rawArgs);
            if (target.Source == "builtin" && target.Name == "send_to_session"
                && descriptor?["args"] is JsonObject args)
                return args;
        }
        return null;
    }

    // ctlAsUnified in ctlCall.ts: ctl names a concrete capability in the former call_tool shape.
    internal static (string? Name, JsonNode? Args) CtlAsUnified(JsonObject call)
    {
        var name = Text(call["name"]);
        var rawArgs = call["args"];
        if (name != "ctl")
            return (name, rawArgs);
        var args = ArgumentObject(rawArgs);
        if (args is null)
            return (name, rawArgs);
        var described = Foxwarm.Tools.CtlParser.Describe(args);
        if (described is null)
            return (name, rawArgs);
        return (
            "call_tool",
            new JsonObject
            {
                ["source"] = described.Source,
                ["name"] = described.Name,
                ["args"] = described.Args.DeepClone(),
            }
        );
    }

    // The displayed tool target and real arguments, shared by activity facts, delivery
    // receipts and Simple-mode steps: a builtin/external target for direct calls, or the
    // unified descriptor's concrete tool (builtin:, mcp:, a path tool ID, or source/name).
    internal static (string? Source, string? Name, JsonObject? Args) Target(JsonObject original)
    {
        var (name, rawArgs) = CtlAsUnified(original);
        if (name != "call_tool")
            return ("builtin", name, ArgumentObject(rawArgs));
        var descriptor = ArgumentObject(rawArgs);
        var toolId = Text(descriptor?["toolId"]) is string id ? id : "";
        var separator = toolId.StartsWith("builtin:", StringComparison.Ordinal) ? toolId.IndexOf(':')
            : toolId.StartsWith("mcp:", StringComparison.Ordinal) ? toolId.IndexOf('/')
            : toolId.LastIndexOf('/');
        var targetName = separator >= 0 ? toolId[(separator + 1)..] : Text(descriptor?["name"]);
        if (string.IsNullOrWhiteSpace(targetName))
            targetName = null;
        var trimmedId = toolId.Trim();
        var colon = trimmedId.IndexOf(':');
        var source = colon > 0 ? trimmedId[..colon] : Text(descriptor?["source"])?.Trim();
        JsonNode? rawTargetArgs = null;
        if (descriptor is not null)
            rawTargetArgs = descriptor.TryGetPropertyValue("args", out var value) && value is not null
                ? value
                : descriptor["argsJson"];
        return (source, targetName, ArgumentObject(rawTargetArgs));
    }

    internal static JsonObject? ArgumentObject(JsonNode? value)
    {
        if (value is JsonObject obj)
            return obj;
        if (Text(value) is not string text)
            return null;
        try
        {
            return ArgumentObject(JsonNode.Parse(text));
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static string? CallId(JsonObject? call) => Text(call?["id"]) is { Length: > 0 } id ? id : null;
    private static string? ToolUseId(JsonObject response) => Text(response["tool_use_id"]) is { Length: > 0 } id ? id : null;
    private static JsonNode? Property(JsonNode? node, string name) => (node as JsonObject)?[name];
    private static string TemplateProperty(JsonObject obj, string key) => Text(obj[key]) ?? "undefined";
    private static bool IsTrue(JsonNode? node) => node is JsonValue value && value.TryGetValue<bool>(out var flag) && flag;

    private static long NumberFact(JsonNode? value)
    {
        if (Number(value) is not double number
            || !double.IsFinite(number)
            || number < 0
            || Math.Floor(number) != number)
            return 0;
        return number <= MaxSafeInteger ? (long)number : 0;
    }


    private static bool Committed(JsonObject message)
    {
        var meta = message["__meta"] as JsonObject;
        return !IsTrue(meta?["temporary"]) && !IsTrue(meta?["optimistic"]);
    }

    private static string SystemOrText(JsonObject part)
    {
        if (Text(part["system"]) is { Length: > 0 } system)
            return system;
        return Text(part["text"]) is { Length: > 0 } text ? text : "";
    }

    private static string? ActivityNodeSwitch(IReadOnlyList<JsonObject> messages)
    {
        var first = true;
        string? from = null;
        string? to = null;
        foreach (var message in messages)
        {
            foreach (var part in Parts(message))
            {
                if (part["functionResponse"] is not JsonObject response
                    || response["__meta"] is not JsonObject meta
                    || !meta.TryGetPropertyValue("placementBefore", out var beforeNode)
                    || beforeNode is null)
                    continue;
                if (first)
                {
                    from = Text((beforeNode as JsonObject)?["node"]);
                    first = false;
                }
                to = Text((meta["placementAfter"] as JsonObject)?["node"]);
            }
        }
        return !string.IsNullOrEmpty(to) && to != from ? to : null;
    }

    /// <summary>The timer or webhook a message comes from, directly or through its script.</summary>
    private static JsonObject? AutomationTrigger(JsonObject message)
    {
        var automation = message["__meta"]?["automation"] as JsonObject;
        foreach (var part in Parts(message))
        {
            JsonNode? raw = part.TryGetPropertyValue("system", out var system) && system is not null
                ? system
                : part["text"];
            if (Text(raw) is not string text || ParseFoxwarmMetadataLine(text) is not { Closing: false } tag)
                continue;
            string kind, id;
            string? shown = null;
            // The opening input also carries the Session's own framing before the message.
            if (automation is not null && tag.TagName == FoxwarmMessageTag && Attr(tag.Attributes, "type") == "toolscript")
                (kind, id) = (Text(automation["kind"]) ?? "", Text(automation["id"]) ?? "");
            else if (tag.TagName == FoxwarmMessageTag && Attr(tag.Attributes, "type") == "timer")
                (kind, id) = ("timer", Attr(tag.Attributes, "timerId") ?? "");
            else if (tag.TagName != FoxwarmMessageTag && Attr(tag.Attributes, "webhook") is { } webhook)
            {
                (kind, id) = ("webhook", webhook);
                // Its body is the service's payload; the event says what happened.
                shown = string.Join(" · ", new[] { Attr(tag.Attributes, "event"), Attr(tag.Attributes, "action") }
                    .Where(value => !string.IsNullOrEmpty(value)));
            }
            else
                continue;
            shown ??= Whitespace().Replace(TimerClose().Replace(string.Join("\n", text.Split('\n').Skip(1)), ""), " ").Trim();
            var trigger = new JsonObject { ["kind"] = kind, ["id"] = id, ["text"] = shown };
            // A one-time timer is gone once it has fired.
            if (Attr(tag.Attributes, "mode") == "once" || automation?["once"]?.GetValue<bool>() == true)
                trigger["once"] = true;
            return trigger;
        }
        return null;
    }

    internal static bool EndsTurn(JsonObject call)
    {
        if (Text(call["name"]) == "wait")
            return true;
        var action = Text(ArgumentObject(call["args"])?["currentSessionTurnAction"]);
        return action is "end_turn" or "wait";
    }

    private static JsonObject? ActivityTrigger(IReadOnlyList<JsonObject> messages)
    {
        JsonObject? starter = null;
        var open = false;
        var ending = new HashSet<string>(StringComparer.Ordinal);
        foreach (var message in messages)
        {
            var role = Text(message["role"]);
            if (role == "user")
            {
                if (!open)
                    starter = AutomationTrigger(message);
                open = true;
            }
            else if (role == "model")
            {
                if (!open)
                    starter = null;
                open = true;
                foreach (var part in Parts(message))
                    if (part["functionCall"] is JsonObject call && EndsTurn(call))
                        ending.Add(CallId(call) ?? Text(call["name"]) ?? "");
            }
            else
            {
                foreach (var part in Parts(message))
                {
                    if (part["functionResponse"] is not JsonObject response)
                        continue;
                    var idKey = ToolUseId(response) ?? "";
                    var name = Text(response["name"]);
                    if (ending.Contains(idKey) || name is not null && ending.Contains(name))
                        open = false;
                }
            }
        }
        return starter;
    }

    private static JsonObject? ActivityApprovalOutcomes(IReadOnlyList<JsonObject> messages)
    {
        long approved = 0;
        long rejected = 0;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var message in messages)
        {
            foreach (var part in Parts(message))
            {
                if (part["functionResponse"] is not JsonObject response
                    || response["__meta"] is not JsonObject meta
                    || meta["approval"] is not JsonObject approval)
                    continue;
                if (!seen.Add(ApprovalKey(approval)))
                    continue;
                var status = Text(approval["status"]);
                if (status == "approved")
                    approved++;
                else if (status == "rejected")
                    rejected++;
            }
        }
        return approved > 0 || rejected > 0
            ? new JsonObject
            {
                ["approved"] = JsonValue.Create(approved),
                ["rejected"] = JsonValue.Create(rejected),
            }
            : null;
    }

    private static string ApprovalKey(JsonObject approval)
    {
        if (!approval.TryGetPropertyValue("id", out var id))
            return "u";
        if (id is null)
            return "n";
        return Text(id) is string text ? "s:" + text : "j:" + id.ToJsonString();
    }

    // conversationActivity.ts buildConversationActivitySummary (ledger kept across activities).
    internal JsonObject Summary(IReadOnlyList<JsonObject> messages)
    {
        var counts = new Counts();
        for (var messageIndex = 0; messageIndex < messages.Count; messageIndex++)
        {
            var message = messages[messageIndex];
            var meta = message["__meta"] as JsonObject;
            if (!Committed(message) || IsTrue(meta?["queuedPreview"]))
                continue;
            if (Retry(message) && IsTrue((meta?["retry"] as JsonObject)?["final"]))
                counts.RequestFailed = true;
            if (Text(message["role"]) == "user")
            {
                var communication = Parts(message).Any(part =>
                {
                    var tag = ParseFoxwarmMetadataLine(SystemOrText(part));
                    if (tag is null || tag.Closing)
                        return false;
                    var attrs = tag.Attributes;
                    var type = Attr(attrs, "type");
                    if (tag.TagName == FoxwarmMessageTag && type is "inter-agent" or "task" or "mcp")
                        return true;
                    if (tag.TagName != FoxwarmSystemTag || Attr(attrs, "kind") != "external-input")
                        return false;
                    var server = Attr(attrs, "server");
                    var endpoint = Attr(attrs, "endpoint");
                    var externalId = Attr(attrs, "externalId");
                    var contextId = Attr(attrs, "contextId");
                    return !string.IsNullOrEmpty(server) || !string.IsNullOrEmpty(endpoint)
                        || !string.IsNullOrEmpty(externalId) && !string.IsNullOrEmpty(contextId);
                });
                if (communication) counts.Received++;
                if (meta?["sessionMessages"] is JsonArray background) counts.Sent += background.Count;
            }
            foreach (var part in Parts(message))
            {
                if (HostedItem(part, message) is { } hosted && (Text(hosted["id"]) is not { Length: > 0 } hostedId
                    || hostedCalls.Add(Key(message, hostedId)))) counts.Called++;
                if (part["functionCall"] is JsonObject call && (CallId(call) is not { } id || calls.Add(Key(message, id))))
                    counts.Called++;
                if (part["functionResponse"] is JsonObject response) ProcessResponse(response, counts);
            }
        }
        var result = new JsonObject
        {
            ["requestFailed"] = JsonValue.Create(counts.RequestFailed),
            ["called"] = JsonValue.Create(counts.Called),
            ["created"] = JsonValue.Create(counts.Created),
            ["sent"] = JsonValue.Create(counts.Sent),
            ["received"] = JsonValue.Create(counts.Received),
        };
        if (ActivityNodeSwitch(messages) is { } node)
            result["switchedNode"] = node;
        if (ActivityTrigger(messages) is { } trigger)
            result["trigger"] = trigger;
        if (ActivityApprovalOutcomes(messages) is { } approvals)
            result["approvals"] = approvals;
        return result;
    }

    private void ProcessResponse(JsonObject response, Counts counts)
    {
        var pair = receipts.GetValueOrDefault(response);
        var call = pair.Call;
        if (ToolUseId(response) is { } id)
        {
            var key = call is not null ? pair.Key : new Invocation(null, 0, id);
            if (calls.Add(key)) counts.Called++;
            if (!outcomes.Add(key)) return;
        }

        var responseMeta = response["__meta"] as JsonObject;
        if (responseMeta?["toolScriptSubCalls"] is JsonArray subCalls)
        {
            foreach (var node in subCalls)
            {
                if (node is not JsonObject subCall)
                    continue;
                var list = subCall["sessionMessages"] as JsonArray;
                if (list is not null)
                    counts.Sent += list.Count;
                else if (Text(subCall["status"]) == "completed" && subCall["sessionMessage"] is not null)
                    counts.Sent++;
                var rawName = Text(subCall["name"]) ?? "";
                var subName = rawName.StartsWith("builtin:", StringComparison.Ordinal)
                    ? rawName["builtin:".Length..]
                    : rawName;
                if (Text(subCall["status"]) == "completed"
                    && subName == "create_child_session"
                    && list is not null
                    && list.Count > 0
                    && list[0] is JsonObject target
                    && Text(target["targetSessionId"]) is not null)
                    counts.Created++;
            }
        }

        var responseBody = response["response"];
        if (responseBody is JsonObject errorBody
            && errorBody.TryGetPropertyValue("error", out var errorNode)
            && errorNode is not null)
            return;

        string? source;
        string? name;
        JsonObject? args;
        if (call is not null)
        {
            var target = Target(call);
            source = target.Source;
            name = target.Name;
            args = target.Args;
        }
        else
        {
            source = "builtin";
            name = Text(response["name"]);
            args = null;
        }
        var sessionMessages = responseMeta?["sessionMessages"] as JsonArray;
        var recorded = sessionMessages is not null;
        if (recorded && source == "builtin"
            && (name == "task" || name == "create_child_session" || name == "send_to_session"))
        {
            counts.Sent += sessionMessages!.Count;
            if (name == "create_child_session"
                && IsChildSessionCreated(ResponseOutput(responseBody)))
                counts.Created++;
            return;
        }
        if (source != "builtin")
            return;
        var output = ResponseOutput(responseBody);
        JsonNode? sentNotifications = null;
        if (responseBody is JsonObject responseObject
            && responseObject.TryGetPropertyValue("sentNotifications", out var sentNode)
            && sentNode is not null)
            sentNotifications = sentNode;
        if (sentNotifications is null && name == "task")
            sentNotifications = ArgumentObject(output)?["sentNotifications"];
        if (name == "task")
            counts.Sent += NumberFact(sentNotifications);
        if (name == "create_child_session" && IsChildSessionCreated(output))
        {
            counts.Created++;
            if (Number(sentNotifications) is not null)
                counts.Sent += NumberFact(sentNotifications);
            else if (AssignmentSent(output)
                || ((Text(args?["currentSessionTurnAction"]) is "wait" or "end_turn"
                    || Text(args?["afterSend"]) is "wait" or "finish")
                    && InitialMessageSent().IsMatch(output)))
                counts.Sent++;
        }
        if (name == "send_to_session" && StartsWithBackticked(output, "Message sent to session `")
            || name == "send_to_channel" && StartsWithBackticked(output, "Message sent to channel target `"))
            counts.Sent++;
    }

    private static JsonObject? HostedItem(JsonObject part, JsonObject message)
    {
        var item = ConversationUsage.PartWebSearchOutputItem(part) as JsonObject;
        if (item is null || Text(item["type"]) == "web_search_tool_result")
            return null;
        return ConversationUsage.WebSearch(part, message) ? item : null;
    }



    private static string ResponseOutput(JsonNode? responseBody) =>
        responseBody is JsonObject body && Text(body["output"]) is string output ? output : "";

    private static bool IsChildSessionCreated(string output) =>
        StartsWithBackticked(output, "Child session created: `");

    private static bool StartsWithBackticked(string output, string prefix)
    {
        if (!output.StartsWith(prefix, StringComparison.Ordinal))
            return false;
        var close = output.IndexOf('`', prefix.Length);
        return close >= prefix.Length + 1;
    }

    private static bool AssignmentSent(string output) =>
        output.Contains(". Task assignment sent.", StringComparison.Ordinal)
        || output.Contains(". Task assignment sent with warning:", StringComparison.Ordinal);

    [GeneratedRegex(@"^\s*</?foxwarm-([a-zA-Z0-9_-]+)\b([^>]*)/?\s*>\s*$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex FoxwarmTagLine();

    [GeneratedRegex("([a-zA-Z_:][a-zA-Z0-9_.:-]*)\\s*=\\s*\"([^\"]*)\"",
        RegexOptions.CultureInvariant)]
    private static partial Regex FoxwarmAttribute();

    [GeneratedRegex(@"^\s*</", RegexOptions.CultureInvariant)]
    private static partial Regex ClosingTag();

    [GeneratedRegex(@"^\r?\n", RegexOptions.CultureInvariant)]
    private static partial Regex LeadingNewline();

    [GeneratedRegex(@"\r?\n?</foxwarm-message>\s*$", RegexOptions.CultureInvariant)]
    private static partial Regex WrapperClose();

    [GeneratedRegex(@"</foxwarm-message>\s*$", RegexOptions.CultureInvariant)]
    private static partial Regex TimerClose();

    [GeneratedRegex(@"\s+", RegexOptions.CultureInvariant)]
    private static partial Regex Whitespace();

    [GeneratedRegex(@"\. Initial message sent\.$", RegexOptions.CultureInvariant)]
    private static partial Regex InitialMessageSent();
}
