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

    /// <param name="bound">The resident owner's last committed seq, when it is loaded; like
    /// continuous history, the index never reads past it.</param>
    internal static JsonObject Read(SqliteArchiveMessageStore archive, long after, long? bound = null)
    {
        var stored = archive.EffectiveMessageStats().Last ?? 0;
        var latest = bound is long limit ? Math.Min(limit, stored) : stored;
        var turns = new JsonArray();
        if (latest > after)
            foreach (var record in archive.ReadEffectiveInputMessages(after, latest))
                if (Turn(record.Seq, record.Timestamp, record.Message) is { } turn)
                    turns.Add(turn);
        return new JsonObject { ["turns"] = turns, ["latestSeq"] = Math.Max(latest, after) };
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
