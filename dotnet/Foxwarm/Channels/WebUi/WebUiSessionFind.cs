using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

/// <summary>
/// Find in Chat over a whole Session: a literal, case-insensitive scan of the messages its Chat
/// can show, newest first. Those are the current context's rows and the originals under its
/// CTX-BLOCKs; cleared or deleted history belongs to neither. It keeps no index: each request
/// examines a bounded number of messages and names where the next one continues. The answer
/// holds sequences only, never text.
/// </summary>
internal static partial class WebUiSessionFind
{
    internal const int MaxQueryLength = 500;

    /// <summary>Messages one request examines.</summary>
    internal const int ScanLimit = 2000;

    /// <summary>Matches one request returns.</summary>
    internal const int MatchLimit = 500;

    internal static JsonObject Find(
        IArchiveSession archive,
        SessionSnapshot snapshot,
        string query,
        bool conversation,
        long? before,
        CancellationToken token,
        int scanLimit = ScanLimit,
        int matchLimit = MatchLimit
    )
    {
        var last = Math.Min(snapshot.NextMessageSeq, before ?? long.MaxValue) - 1;
        var matches = new JsonArray();
        var examined = 0;
        long? cursor = null;
        long? next = null;
        foreach (var (seq, read) in new WebUiHistorySource(archive, snapshot).Rows(1, last, true, token))
        {
            if (examined == scanLimit || matches.Count == matchLimit)
            {
                next = cursor;
                break;
            }
            token.ThrowIfCancellationRequested();
            examined++;
            cursor = seq;
            if (Matches(seq, read(), query, conversation))
                matches.Add((JsonNode)seq);
        }
        return new JsonObject
        {
            ["matches"] = matches,
            ["examined"] = examined,
            ["nextBeforeSeq"] = next,
        };
    }



    internal static bool Matches(long seq, JsonObject message, string query, bool conversation) =>
        Texts(seq, message, conversation)
            .Any(text =>
                text.Contains(query, StringComparison.OrdinalIgnoreCase)
                // The reader sees rendered text, so **bold** words match without their marks.
                || text.AsSpan().IndexOfAny('*', '`', '~') >= 0
                    && Mark()
                        .Replace(text, "")
                        .Contains(query, StringComparison.OrdinalIgnoreCase)
            );

    // Conversation shows what people, other Sessions and the assistant wrote; the technical
    // views add reasoning, tool calls and results, and runtime notices. Metadata (senders,
    // encrypted reasoning, usage) is never text.
    private static IEnumerable<string> Texts(long seq, JsonObject message, bool conversation)
    {
        var role = SessionWait.Text(message["role"]);
        if (conversation && role != "model" && (role != "user" || WebUiTurnIndex.Kind(seq, message) is null))
            yield break;
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
        {
            if (SessionWait.Text(part["system"]) is { } system)
                yield return Framing().Replace(role == "user" ? UserTextReferences.Names(ChannelFileNames.WithoutHints(system)) : system, "");
            if (SessionWait.Text(part["text"]) is { } text)
                yield return role == "user" ? Framing().Replace(UserTextReferences.Names(ChannelFileNames.WithoutHints(text)), "") : text;
            if (part["functionCall"] is JsonObject call)
                foreach (var value in Call(call, conversation))
                    yield return value;
            if (conversation)
                continue;
            if (SessionWait.Text(part["thinking"]) is { } thinking)
                yield return thinking;
            else if (part["providerMeta"]?["thinkingSummaries"] is JsonArray summaries)
                foreach (var summary in summaries)
                    if (SessionWait.Text(summary) is { } value)
                        yield return value;
            if (part["functionResponse"] is JsonObject response)
                foreach (var value in Values(response["response"]))
                    yield return value;
        }
    }

    // Conversation shows only the message a call sent to another Session.
    private static IEnumerable<string> Call(JsonObject call, bool conversation)
    {
        if (conversation)
            return
                SessionWait.Text(call["name"])?.Split('.', 2)[^1] is "send_to_session" or "create_child_session"
                && SessionWait.Text((call["args"] as JsonObject)?["message"]) is { } sent
                ? [sent]
                : [];
        return
            call.ContainsKey("argsParseError") && SessionWait.Text(call["rawArgsText"]) is { } raw
            ? [raw]
            : Values(call["args"]);
    }

    // The strings and numbers in a value; its field names aren't content.
    private static IEnumerable<string> Values(JsonNode? node) =>
        node switch
        {
            JsonObject value => value
                .Where(pair => pair.Key is not ("__meta" or "inlineData" or "toolScriptSubCalls"))
                .SelectMany(pair => Values(pair.Value)),
            JsonArray items => items.SelectMany(Values),
            JsonValue scalar => scalar.TryGetValue<string>(out var text)
                ? [Ansi().Replace(text, "")]
                : [scalar.ToJsonString()],
            _ => [],
        };

    [GeneratedRegex(@"</?(?:foxwarm-(?:system|message|metadata)|quote|pasted-text)\b[^>]*>", RegexOptions.IgnoreCase)]
    private static partial Regex Framing();

    [GeneratedRegex(@"\*+|`+|~~")]
    private static partial Regex Mark();

    [GeneratedRegex("\x1b\\[[0-9;]+m")]
    private static partial Regex Ansi();
}
