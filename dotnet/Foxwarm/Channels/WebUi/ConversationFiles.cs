using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

/// <summary>Reads the files changed by a Session's calls recorded in each of these sequence ranges.</summary>
internal delegate IReadOnlyList<JsonObject?> TurnFilesReader(IReadOnlyList<(long First, long Last)> ranges);

/// <summary>
/// Which Activity rows end a turn's work, and the messages that turn covers. A turn starts at a
/// person's input, or at any other input that arrives after the previous turn ended; reports and
/// notices delivered while it runs belong to it.
/// </summary>
internal sealed class ConversationFiles(IReadOnlyList<JsonObject> messages, bool clipped,
    IArchiveSession archive, Func<long, IEnumerable<JsonObject>> earlier)
{
    internal IEnumerable<(ConversationRow Row, long First)> Turns(IReadOnlyList<ConversationRow> rows, bool running)
    {
        var starts = new List<long>();
        for (var i = 0; i < messages.Count; i++)
            if (Starts(messages[i], Before(i))) starts.Add(Seq(messages[i]));
        var activities = rows.Where(row => row.Activity is not null && !row.RuntimeOnly).ToArray();
        ConversationRow? first = null;
        long? after = null;
        for (var i = 0; i < activities.Length; i++)
        {
            var row = activities[i];
            first ??= row;
            var next = i + 1 < activities.Length ? activities[i + 1].First : long.MaxValue;
            var ended = starts.Exists(seq => seq > row.Last && seq <= next);
            if (!ended && (i + 1 < activities.Length || running)) continue;
            yield return (row, after ?? Start(first.First));
            first = null;
            after = row.Last + 1;
        }

        long Start(long seq) => starts.FindLast(start => start <= seq) is > 0 and var start ? start
            : clipped && messages.Count > 0 ? EarlierStart(Seq(messages[0])) : 1;
    }

    private IEnumerable<JsonObject> Before(int index)
    {
        for (var i = index - 1; i >= 0; i--) yield return messages[i];
        if (clipped)
            foreach (var message in earlier(Seq(messages[0]) - 1)) yield return message;
    }

    // Only input rows are read back, and the few messages before each that tell whether the turn
    // it arrived in had ended.
    private long EarlierStart(long before)
    {
        const int batch = 16;
        for (var cursor = before - 1; cursor > 0;)
        {
            var inputs = archive.ReadEffectiveInputMessagesDescending(0, cursor, batch);
            foreach (var input in inputs)
                if (Starts(input.Message, earlier(input.Seq - 1))) return input.Seq;
            if (inputs.Count < batch) break;
            cursor = inputs[^1].Seq - 1;
        }
        return 1;
    }

    private static bool Starts(JsonObject message, IEnumerable<JsonObject> before) =>
        Text(message["role"]) == "user" && !Hidden(message) && (Input(message) != "activity" || Ended(before));

    private static bool Ended(IEnumerable<JsonObject> before)
    {
        var called = false;
        foreach (var message in before)
        {
            if (Hidden(message) || Notice(message)) continue;
            switch (Text(message["role"]))
            {
                // Inputs delivered together start one turn, at the first.
                case "user": return false;
                case "tool": called = true; continue;
            }
            if (Retry(message))
            {
                if (message["__meta"]?["retry"]?["final"]?.GetValue<bool>() == true) return true;
                continue;
            }
            var calls = Parts(message).Select(part => part["functionCall"]).OfType<JsonObject>().ToArray();
            if (calls.Length > 0) return calls.Any(ConversationActivity.EndsTurn);
            // A reply can be stored in several fragments; the calls are in an earlier one.
            if (!called) return true;
        }
        return true;
    }
}
