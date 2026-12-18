using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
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
        var words = text.Split('\n')
            .Where(line =>
                !line.StartsWith("[call:", StringComparison.Ordinal)
                && !line.StartsWith("[tool:", StringComparison.Ordinal)
            );
        return new()
        {
            ["text"] = Around(Collapse(string.Join(' ', words)), query),
            ["speaker"] = "other",
        };
    }

    internal static string Speaker(JsonObject message)
    {
        if (SessionWait.Text(message["role"]) == "model")
            return "assistant";
        if (SessionWait.Text(message["role"]) != "user")
            return "other";
        var seq = (long)(SessionWait.Number(message["__meta"]?["seq"]) ?? 0);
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
            if (SessionWait.Text(part["system"]) is { } system)
                value =
                    // An event (a finished command, script or transfer, a wait ending) reports
                    // output nobody wrote.
                    SessionSequenceProjection.ParseWrapper(system)
                        is { } wrapper
                        ? wrapper.Tag == "foxwarm-system"
                        && wrapper.Attributes.GetValueOrDefault("kind") == "event"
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
        return Collapse(text.ToString());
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
