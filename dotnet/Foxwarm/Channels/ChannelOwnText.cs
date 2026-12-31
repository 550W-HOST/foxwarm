using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Channels;

/// <summary>
/// The passages of a recorded channel message that its sender wrote. An adapter also puts other
/// people's words into the message: the message it answers, or recent group chat. Each format
/// below is the one its adapter writes. When a boundary is unclear, less counts as the sender's.
/// </summary>
internal static partial class ChannelOwnText
{
    // Display-only metadata of a message that the sender forwarded: none of it is known to be
    // theirs.
    internal const string Forwarded = "forwarded";

    internal static IEnumerable<string> Passages(JsonObject message)
    {
        if (SessionCatalog.Flag(message["__meta"]?[Forwarded]))
            yield break;
        string? channel = null;
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
        {
            var text = SessionWait.Text(part["text"]);
            if (SessionWait.Text(part["system"]) is { } system)
            {
                (text, var type) = Unwrap(system);
                channel = type ?? channel;
            }
            if (text is null)
                continue;
            var quote = channel == "wework" ? WeWorkQuote().Match(text) : Match.Empty;
            if (quote.Success)
                text = text[..quote.Index];
            else if (channel == "weixin" && text.StartsWith("[引用: ", StringComparison.Ordinal))
                // The quoted text isn't escaped, so only what follows the last possible end is safe.
                text = text.LastIndexOf("]\n", StringComparison.Ordinal) is var end and >= 0
                    ? text[(end + 2)..]
                    : "";
            else if (channel == "matrix")
                text = MatrixReply().Replace(text, "");
            else if (channel == "qqbot")
                text = QQBotContext().Replace(text, "");
            foreach (var passage in WebUiTurnIndex.OwnPassages(ChannelFileNames.WithoutHints(text)))
                yield return passage;
            // The quote is the last thing in the message; it can also be a part of its own.
            if (quote.Success)
                yield break;
        }
    }

    // The body of a channel message and the channel's type, without the framing that can share
    // its part. Other framing has no words of the sender.
    private static (string? Text, string? Channel) Unwrap(string system)
    {
        if (SessionSequenceProjection.ParseWrapper(system) is not { } wrapper)
            return (null, null);
        string? Attribute(string name) => wrapper.Attributes.GetValueOrDefault(name);
        if (wrapper.Tag == "foxwarm-message")
            return Attribute("type") == "channel"
                ? (wrapper.Body, Attribute("channelType") ?? "")
                : (null, null);
        return
            wrapper.Body.Length > 0
            && Attribute("kind") is "session" or "session-boundary" or "channel-mode"
            && Attribute("event") != "first-run"
            ? SessionSequenceProjection.ParseWrapper(wrapper.Body) is null
                ? (wrapper.Body, null)
                : Unwrap(wrapper.Body)
            : (null, null);
    }

    // WeWorkChannel.Quote: after the sender's own parts.
    [GeneratedRegex(@"^\[Quoted [^\]\n]*\]", RegexOptions.Multiline)]
    private static partial Regex WeWorkQuote();

    // The reply fallback that Matrix clients put before the answer: "> <@user:server> words".
    [GeneratedRegex(@"\A> (?:\* )?<@[^>\n]*>[^\n]*(?:\n>[^\n]*)*")]
    private static partial Regex MatrixReply();

    // QQBotChannel.BatchContext; it escapes the text inside.
    [GeneratedRegex(
        "<foxwarm-qqbot-context .*?</foxwarm-qqbot-context>",
        RegexOptions.Singleline
    )]
    private static partial Regex QQBotContext();
}
