using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Vector;

namespace Foxwarm.Sessions;

/// <summary>
/// A short plain-text excerpt of a History search hit, for result lists that don't render the
/// message (global search), and who wrote it: a person, the assistant or another source. One
/// rule for every hit: the words people and the assistant wrote (no reasoning, tool calls,
/// tool output or event reports, no framing tags), whitespace collapsed, starting a little before the first
/// query token, at most <see cref="Length"/> text elements including ellipses. A message with
/// no such words has an empty snippet.
/// </summary>
internal static class HistorySearchSnippet
{
    internal const int Length = 220;
    private const int Lead = 60;

    internal static JsonObject For(JsonObject message, string query) =>
        message["__meta"]?["contextBlock"] is JsonObject
            ? new()
            {
                ["text"] = Around(Collapse(BlockSummary(message)), query),
                ["speaker"] = "other",
            }
            : new() { ["text"] = Around(Words(message), query), ["speaker"] = Speaker(message) };

    // A CTX-BLOCK card's summary, without the `[CTX-BLOCK L1 B#3 raw#…]` header before it.
    private static string BlockSummary(JsonObject message)
    {
        var text =
            SessionWait.Text(
                (message["parts"] as JsonArray)?.OfType<JsonObject>().FirstOrDefault()?["text"]
            ) ?? "";
        var end = text.StartsWith("[CTX-BLOCK ", StringComparison.Ordinal) ? text.IndexOf(']') : -1;
        return end < 0 ? text : text[(end + 1)..];
    }

    /// <summary>
    /// The snippet of a source whose messages can't be read any more, from the search text its
    /// index kept: the same rule, without the lines that text gives tool calls and results.
    /// </summary>
    internal static JsonObject ForIndexedText(string text, string query)
    {
        var words = new List<string>();
        var inEvent = false;
        foreach (var line in text.Split('\n'))
        {
            // The index writes a message as `[role] first line`, its later lines as `> line`.
            var content = line;
            var role = IndexedRole.Match(content);
            if (role.Success)
            {
                inEvent = false;
                content = content[role.Length..];
            }
            else if (content.StartsWith("> ", StringComparison.Ordinal))
                content = content[2..];
            if (content.StartsWith("[system] ", StringComparison.Ordinal))
                content = content["[system] ".Length..];
            if (Event(content))
            {
                inEvent = !content.Contains("</foxwarm-system>", StringComparison.Ordinal);
                continue;
            }
            if (inEvent)
            {
                inEvent = !content.Contains("</foxwarm-system>", StringComparison.Ordinal);
                continue;
            }
            if (
                content.StartsWith("[call:", StringComparison.Ordinal)
                || content.StartsWith("[tool:", StringComparison.Ordinal)
            )
                continue;
            words.Add(line);
        }
        return new()
        {
            ["text"] = Around(Collapse(string.Join(' ', words)), query),
            ["speaker"] = "other",
        };
    }

    private static readonly Regex IndexedRole = new(
        "^\\[[a-z]+\\] ",
        RegexOptions.CultureInvariant
    );

    // An event report's opening: a finished command, script or transfer, a wait ending.
    private static bool Event(string text) =>
        SessionSequenceProjection.ParseWrapper(text) is { Tag: "foxwarm-system" } wrapper
        && wrapper.Attributes.GetValueOrDefault("kind") == "event";

    /// <summary>
    /// Whether a message has words a person or the assistant wrote, so a snippet of it reads
    /// as conversation: not a tool call or result, an event report or other framing.
    /// </summary>
    internal static bool Readable(JsonObject message, long seq) =>
        message["__meta"]?["contextBlock"] is not JsonObject
        && Speaker(message, seq) is "user" or "assistant"
        && Words(message).Length > 0;

    internal static string Speaker(JsonObject message) =>
        Speaker(message, (long)(SessionWait.Number(message["__meta"]?["seq"]) ?? 0));

    private static string Speaker(JsonObject message, long seq)
    {
        if (SessionWait.Text(message["role"]) == "model")
            return "assistant";
        if (SessionWait.Text(message["role"]) != "user")
            return "other";
        return
            TurnInitiator.FromInput(seq, message)?.Kind is "administrator" or "identity" or "user"
            ? "user"
            : "other";
    }

    // Text and wrapper bodies, without reasoning, tool calls or framing tags.
    private static string Words(JsonObject message)
    {
        var text = new StringBuilder();
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
        {
            if (
                part["thought"] is JsonValue thought
                && thought.TryGetValue<bool>(out var reasoning)
                && reasoning
            )
                continue;
            var value = SessionWait.Text(part["text"]);
            // Older history kept a whole event wrapper as the text of an input message.
            if (
                value is not null
                && SessionWait.Text(message["role"]) == "user"
                && value.TrimEnd().EndsWith("</foxwarm-system>", StringComparison.Ordinal)
                && Event(value)
            )
                continue;
            if (SessionWait.Text(part["system"]) is { } system)
                value =
                    // An event (a finished command, script or transfer, a wait ending) reports
                    // output nobody wrote. The first-run opening is written for the model alone.
                    SessionSequenceProjection.ParseWrapper(system)
                        is { } wrapper
                        ? wrapper.Tag == "foxwarm-system"
                        && (wrapper.Attributes.GetValueOrDefault("kind") == "event"
                            || wrapper.Attributes.GetValueOrDefault("event") == "first-run")
                            ? null
                            : wrapper.Body
                        : system.TrimStart().StartsWith("</foxwarm-", StringComparison.Ordinal)
                            ? null
                            : system;
            if (string.IsNullOrWhiteSpace(value))
                continue;
            text.Append(' ').Append(value);
            if (text.Length > Length * 20)
                break;
        }
        var words = text.ToString();
        return Collapse(SessionWait.Text(message["role"]) == "user" ? UserTextReferences.Names(Foxwarm.Channels.ChannelFileNames.WithoutHints(words)) : words);
    }

    private static string Collapse(string text) =>
        string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));

    // Starts a little before the earliest query token the text contains, at a word boundary
    // when one is near, and keeps at most Length text elements, ellipses included.
    private static string Around(string text, string query)
    {
        if (text.Length == 0)
            return "";
        var at = -1;
        foreach (var token in VectorRawWindow.QueryTokens(query))
        {
            var index = text.IndexOf(token, StringComparison.OrdinalIgnoreCase);
            if (index >= 0 && (at < 0 || index < at))
                at = index;
        }
        var start = 0;
        if (at > Lead)
        {
            start = at - Lead;
            var space = text.IndexOf(' ', start);
            if (space >= 0 && space < at && space - start < 20)
                start = space + 1;
            while (start > 0 && char.IsLowSurrogate(text[start]))
                start--;
        }
        var excerpt = text[start..];
        var room = start > 0 ? Length - 1 : Length;
        var info = new StringInfo(excerpt);
        if (info.LengthInTextElements > room)
            excerpt = info.SubstringByTextElements(0, room - 1).TrimEnd() + "…";
        return start > 0 ? "…" + excerpt : excerpt;
    }
}
