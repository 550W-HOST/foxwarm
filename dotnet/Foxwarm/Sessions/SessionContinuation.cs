using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Foxwarm.Sessions;

public sealed class SessionContinuationUnavailableException(
    string message = "Session has no interrupted turn to continue."
) : InvalidOperationException(message)
{
    public string Code => "SESSION_CONTINUATION_NOT_AVAILABLE";
}

// Direct translation of sessionContinuation.ts; availability is history-derived, never an effect retry ledger.
public static class SessionContinuation
{
    private static JsonElement Property(JsonElement node, string key) =>
        node.ValueKind == JsonValueKind.Object && node.TryGetProperty(key, out var value)
            ? value
            : default;

    private static bool Truthy(JsonElement node) =>
        node.ValueKind switch
        {
            JsonValueKind.Undefined or JsonValueKind.Null or JsonValueKind.False => false,
            JsonValueKind.String => node.GetString()!.Length > 0,
            JsonValueKind.Number => node.GetDouble() != 0 && !double.IsNaN(node.GetDouble()),
            _ => true,
        };

    private static string? Text(JsonElement value) =>
        value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static bool Flag(JsonElement value, bool expected) =>
        value.ValueKind == (expected ? JsonValueKind.True : JsonValueKind.False);

    private static bool Meaningful(JsonElement node) =>
        Text(node) is string text && SessionGoal.Trim(text).Length > 0;

    private static JsonElement[] Parts(JsonElement message)
    {
        var parts = Property(message, "parts");
        return parts.ValueKind == JsonValueKind.Array
            ? parts.EnumerateArray().Where(part => part.ValueKind == JsonValueKind.Object).ToArray()
            : [];
    }

    private static bool Retry(JsonElement message) =>
        Text(Property(Property(message, "__meta"), "noticeType")) == "llm-retry";

    internal static bool CompactText(JsonElement value) =>
        Text(value) is { } text && CompactText(text);

    internal static bool CompactText(JsonNode? value) =>
        SessionWait.Text(value) is { } text && CompactText(text);

    private static bool CompactText(string text)
    {
        text = SessionGoal.Trim(text);
        return Regex.IsMatch(text, "^<foxwarm-system\\b[^>]*\\/>$", RegexOptions.ECMAScript)
            && Regex.IsMatch(
                text,
                "\\bkind=(?:\"session-boundary\"|'session-boundary')",
                RegexOptions.ECMAScript
            )
            && Regex.IsMatch(
                text,
                "\\bevent=(?:\"compact-completed\"|'compact-completed')",
                RegexOptions.ECMAScript
            );
    }

    private static bool GoalText(JsonElement value)
    {
        if (Text(value) is not string text)
            return false;
        var match = Regex.Match(
            text,
            "^<foxwarm-system kind=\"goal-reminder\">\\n([\\s\\S]+)\\n</foxwarm-system>$"
        );
        return match.Success && SessionGoal.Trim(match.Groups[1].Value).Length > 0;
    }

    private static bool Compact(JsonElement message)
    {
        var parts = Parts(message);
        if (
            Text(Property(message, "role")) == "user"
            && Flag(Property(Property(message, "__meta"), "goalReminder"), true)
            && Text(Property(Property(message, "__meta"), "goalReminderKind"))
                == "compact-completion"
            && parts.Length == 2
            && parts[0].EnumerateObject().Count() == 1
            && CompactText(Property(parts[0], "system"))
            && parts[1].EnumerateObject().Count() == 1
            && GoalText(Property(parts[1], "system"))
        )
            return true;
        var meaningful = parts
            .Where(part =>
                Truthy(Property(part, "functionCall"))
                || Truthy(Property(part, "functionResponse"))
                || Meaningful(Property(part, "thinking"))
                || Meaningful(Property(part, "text"))
                || Meaningful(Property(part, "system"))
            )
            .ToArray();
        return meaningful.Length > 0
            && meaningful.All(part =>
                !Truthy(Property(part, "functionCall"))
                && !Truthy(Property(part, "functionResponse"))
                && !Meaningful(Property(part, "thinking"))
                && new[] { Property(part, "text"), Property(part, "system") }
                    .Where(Meaningful)
                    .All(CompactText)
            );
    }

    // The notice `/session fork` leaves in the Session it forked: the result of a user command,
    // told to the model for its next turn, not input waiting for a reply.
    private static readonly Regex ManualForkOpening = new(
        "^<foxwarm-system kind=\"session-event\" event=\"manual-fork-created\"[\\s>]",
        RegexOptions.ECMAScript
    );

    private static bool ManualForkNotice(JsonElement message) =>
        SystemOnlyUserText(message) is [var text]
        && ManualForkOpening.IsMatch(text)
        && text.EndsWith("</foxwarm-system>", StringComparison.Ordinal);

