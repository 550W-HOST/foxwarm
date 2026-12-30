using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

internal static class SessionBoundary
{
    // The "<" of anything that reads as a Foxwarm framing tag, in any letter case and spacing.
    private static readonly Regex FramingLookAlike = new(
        @"<(?=\s*/?\s*foxwarm-)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
    );

    /// <summary>
    /// Escapes the opening bracket of text that imitates a Foxwarm framing tag, such as
    /// <c>&lt;foxwarm-system&gt;</c> or <c>&lt;/foxwarm-message&gt;</c>, so external content
    /// cannot close its frame or forge framework metadata. Everything else is left as sent.
    /// </summary>
    internal static string NeutralizeFraming(string text) => FramingLookAlike.Replace(text, "&lt;");

    // Neutralizes the text of one external content part; other part kinds pass unchanged.
    private static JsonObject ExternalPart(JsonObject part)
    {
        var clone = (JsonObject)part.DeepClone();
        if (SessionWait.Text(clone["text"]) is { } text)
            clone["text"] = NeutralizeFraming(text);
        return clone;
    }

    /// <summary>
    /// Frames external input: the server-owned <paramref name="opening"/>
    /// <c>foxwarm-system kind="external-input"</c> tag, the external content with framing
    /// look-alikes neutralized, and the closing tag. Server-owned notices in
    /// <paramref name="content"/> are <c>system</c> parts and pass unchanged.
    /// </summary>
    internal static JsonObject[] ExternalInput(string opening, IEnumerable<JsonObject> content) =>
        [
            new JsonObject { ["system"] = opening },
            .. content.Select(ExternalPart),
            new JsonObject { ["system"] = "</foxwarm-system>" },
        ];

    internal static bool ApplyChildHandoff(JsonObject envelope, QueueItem item)
    {
        if (item.Type == QueueItemType.User)
        {
            envelope["childHandoffState"] = new JsonObject
            {
                ["boundary"] = "direct-user",
                ["resolved"] = true,
            };
            return true;
        }
        if (
            item.Type == QueueItemType.Intersession
            && item.SourceSessionRelation is "parent" or "other"
        )
        {
            envelope["childHandoffState"] = new JsonObject
            {
                ["boundary"] = "report-required",
                ["resolved"] = false,
            };
            return true;
        }
        return false;
    }

    internal static bool ResolveChildHandoff(JsonObject envelope)
    {
        if (
            envelope["childHandoffState"] is not JsonObject state
            || state["boundary"]?.GetValue<string>() != "report-required"
            || state["resolved"]?.GetValue<bool>() == true
        )
            return false;
        state["resolved"] = true;
        ResetChildReminders(state);
        return true;
    }

    /// <summary>Consecutive completion reminders allowed before the parent is told instead.</summary>
    internal const int MaxConsecutiveChildReminders = 2;

    private const string ChildReminderOpening =
        "<foxwarm-system kind=\"child-reminder\" event=\"missing-handoff\"";

    private const int ChildReplyExcerptLimit = 1200;

    internal static bool IsChildReminder(QueueItem item) =>
        item.Type == QueueItemType.Background
        && item.Parts is { Count: > 0 } parts
        && parts.Any(part =>
            SessionWait
                .Text(part["system"])
                ?.StartsWith(ChildReminderOpening, StringComparison.Ordinal) == true
        );

    /// <summary>
    /// Applies one consumed queue item to the boundary in queue order: user and peer input
    /// replace it, a completion reminder adds to the run of consecutive reminders, and any
    /// other input ends that run.
    /// </summary>
    internal static void ApplyConsumedInput(JsonObject envelope, QueueItem item)
    {
        if (ApplyChildHandoff(envelope, item))
            return;
        if (envelope["childHandoffState"] is not JsonObject state)
            return;
        if (IsChildReminder(item))
        {
            if (NeedsChildHandoff(envelope))
                state["consecutiveReminders"] = ConsecutiveChildReminders(envelope) + 1;
            return;
        }
        if (item.Message is not null || item.Parts is { Count: > 0 })
            ResetChildReminders(state);
    }

