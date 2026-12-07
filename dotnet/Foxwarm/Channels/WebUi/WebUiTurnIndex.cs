using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

/// <summary>
/// The Conversation turn scrollbar's index: one entry per committed input that starts a turn,
/// read from the Archive's <c>user</c>-role rows. A person's input (WebUI, console or a channel
/// sender) is a <c>user</c> turn; input from other Sessions and automation that starts work
/// (Task notifications, inter-agent and inbound MCP or webhook input) is <c>incoming</c>.
/// Background notices, timers, triggers, ToolScript self-sends and compaction rows are not
/// turns. Classification reuses <see cref="TurnInitiator"/>, the reading the activity index
/// records for every tool call.
/// </summary>
internal static class WebUiTurnIndex
{
    internal const int PreviewLength = 160;

    /// <summary>Turns per page by default: the nearby window of a 2,560px rail (311 turns at
    /// an 8px pitch) with half a window to spare.</summary>
    internal const int DefaultLimit = 500;

    /// <summary>The largest page, used to load every earlier turn.</summary>
    internal const int MaxLimit = 2000;

    /// <summary>
    /// The newest <paramref name="limit"/> turns after <paramref name="after"/> and before
    /// <paramref name="before"/>, oldest first. The read walks <c>user</c>-role rows backwards
    /// and stops once it has one turn more than the page, so its cost follows the page, not
    /// the Session's length; <c>hasEarlier</c> reports that extra turn.
    /// </summary>
    /// <param name="bound">The resident owner's last committed seq, when it is loaded; like
    /// continuous history, the index never reads past it.</param>
    internal static JsonObject Read(
        SqliteArchiveMessageStore archive,
        long after,
        long? before = null,
        int limit = DefaultLimit,
        long? bound = null
    )
    {
        var stored = archive.EffectiveLastMessageSeq() ?? 0;
        var latest = bound is long resident ? Math.Min(resident, stored) : stored;
        var cursor = before is long exclusive ? Math.Min(latest, exclusive - 1) : latest;
        var newest = new List<JsonObject>();
        // Most user-role rows are turns; the batch grows when notices dominate.
        var batch = Math.Clamp(limit, 63, 4095) + 1;
        while (cursor > after && newest.Count <= limit)
        {
            var rows = archive.ReadEffectiveInputMessagesDescending(after, cursor, batch);
            foreach (var record in rows)
                if (Turn(record.Seq, record.Timestamp, record.Message) is { } turn)
                {
                    newest.Add(turn);
                    if (newest.Count > limit)
                        break;
                }
            if (rows.Count < batch)
                break;
            cursor = rows[^1].Seq - 1;
            batch = Math.Min(batch * 2, 4096);
        }
        var turns = new JsonArray();
        for (var index = Math.Min(limit, newest.Count) - 1; index >= 0; index--)
            turns.Add(newest[index]);
        return new JsonObject
        {
            ["turns"] = turns,
            ["latestSeq"] = Math.Max(latest, after),
            ["hasEarlier"] = newest.Count > limit,
        };
    }

    internal static JsonObject? Turn(long seq, double timestamp, JsonObject message)
    {
        if (!CompactCandidateBuilder.Visible(message))
            return null;
        if (Kind(seq, message) is not { } kind)
            return null;
        var recorded = SessionWait.Number(message["__meta"]?["timestamp"]);
        return new JsonObject
        {
            ["seq"] = seq,
            ["timestamp"] = recorded is > 0 ? recorded : timestamp,
            ["kind"] = kind,
            ["preview"] = Preview(message),
        };
    }

    internal static string? Kind(long seq, JsonObject message)
    {
        // Leading self-closing framing (opening tags, channel mode and time notices) precedes the input.
        if (
            message["parts"] is JsonArray parts
            && parts.OfType<JsonObject>().TakeWhile(Framing).Count() is var framing and > 0
        )
            message = new JsonObject
            {
                ["role"] = message["role"]?.DeepClone(),
                ["parts"] = new JsonArray(
                    parts.Skip(framing).Select(part => part?.DeepClone()).ToArray()
                ),
                ["__meta"] = message["__meta"]?.DeepClone(),
            };
        var initiator = TurnInitiator.FromInput(seq, message);
        return initiator?.Kind switch
        {
            "user" or "administrator" or "identity" or "channel" => "user",
            "session" when WrapperType(message) == "toolscript" => null,
            "session" or "task" or "webhook" or "mcp-client" or "mcp-server" => "incoming",
            _ => null,
        };
    }

    private static bool Framing(JsonObject part) =>
        SessionWait.Text(part["system"]) is { } system
        && SessionSequenceProjection.ParseWrapper(system) is
            { Tag: "foxwarm-system", Body.Length: 0 } wrapper
        && wrapper.Attributes.GetValueOrDefault("kind") is "time" or "session" or "channel-mode";

    private static string? WrapperType(JsonObject message)
    {
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
            if (
                SessionWait.Text(part["system"]) is { } system
                && SessionSequenceProjection.ParseWrapper(system) is { Tag: "foxwarm-message" } wrapper
            )
                return wrapper.Attributes.GetValueOrDefault("type");
        return null;
    }

    /// <summary>The input's own words: wrapper bodies and text, without framing tags.</summary>
    internal static string Preview(JsonObject message)
    {
        var text = new StringBuilder();
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
        {
            var value = SessionWait.Text(part["text"]);
            if (SessionWait.Text(part["system"]) is { } system)
                value = SessionSequenceProjection.ParseWrapper(system) is { } wrapper
                    ? wrapper.Body
                    : system.TrimStart().StartsWith("</foxwarm-", StringComparison.Ordinal)
                        ? null
                        : system;
            if (string.IsNullOrWhiteSpace(value))
                continue;
            text.Append(' ').Append(value);
            if (text.Length > PreviewLength * 4)
                break;
        }
        var collapsed = string.Join(
            ' ',
            text.ToString().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)
        );
        var info = new StringInfo(collapsed);
        return info.LengthInTextElements <= PreviewLength
            ? collapsed
            : info.SubstringByTextElements(0, PreviewLength).TrimEnd() + "…";
    }
}