    // The turn ended normally with nothing to say and nobody waiting (SessionTurnResult.QuietEnd).
    private static bool QuietEnd(JsonElement message) =>
        Text(Property(message, "role")) == "model"
        && Flag(Property(Property(message, "__meta"), SessionTurnResult.QuietEnd), true);

    /// <summary>
    /// Whether a model row gave the input before it a reply in text. In the turn that is ending,
    /// text beside a call is only progress. In an earlier one it is the reply when that call ended
    /// the turn, as in "Started, I'll report back" beside a wait.
    /// </summary>
    internal static bool Answers(HistoryMessage message, bool earlierTurn) =>
        message.Role == "model" && message.IsModelVisible
        && (!IsIncomplete([message])
            || earlierTurn
                && Parts(message.Data).Any(part => Meaningful(Property(part, "text")))
                && Parts(message.Data).Select(part => Property(part, "functionCall"))
                    .Any(call => Text(Property(call, "name")) == "wait" || TerminalCall(call)));

    internal static bool EndedQuietly(HistoryMessage message) => QuietEnd(message.Data);

    private static bool Transparent(JsonElement message) =>
        Flag(Property(Property(message, "__meta"), "temporary"), true)
        || Flag(Property(Property(message, "__meta"), "optimistic"), true)
        || !Retry(message)
            && !QuietEnd(message)
            && (
                Flag(Property(message, "modelVisible"), false)
                || Compact(message)
                // Appended immediately before a provider request, or recording a finished user
                // command; the history before either decides.
                || TaskReminder.IsRow(message)
                || ManualForkNotice(message)
            );

    private static bool BareWait(JsonElement args)
    {
        if (args.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null)
            return true;
        if (args.ValueKind != JsonValueKind.Object)
            return false;
        return args.EnumerateObject()
            .All(pair =>
                pair.Name switch
                {
                    "reason" => Text(pair.Value) is not null,
                    "timeoutSeconds" => pair.Value.ValueKind == JsonValueKind.Number
                        && pair.Value.GetDouble() == 0,
                    "waitAllSessions" or "waitExecIds" => pair.Value.ValueKind
                        == JsonValueKind.Array
                        && pair.Value.GetArrayLength() == 0,
                    _ => false,
                }
            );
    }

    private static bool TerminalCall(JsonElement call)
    {
        var name = Text(Property(call, "name"));
        if (name == "wait")
            return Property(call, "args").ValueKind == JsonValueKind.Null
                ? false
                : BareWait(Property(call, "args"));
        if (name == "task")
            return Text(Property(Property(call, "args"), "currentSessionTurnAction")) == "end_turn";
        return name is "send_to_session" or "create_child_session"
            && (
                Text(Property(Property(call, "args"), "currentSessionTurnAction"))
                    is "wait"
                        or "end_turn"
                // Read-only history: calls persisted before the rename used afterSend.
                || Text(Property(Property(call, "args"), "afterSend")) is "wait" or "finish"
                || Flag(Property(Property(call, "args"), "waitAfterHandoff"), true)
                || Flag(Property(Property(call, "args"), "noFurtherAssistantReply"), true)
            );
    }