    /// <summary>A model reply that calls any tool ends the run of unanswered reminders.</summary>
    internal static void ApplyModelMessage(JsonObject envelope, JsonObject message)
    {
        if (
            envelope["childHandoffState"] is JsonObject state
            && SessionWait.Text(message["role"]) == "model"
            && SessionWait.Text(message["__meta"]?["thread"]) != "fast"
            && (message["parts"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Any(part => part["functionCall"] is not null)
        )
            ResetChildReminders(state);
    }

    internal static int ConsecutiveChildReminders(JsonObject envelope) =>
        envelope["childHandoffState"]?["consecutiveReminders"] is JsonValue value
        && value.TryGetValue<int>(out var count)
            ? count
            : 0;

    internal static bool ChildReminderCapNotified(JsonObject envelope) =>
        envelope["childHandoffState"]?["parentNotified"] is JsonValue value
        && value.TryGetValue<bool>(out var notified)
        && notified;

    /// <summary>Records that the parent was told about the current reminder run.</summary>
    internal static bool MarkChildReminderCapNotified(JsonObject envelope)
    {
        if (
            !NeedsChildHandoff(envelope)
            || ChildReminderCapNotified(envelope)
            || envelope["childHandoffState"] is not JsonObject state
        )
            return false;
        state["parentNotified"] = true;
        return true;
    }

    private static void ResetChildReminders(JsonObject state)
    {
        state.Remove("consecutiveReminders");
        state.Remove("parentNotified");
    }

    /// <summary>
    /// The event the parent receives when its child is no longer reminded. The excerpt is
    /// the child's own text, so framing look-alikes are neutralized.
    /// </summary>
    internal static string ChildReportMissing(string childSessionId, string lastReply)
    {
        var reply = lastReply.Trim();
        if (reply.Length > ChildReplyExcerptLimit)
        {
            var end = ChildReplyExcerptLimit;
            if (char.IsHighSurrogate(reply[end - 1]))
                end--;
            reply = reply[..end].TrimEnd() + " […]";
        }
        var excerpt =
            reply.Length == 0
                ? "Its last reply had no text."
                : "Its last reply:\n" + NeutralizeFraming(reply);
        return $"<foxwarm-system kind=\"event\" type=\"child-report-missing\" childSessionId=\"{Escape(childSessionId)}\">\n"
            + $"Child Session {Escape(childSessionId)} ended its turn twice after completion reminders without reporting to you, completing its Task or replying [NO_ACTION]. It won't be reminded again until it receives new input. Nothing was reported or completed on its behalf.\n"
            + excerpt
            + "\n</foxwarm-system>";
    }

    internal static bool NeedsChildHandoff(JsonObject envelope) =>
        envelope["childHandoffState"] is JsonObject state
        && state["boundary"]?.GetValue<string>() == "report-required"
        && state["resolved"]?.GetValue<bool>() != true;

    internal static bool IsNoAction(string? text) =>
        text is not null
        && SessionGoal.Trim(text) is { Length: > 0 } trimmed
        && (
            trimmed.Equals("NO_ACTION", StringComparison.Ordinal)
            || trimmed.StartsWith("[NO_ACTION]", StringComparison.Ordinal)
            || trimmed.EndsWith("[NO_ACTION]", StringComparison.Ordinal)
        );

    internal static string ChildReminder(string parentSessionId, bool externalRuntime = false)
    {
        var args =
            $"sessionId: `{Escape(parentSessionId)}`, message: \"...\", currentSessionTurnAction: \"{(externalRuntime ? "continue" : "end_turn")}\"";
        if (externalRuntime)
            return $"<foxwarm-system kind=\"child-reminder\" event=\"missing-handoff\" parentSessionId=\"{Escape(parentSessionId)}\">Reminder: check whether your work still needs a completion report. If your current work is tracked by a task, complete it with the task tool unless it is already complete; do not send a duplicate routine completion report. Otherwise, if you need to report completion to the parent session, call send_to_session({{{args}}}) now. Use currentSessionTurnAction: \"continue\" or omit it. After reporting, end your response. If you need a reply from the parent, send the question and end this response; the reply will arrive as new input. If no separate report or parent action is needed, say `[NO_ACTION]`.</foxwarm-system>";
        return $"<foxwarm-system kind=\"child-reminder\" event=\"missing-handoff\" parentSessionId=\"{Escape(parentSessionId)}\">Reminder: check whether your work still needs a completion report. If your current work is tracked by a task, complete it with the task tool unless it is already complete; do not send a duplicate routine completion report. Otherwise, if you need to report completion to the parent session, call send_to_session({{{args}}}) now. This reports so the Session becomes idle without a wait. Use currentSessionTurnAction: \"wait\" only when you genuinely require a later reply; do not add a separate wait call. If no separate report or parent action is needed, say `[NO_ACTION]`.</foxwarm-system>";
    }

    private static string Escape(string value) =>
        value
            .Replace("&", "&amp;", StringComparison.Ordinal)
            .Replace("\"", "&quot;", StringComparison.Ordinal)
            .Replace("<", "&lt;", StringComparison.Ordinal)
            .Replace(">", "&gt;", StringComparison.Ordinal);

    internal static IReadOnlyList<JsonObject> ChannelInput(
        IReadOnlyList<JsonObject> parts,
        string platform,
        TimeZoneInfo? zone = null,
        JsonObject? author = null,
        string? note = null,
        (string Session, long Seq)? notifiedBy = null
    )
    {
        var sender = "";
        if (author is not null)
        {
            var label = SessionWait.Text(author["displayName"])
                ?? (SessionWait.Text(author["fallback"]) == "admin" ? "Administrator" : "Guest");
            sender = $" sender=\"{Escape(label)}\"";
        }
        var hint = platform == "live"
            ? "direct user message via channel. To see the caller's camera or shared screen now, run `ctl live frame`."
            : "direct user message via channel";
        if (note is not null)
            hint += ". " + Escape(note);
        // The user wrote it, so it stays channel input; an answer belongs where they wrote it.
        var source = notifiedBy is { } from
            ? $" sourceSessionId=\"{Escape(from.Session)}\" sourceSeq=\"{from.Seq}\" replyTargetSessionId=\"{Escape(from.Session)}\" replyVia=\"send_to_session\""
            : "";
        var opening =
            $"<foxwarm-message type=\"channel\" channelType=\"{Escape(platform)}\"{sender}{source} time=\"{RuntimeTimeZone.Timestamp(zone)}\" hint=\"{hint}\">";
        if (parts.All(part => part.Count == 1 && SessionWait.Text(part["text"]) is not null))
            return
            [
                new JsonObject
                {
                    ["system"] =
                        opening
                        + "\n"
                        + string.Join("\n", parts.Select(part => part["text"]!.GetValue<string>()))
                        + "\n</foxwarm-message>",
                },
            ];
        return new[] { new JsonObject { ["system"] = opening } }
            .Concat(parts.Select(part => (JsonObject)part.DeepClone()))
            .Append(new JsonObject { ["system"] = "</foxwarm-message>" })
            .ToArray();
    }

    /// <summary>What <see cref="ChannelInput"/> framed: the parts inside the outer channel tag.</summary>
    internal static IEnumerable<JsonObject> ChannelBody(IReadOnlyList<JsonObject> parts)
    {
        const string close = "</foxwarm-message>";
        var rest = parts.SkipWhile(part => SessionWait.Text(part["system"])?
            .StartsWith("<foxwarm-message type=\"channel\"", StringComparison.Ordinal) != true).ToArray();
        if (rest.Length == 0)
            return [];
        var first = SessionWait.Text(rest[0]["system"])!;
        return first.IndexOf('\n') is var start and >= 0
            ? [new JsonObject { ["text"] = first[(start + 1)..^(close.Length + 1)] }]
            : rest.Skip(1).TakeWhile(part => SessionWait.Text(part["system"]) != close)
                .Select(part => (JsonObject)part.DeepClone());
    }

    private static JsonObject ChannelPart(JsonObject part)
    {
        var clone = ExternalPart(part);
        if (clone.Remove("channelMarkup", out var markup))
        {
            var caption = SessionWait.Text(clone["text"]);
            clone["text"] = (string.IsNullOrEmpty(caption) ? "" : caption + "\n\n") + markup!.GetValue<string>();
        }
        return clone;
    }

    internal static IReadOnlyList<JsonObject> ExternalChannelInput(
        IReadOnlyList<JsonObject> parts,
        Foxwarm.Channels.ExternalChannelContext source,
        bool sendOnly,
        TimeZoneInfo zone
    )
    {
        static string Attribute(string value) => LocalSessionTurnHost.EscapeFoxwarmAttribute(value);
        var time = RuntimeTimeZone.Timestamp(zone);
        // Channel senders are outside parties; their text must not forge framing.
        parts = parts.Select(ChannelPart).ToArray();
        var hint = sendOnly
            ? "direct user message via channel"
            : "direct user message via channel; This channel is in normal mode. Assistant text from this session is automatically delivered to this channel, so you do not need `ctl channel send` to reply here.";
        var opening =
            "<foxwarm-message type=\"channel\" channelInstanceId=\""
            + Attribute(source.Instance)
            + "\" channelType=\""
            + Attribute(source.Type)
            + "\" conversationId=\""
            + Attribute(source.Conversation)
            + "\" channelTargetId=\""
            + Attribute(source.Target)
            + "\""
            + (source.Username is null ? "" : " sender=\"" + Attribute(source.Username) + "\"")
            + " time=\""
            + Attribute(time)
            + "\" hint=\""
            + Attribute(hint)
            + "\">";
        var result = new List<JsonObject>();
        if (sendOnly)
        {
            var notice =
                "Channel is in send-only mode. If you need to reply, run `"
                + CtlCommandText.For(
                    "send_to_channel",
                    new JsonObject { ["channelTargetId"] = source.Target, ["message"] = "..." }
                )
                + "`.";
            result.Add(
                new JsonObject
                {
                    ["system"] =
                        "<foxwarm-system kind=\"channel-mode\" time=\""
                        + Attribute(time)
                        + "\" mode=\"send-only\" channelTargetId=\""
                        + Attribute(source.Target)
                        + "\" hint=\""
                        + Attribute(notice)
                        + "\" />",
                }
            );
        }
        if (parts.All(part => part.Count == 1 && SessionWait.Text(part["text"]) is not null))
            result.Add(
                new JsonObject
                {
                    ["system"] =
                        opening
                        + "\n"
                        + string.Join("\n", parts.Select(part => part["text"]!.GetValue<string>()))
                        + "\n</foxwarm-message>",
                }
            );
        else
        {
            result.Add(new JsonObject { ["system"] = opening });
            result.AddRange(parts);
            result.Add(new JsonObject { ["system"] = "</foxwarm-message>" });
        }
        return result;
    }

    internal static string SessionEvent(string type, string message, TimeZoneInfo zone) =>
        $"<foxwarm-message type=\"{Escape(type)}\" eventType=\"{Escape(type)}\" time=\"{RuntimeTimeZone.Timestamp(zone)}\" hint=\"{Escape(type)} session event\">\n{message}\n</foxwarm-message>";

    internal static string SystemEvent(string type, string hint, TimeZoneInfo zone) =>
        $"<foxwarm-system kind=\"event\" type=\"{Escape(type)}\" hint=\"{Escape(hint)}\" time=\"{RuntimeTimeZone.Timestamp(zone)}\" />";

    internal static string Identity(
        string parent,
        string current,
        bool inherited,
        string placement,
        TimeZoneInfo zone
    ) => Opening(inherited ? "history-inherited" : "new-child", parent, current, placement, zone);

    /// <summary>Opening marker for a fresh Session the user created under a parent.</summary>
    internal static string UserChildCreated(
        string parent,
        string current,
        string placement,
        TimeZoneInfo zone
    ) => Opening("user-child-created", parent, current, placement, zone);

    internal static string UserChildNotice(string parent) =>
        $"This session was created by the user as a child of session `{parent}`. The parent relationship organizes the session; it does not itself assign work or require a completion report. Follow the user's instructions in this session.";

    /// <summary>
    /// User-role opening of the first-run default Session. It precedes the prepared
    /// welcome so provider history starts with a user turn and the welcome reads as
    /// the model's own answer to it.
    /// </summary>
    internal static string FirstRunOpening(string current, string placement, TimeZoneInfo zone) =>
        $"<foxwarm-system kind=\"session-boundary\" event=\"first-run\" currentSessionId=\"{Escape(current)}\"{placement} time=\"{RuntimeTimeZone.Timestamp(zone)}\" />\n"
        + "Foxwarm's first-run setup has just finished, and the user is opening this default Session for the first time. Welcome them, briefly explain how Foxwarm works, and ask what to call them and what they mainly want to use Foxwarm for.";

    private static string Opening(
        string boundary,
        string parent,
        string current,
        string placement,
        TimeZoneInfo zone
    ) =>
        $"<foxwarm-system kind=\"session-boundary\" event=\"{boundary}\" parentSessionId=\"{Escape(parent)}\" currentSessionId=\"{Escape(current)}\"{placement} time=\"{RuntimeTimeZone.Timestamp(zone)}\" />";

    internal static string Placement(SessionState state) =>
        Placement(state.AuthorityEnvelope, state.MasterNode);

    internal static string NodeLabel(string resolved, bool masterNode) =>
        SessionManager.PresentedNode(resolved, masterNode) ?? "(none)";

    /// <summary>Execution placement attributes shared by opening and compaction markers.</summary>
    internal static string Placement(JsonObject authority, bool masterNode)
    {
        var node = NodeLabel(SessionManager.ResolveExecutionNode(authority), masterNode);
        var cwd = SessionWait.Text(authority["cwd"]);
        return $" currentNode=\"{PlacementValue(node)}\""
            + (string.IsNullOrEmpty(cwd) ? "" : $" cwd=\"{PlacementValue(cwd)}\"");
    }

    // Node IDs and paths are locators: escape without normalizing whitespace so the
    // decoded attribute equals the stored value. Control characters use references.
    internal static string PlacementValue(string value)
    {
        var escaped = new StringBuilder(value.Length);
        foreach (var character in value)
            escaped.Append(
                character switch
                {
                    '&' => "&amp;",
                    '<' => "&lt;",
                    '>' => "&gt;",
                    '"' => "&quot;",
                    '\'' => "&apos;",
                    _ when char.IsControl(character) => $"&#x{(int)character:X};",
                    _ => character.ToString(),
                }
            );
        return escaped.ToString();
    }

    // Shared by the Task assignment hint and a Task-linked child's boundary. External runtimes
    // accept only currentSessionTurnAction=continue, so they don't get the end_turn sentence.
    internal static string TaskCompletionGuidance(bool externalRuntime) =>
        "Complete this task with the task tool when the assigned work is finished; completion automatically notifies the task creator, so don't send a separate completion message or restate the result in a reply."
        + (
            externalRuntime
                ? ""
                : " If no other assigned work remains, pass currentSessionTurnAction=\"end_turn\" with the completion."
        );

    internal static string Completion(
        string parent,
        string? taskId = null,
        bool externalRuntime = false
    )
    {
        if (taskId is not null)
            return $"This Session is linked to task {Escape(taskId)}. "
                + TaskCompletionGuidance(externalRuntime);
        var args =
            $"sessionId: `{parent}`, message: \"...\", currentSessionTurnAction: \"{(externalRuntime ? "continue" : "end_turn")}\"";
        if (externalRuntime)
            return $"If your current work is tracked by a task, complete the task with the task tool. Completion notifies a Session creator automatically; do not send a separate routine completion report. For work not tracked by a task, when you finish, explicitly call send_to_session({{{args}}}). Use currentSessionTurnAction: \"continue\" or omit it. After reporting, end your response. If you need a reply from the parent, send the question and end this response; the reply will arrive as new input. If no separate report or parent action is needed, end your final message with `[NO_ACTION]`.";
        return $"If your current work is tracked by a task, complete the task with the task tool. Completion notifies a Session creator automatically; do not send a separate routine completion report. For work not tracked by a task, when you finish, explicitly call send_to_session({{{args}}}). This sends the report and ends the turn idle without creating a wait. Use currentSessionTurnAction: \"wait\" only when you genuinely require a later reply from the parent; do not add a separate wait call. If no separate report or parent action is needed, end your final message with `[NO_ACTION]`.";
    }

    // The forked child's own result for the creating call; the parent receives a separate result.
    internal static string ForkChildResult(
        string parent,
        string child,
        string? taskId,
        bool instructed
    )
    {
        var text =
            $"Fork complete: you are the child session `{child}`, now running separately from the parent session `{parent}`, which received its own result for this call. This call's currentSessionTurnAction applies only to the parent.";
        if (taskId is not null)
            return text
                + $" Task {taskId} is assigned to you; its assignment follows."
                + (instructed ? " This call's message adds to that assignment." : "");
        return text
            + (
                instructed
                    ? " Start on this call's message now."
                    : " This call gave you no instruction; act on the next message you receive."
            );
    }

    // The result of the model call whose script created the fork: the script ran in the parent.
    internal static string ForkScriptCall(string parent, string child) =>
        $"This call ran a script in the parent session `{parent}`, and the script created this session, `{child}`, as its fork. The script's result went to the parent. Act on the next message you receive.";

    internal static string ForkSkippedCall(string parent) =>
        $"Not run in this session: this call runs only in the parent session `{parent}`.";

    internal static string ManualForkNotice(string parent, string child, string? initialMessage, TimeZoneInfo zone)
    {
        var attributes =
            $"kind=\"session-event\" event=\"manual-fork-created\" currentSessionId=\"{Escape(parent)}\" childSessionId=\"{Escape(child)}\" time=\"{RuntimeTimeZone.Timestamp(zone)}\"";
        var text =
            $"User manually created fork child session `{child}` from the current session `{parent}`.\nInitial message:";
        return initialMessage is null
            ? $"<foxwarm-system {attributes} initialMessage=\"(none)\">\n{text} (none)\n</foxwarm-system>"
            : $"<foxwarm-system {attributes}>\n{text}\n{initialMessage}\n</foxwarm-system>";
    }
}
