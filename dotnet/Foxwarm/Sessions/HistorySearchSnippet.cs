using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Vector;

namespace Foxwarm.Sessions;

/// <summary>
/// A short plain-text excerpt of a History search hit's anchor message, for result lists that
/// don't render the message (global search). It shows the message's own words around the first
/// query token it contains, and who wrote it: a person, the assistant or another source.
/// </summary>
internal static class HistorySearchSnippet
{
    internal const int Length = 220;
    private const int Lead = 60;

    internal static JsonObject For(JsonObject message, string query)
    {
        var text = Words(message);
        return new JsonObject
        {
            ["text"] = Around(text.Length > 0 ? text : Fallback(message), query),
            ["speaker"] = Speaker(message),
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
                    SessionSequenceProjection.ParseWrapper(system) is { } wrapper ? wrapper.Body
                    : system.TrimStart().StartsWith("</foxwarm-", StringComparison.Ordinal) ? null
                    : system;
            if (string.IsNullOrWhiteSpace(value))
                continue;
            text.Append(' ').Append(value);
            if (text.Length > Length * 20)
                break;
        }
        return Collapse(text.ToString());
    }

    private static string Fallback(JsonObject message) =>
        Collapse(VectorText.Message(message, rolePrefix: false, toolLimit: Length * 2));

    private static string Collapse(string text) =>
        string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));

    // Starts a little before the earliest query token the text contains, at a word boundary
    // when one is near, and keeps at most Length text elements.
    private static string Around(string text, string query)
    {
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
        var info = new StringInfo(excerpt);
        if (info.LengthInTextElements > Length)
            excerpt = info.SubstringByTextElements(0, Length).TrimEnd() + "…";
        return start > 0 ? "…" + excerpt : excerpt;
    }
}
