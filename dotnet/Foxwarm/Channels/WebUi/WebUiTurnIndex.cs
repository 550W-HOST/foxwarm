using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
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
internal static partial class WebUiTurnIndex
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
    /// <param name="snapshot">A resident owner's last committed seq bounds the read.
    /// ACP also supplies membership for the current conversation.</param>
    /// <param name="deleted">Turns deleted from the conversation, which are left out.</param>
    internal static JsonObject Read(
        IArchiveSession archive,
        long after,
        long? before = null,
        int limit = DefaultLimit,
        SessionSnapshot? snapshot = null,
        DeletedHistory? deleted = null
    )
    {
        var stored = archive.EffectiveLastMessageSeq() ?? 0;
        var latest = snapshot is null ? stored : Math.Min(snapshot.NextMessageSeq - 1, stored);
        var cursor = before is long exclusive ? Math.Min(latest, exclusive - 1) : latest;
        var newest = new List<JsonObject>();
        AcpHistory? prefix = null;
        HashSet<long?>? visible = null;
        List<(long First, long Last)> covered = [];
        if (snapshot is not null && ExternalRuntimeState.IsExternal(snapshot.AuthorityEnvelope))
        {
            prefix = AcpHistory.Read(snapshot.AuthorityEnvelope);
            visible = snapshot
                .History.Where(row => row.Role == "user")
                .Select(row => row.Sequence)
                .ToHashSet();
            covered = new HistoryMembership(archive).Covered(snapshot);
            var first = Math.Min(prefix.First ?? latest + 1, visible.Min() ?? latest + 1);
            after = Math.Max(after, (covered.Count == 0 ? first : Math.Min(first, covered[0].First)) - 1);
        }
        // Most user-role rows are turns; the batch grows when notices dominate.
        var batch = Math.Clamp(limit, 63, 4095) + 1;
        while (cursor > after && newest.Count <= limit)
        {
            var rows = archive.ReadEffectiveInputMessagesDescending(after, cursor, batch);
            foreach (var record in rows)
                if (
                    deleted?.Contains(record.Seq) != true
                    && (prefix is null || prefix.Contains(record.Seq) || visible!.Contains(record.Seq)
                        || covered.Any(range => range.First <= record.Seq && record.Seq <= range.Last))
                    && Turn(record.Seq, record.Timestamp, record.Message) is { } turn
                )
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
        && SessionSequenceProjection.ParseWrapper(system)
            is { Tag: "foxwarm-system", Body.Length: 0 } wrapper
        && wrapper.Attributes.GetValueOrDefault("kind") is "time" or "session" or "channel-mode";

    private static string? WrapperType(JsonObject message)
    {
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
            if (
                SessionWait.Text(part["system"]) is { } system
                && SessionSequenceProjection.ParseWrapper(system)
                    is { Tag: "foxwarm-message" } wrapper
            )
                return wrapper.Attributes.GetValueOrDefault("type");
        return null;
    }

    // A turn shows what its sender wrote, not the messages quoted in it; a message of only
    // quotes shows their text. The browser's withoutQuotes does the same.
    private static string WithoutQuotes(string text)
    {
        if (!text.Contains("<quote ", StringComparison.Ordinal))
            return text;
        var own = Quote().Replace(text, match => Reference(match) is null ? match.Value : " ");
        return string.IsNullOrWhiteSpace(own)
            ? Quote()
                .Replace(
                    text,
                    match =>
                        match.Groups["text"].Value is { Length: > 0 } quoted
                            ? Unescape(quoted) + " "
                            : Reference(match) + " "
                )
            : own;
    }

    // The text between quoted messages: what the sender wrote.
    internal static IEnumerable<string> OwnPassages(string text) =>
        Quote()
            .Replace(text, match => Reference(match) is null ? match.Value : "\0")
            .Split('\0', StringSplitOptions.RemoveEmptyEntries);

    // The quote's reference; null for a pasted block or a range that doesn't ascend, which stay.
    private static string? Reference(Match match)
    {
        if (match.Groups["block"] is { Success: true } block)
            return block.Value;
        if (match.Groups["document"] is { Success: true } document)
            return document.Value.Split('/', '\\')[^1];
        if (match.Groups["start"] is not { Success: true } start)
            return null;
        if (match.Groups["end"] is not { Success: true } end)
            return $"msg#{start.Value}";
        return Parse(end) > Parse(start) ? $"msg#{start.Value}-{end.Value}" : null;

        static long Parse(Group group) => long.Parse(group.Value, CultureInfo.InvariantCulture);
    }

    private static string Unescape(string text) =>
        EscapedAmpersand().Replace(EscapedTag().Replace(text, "<"), "&");

    // The wire form of packages/webui/src/messageQuote.ts. A pasted block matches first, so a tag
    // inside it stays its content.
    [GeneratedRegex(
        """
            <pasted-text>(?:(?!<pasted-text>).)*?</pasted-text>
            |<quote[ ](?:msg="(?<start>[1-9][0-9]{0,15})(?:-(?<end>[1-9][0-9]{0,15}))?"|block="(?<block>B\#[1-9][0-9]{0,15})"|(?:file|brief)="(?<document>[^"<>]{1,8192})"(?:[ ](?:node|lines|region|state)="[^"<>]{1,400}")*)>(?<text>(?:(?!</?quote\b).)*)</quote>
            """,
        RegexOptions.Singleline
            | RegexOptions.IgnorePatternWhitespace
            | RegexOptions.CultureInvariant
    )]
    private static partial Regex Quote();

    [GeneratedRegex(@"&lt;(?=/?quote\b)")]
    private static partial Regex EscapedTag();

    [GeneratedRegex(@"&amp;(?=(?:amp;)*lt;/?quote\b)")]
    private static partial Regex EscapedAmpersand();

    /// <summary>The input's own words: wrapper bodies and text, without framing tags and quotes; references read as their names.</summary>
    internal static string Preview(JsonObject message)
    {
        var text = new StringBuilder();
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
        {
            var value = SessionWait.Text(part["text"]);
            if (SessionWait.Text(part["system"]) is { } system)
                value =
                    SessionSequenceProjection.ParseWrapper(system) is { } wrapper ? wrapper.Body
                    : system.TrimStart().StartsWith("</foxwarm-", StringComparison.Ordinal) ? null
                    : system;
            if (string.IsNullOrWhiteSpace(value))
                continue;
            text.Append(' ').Append(WithoutQuotes(UserTextReferences.Names(ChannelFileNames.WithoutHints(value))));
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
