using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

internal static partial class ConversationControls
{
    [GeneratedRegex("Node is offline|Node is (?:not available|unavailable)|Node '[^']*' is not available|Node disconnected|Node (?:exec|file) capability is unavailable")]
    private static partial Regex NodeUnavailable();

    internal static JsonObject Project(IReadOnlyList<HistoryMessage> history)
    {
        var facts = new JsonObject
        {
            ["isEmpty"] = history.Count == 0,
            ["turnIncomplete"] = SessionContinuation.IsIncomplete(history),
        };
        var failureKnown = false;
        for (var i = history.Count - 1; i >= 0; i--)
        {
            var item = history[i];
            if (i < history.Count - 6 && failureKnown && facts.ContainsKey("latestUserInputAt")) break;
            if (failureKnown && item.Role != "user" && (item.Role != "tool" || i < history.Count - 6)) continue;
            var message = item.ToJson();
            var meta = message["__meta"];
            if (item.Role == "user" && !facts.ContainsKey("latestUserInputAt") && Time(message) is double timestamp
                && (meta?["sender"] ?? meta?["clientMessageId"] ?? meta?["questionAnswer"]) is not null)
                facts["latestUserInputAt"] = timestamp;
            if (i >= history.Count - 6 && item.Role == "tool" && !facts.ContainsKey("nodeUnavailableSeq")
                && NodeUnavailable().IsMatch(message["parts"]?.ToJsonString(JsonData.Options) ?? ""))
                facts["nodeUnavailableSeq"] = item.Sequence;
            if (failureKnown || meta?["temporary"]?.GetValue<bool>() == true || meta?["optimistic"]?.GetValue<bool>() == true
                || meta?["compactPreview"]?.GetValue<bool>() == true) continue;
            failureKnown = item.IsModelVisible || Notice(message) || Retry(message);
            if (item.IsModelVisible || !failureKnown) continue;
            // Let the same localized notice renderer own titles and platform guidance in both views.
            if (Text(meta?["sessionNotice"]?["severity"]) != "error" && meta?["retry"]?["final"]?.GetValue<bool>() != true) continue;
            var fields = new JsonObject();
            foreach (var field in new[] { "noticeType", "sessionNotice", "modelFailureCause", "retry", "seq", "timestamp" })
                if (meta?[field] is JsonNode value) fields[field] = value.DeepClone();
            var details = string.Join('\n', Parts(message).Select(part => Text(part["text"])));
            facts["lastFailure"] = new JsonObject
            {
                ["role"] = "model", ["modelVisible"] = false, ["__meta"] = fields,
                ["parts"] = new JsonArray(new JsonObject { ["text"] = details[..Math.Min(details.Length, 32768)] }),
            };
        }
        return facts;
    }
}