    private static bool TerminalTools(IReadOnlyList<HistoryMessage> messages, int last)
    {
        var batchIndex = -1;
        for (var index = last - 1; index >= 0; index--)
        {
            var message = messages[index].Data;
            if (Transparent(message) || Text(Property(message, "role")) == "tool")
                continue;
            if (
                Text(Property(message, "role")) != "model"
                || !Parts(message).Any(part => Truthy(Property(part, "functionCall")))
            )
                return false;
            batchIndex = index;
            break;
        }
        if (
            batchIndex < 0
            || Parts(messages[batchIndex].Data)
                .Any(part => Truthy(Property(part, "functionResponse")))
        )
            return false;
        var callNodes = Parts(messages[batchIndex].Data)
            .Select(part => Property(part, "functionCall"))
            .Where(Truthy)
            .ToArray();
        if (callNodes.Any(node => node.ValueKind != JsonValueKind.Object))
            return false;
        var calls = callNodes;
        var byId = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var call in calls)
        {
            var id = Text(Property(call, "id"));
            if (
                string.IsNullOrEmpty(id)
                || string.IsNullOrEmpty(Text(Property(call, "name")))
                || !byId.TryAdd(id, call)
            )
                return false;
        }
        var responses = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        for (var index = batchIndex + 1; index <= last; index++)
        {
            var message = messages[index].Data;
            if (Transparent(message))
                continue;
            var parts = Parts(message);
            if (
                Text(Property(message, "role")) != "tool"
                || parts.Any(part => Truthy(Property(part, "functionCall")))
            )
                return false;
            var responseNodes = parts
                .Select(part => Property(part, "functionResponse"))
                .Where(Truthy)
                .ToArray();
            if (responseNodes.Any(node => node.ValueKind != JsonValueKind.Object))
                return false;
            var row = responseNodes;
            if (row.Length == 0)
                return false;
            foreach (var response in row)
            {
                var id = Text(Property(response, "tool_use_id"));
                if (
                    string.IsNullOrEmpty(id)
                    || !byId.TryGetValue(id, out var call)
                    || Text(Property(response, "name")) != Text(Property(call, "name"))
                    || !responses.TryAdd(id, response)
                )
                    return false;
            }
        }
        return responses.Count == calls.Length
            && responses.Values.All(response =>
                Property(Property(response, "response"), "error").ValueKind
                    is JsonValueKind.Undefined
                        or JsonValueKind.Null
            )
            // A terminal candidate counts only if it actually ran: a call skipped by
            // __cancelTool or a sibling's __cancelAllToolsThisTurn has a canceled receipt.
            && byId.Any(pair =>
                TerminalCall(pair.Value)
                && !Flag(Property(Property(responses[pair.Key], "response"), "canceled"), true)
            );
    }

    // The marker alone, or (a model-created child) the marker and its note in one string.
    private static readonly Regex SessionOpeningMarker = new(
        "^<foxwarm-system kind=\"session-boundary\"[^>]*\\bevent=\"(?:new-child|history-inherited|user-child-created)\"[^>]*\\/>(?:\\n([\\s\\S]*))?$",
        RegexOptions.ECMAScript
    );

    private static string[]? SystemOnlyUserText(JsonElement message)
    {
        if (Text(Property(message, "role")) != "user")
            return null;
        var parts = Property(message, "parts");
        if (parts.ValueKind != JsonValueKind.Array || parts.GetArrayLength() == 0)
            return null;
        var texts = new List<string>();
        foreach (var part in parts.EnumerateArray())
        {
            if (
                part.ValueKind != JsonValueKind.Object
                || part.EnumerateObject().Count() != 1
                || Text(Property(part, "system")) is not string system
            )
                return null;
            texts.Add(system.Trim());
        }
        return texts.ToArray();
    }

    // Whether the history ends with a new Session's opening rows and nothing after them: the
    // session-boundary marker a child or fork starts with, followed only by the plain system note
    // explaining its origin. A Session the user just created or forked has no input waiting yet.
    // A fork a tool call created is different: its instructions are the inherited call, whose
    // child-side result sits right before the marker, so it still has a turn to run.
    private static bool EndsWithSessionOpening(IReadOnlyList<HistoryMessage> messages, int last)
    {
        for (var index = last; index >= 0; index--)
        {
            if (SystemOnlyUserText(messages[index].Data) is not { } texts)
                return false;
            var opening = texts.Length == 1 ? SessionOpeningMarker.Match(texts[0]) : null;
            if (opening is { Success: true })
                return !opening
                        .Groups[1]
                        .Value.TrimStart()
                        .StartsWith("<foxwarm-", StringComparison.Ordinal)
                    && (index == 0 || Text(Property(messages[index - 1].Data, "role")) != "tool");
            // Input, events and other wrapped rows are work for the model; only plain notes may follow the marker.
            if (texts.Any(text => text.StartsWith("<foxwarm-", StringComparison.Ordinal)))
                return false;
        }
        return false;
    }

    public static bool IsIncomplete(IReadOnlyList<JsonObject> messages) =>
        IsIncomplete(SessionHistory.FromJson(messages));

    public static bool IsIncomplete(IReadOnlyList<HistoryMessage> messages)
    {
        var index = messages.Count - 1;
        while (index >= 0 && Transparent(messages[index].Data))
            index--;
        if (index < 0)
            return false;
        var message = messages[index].Data;
        if (Retry(message))
            return true;
        var role = Text(Property(message, "role"));
        if (role == "user")
            return !EndsWithSessionOpening(messages, index);
        if (role == "tool")
            return !TerminalTools(messages, index);
        if (role != "model")
            return true;
        if (QuietEnd(message))
            return false;
        var parts = Parts(message);
        var calls = parts.Any(part => Truthy(Property(part, "functionCall")));
        var complete = Property(Property(Property(message, "__meta"), "llmSegment"), "complete");
        if (Flag(complete, false) || Flag(Property(Property(message, "__meta"), "runtimePartial"), true))
            return true;
        if (Flag(complete, true))
            return calls;
        return !parts.Any(part => Meaningful(Property(part, "text"))) || calls;
    }
}
