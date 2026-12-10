using System.Text;
using System.Text.RegularExpressions;

namespace Foxwarm.Channels;

// Fits a prompt with a context into one message of a channel's budget. The question, its options
// and its choices are never shortened; only the context gives way: it is cut, at a line break
// where one is near, with any open code fence closed so the question stays outside it, and
// marked as shortened. When not even a little of it fits, a note replaces it. A prompt that does
// not fit without its context is sent as it is.
internal static partial class ChannelPromptLayout
{
    internal const string ShortenedNote =
        "(Context shortened to fit this chat; the full text is in the WebUI.)";
    internal const string OmittedNote =
        "(The context is too long for this chat; it is in the WebUI.)";

    // A cut prefers the last line break within this share of the longest fitting cut.
    private const double LineBreakReach = 0.8;

    internal static ChannelPrompt Fit(ChannelPrompt prompt, Func<string, bool> fits)
    {
        if (prompt.Context is not { Length: > 0 } context || fits(prompt.Message))
            return prompt;
        ChannelPrompt With(string? value) => prompt with { Context = value };
        // The longest cut whose message fits; a message only grows with its context.
        int low = 0,
            high = context.Length;
        while (low < high)
        {
            var middle = low + (high - low + 1) / 2;
            if (fits(With(Shortened(context, middle)).Message))
                low = middle;
            else
                high = middle - 1;
        }
        if (low > 0 && Shortened(context, low) is { } longest)
        {
            var lineBreak = context.LastIndexOf('\n', low - 1, low);
            if (
                lineBreak >= low * LineBreakReach
                && Shortened(context, lineBreak) is { } atLine
                && fits(With(atLine).Message)
            )
                return With(atLine);
            if (fits(With(longest).Message))
                return With(longest);
        }
        return fits(With(OmittedNote).Message) ? With(OmittedNote) : With(null);
    }

    // The first `length` characters of the context, ending on a whole character, with an open
    // code fence closed and the shortened note after them; null when nothing of it remains.
    private static string? Shortened(string context, int length)
    {
        if (length > 0 && length < context.Length && char.IsHighSurrogate(context[length - 1]))
            length--;
        var cut = context[..length].TrimEnd();
        if (cut.Length == 0)
            return null;
        var builder = new StringBuilder(cut);
        if (OpenFence(cut) is { } fence)
            builder.Append('\n').Append(fence);
        return builder.Append("\n\n").Append(ShortenedNote).ToString();
    }

    // The marker of a fenced code block still open at the end of the text, as CommonMark reads
    // fences: up to three spaces, then three or more backticks or tildes; a closing fence uses at
    // least as many of the same character and nothing else.
    internal static string? OpenFence(string text)
    {
        string? open = null;
        foreach (var line in text.Split('\n'))
        {
            var match = Fence().Match(line.TrimEnd('\r'));
            if (!match.Success)
                continue;
            var marker = match.Groups["marker"].Value;
            if (open is null)
                open = marker;
            else if (
                marker[0] == open[0]
                && marker.Length >= open.Length
                && match.Groups["info"].Value.Trim().Length == 0
            )
                open = null;
        }
        return open;
    }

    [GeneratedRegex(@"^ {0,3}(?<marker>`{3,}|~{3,})(?<info>.*)$", RegexOptions.CultureInvariant)]
    private static partial Regex Fence();

    // Telegram's sendMessage text limit, counted in UTF-16 code units; Markdown only shortens it.
    internal static bool FitsTelegram(string message) => message.Length <= 4096;

    internal static int Utf8Bytes(string message) => Encoding.UTF8.GetByteCount(message);
}
