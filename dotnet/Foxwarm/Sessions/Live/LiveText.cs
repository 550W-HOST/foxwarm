using System.Text;
using System.Text.RegularExpressions;

namespace Foxwarm.Sessions;

internal static partial class LiveText
{
    private const string Hidden = "[redacted]";
    private const string More = "\nThe full answer is in chat.";

    [GeneratedRegex(@"\[\[(?:FW_SECRET:[^\]]+|PRIVATE_[0-9a-f]{16})\]\]|PRIVATE_[0-9a-f]{16}")]
    private static partial Regex Marker();

    internal static string Mask(string text) => Marker().Replace(text, Hidden);

    // OpenAI Live sideband WebSocket reference: thinking/commentary.append accepts
    // at most 500 tokens per event. UTF-8 bytes conservatively bound byte-level BPE.
    // https://developers.openai.com/api/reference/resources/live/sideband-websocket
    internal static List<string> Parts(string text)
    {
        const int limit = 500;
        var parts = new List<string>();
        var start = 0;
        while (start < text.Length)
        {
            var end = Fit(text, start, limit);
            if (parts.Count == 5 && end < text.Length)
            {
                parts.Add(text[start..Fit(text, start, limit - More.Length)] + More);
                break;
            }
            parts.Add(text[start..end]);
            start = end;
        }
        return parts;
    }

    private static int Fit(string text, int offset, int bytes)
    {
        while (offset < text.Length)
        {
            if (text.AsSpan(offset).StartsWith(Hidden, StringComparison.Ordinal))
            {
                if (bytes < Hidden.Length)
                    break;
                offset += Hidden.Length;
                bytes -= Hidden.Length;
                continue;
            }
            var rune = Rune.GetRuneAt(text, offset);
            if (bytes < rune.Utf8SequenceLength)
                break;
            bytes -= rune.Utf8SequenceLength;
            offset += rune.Utf16SequenceLength;
        }
        return offset;
    }
}
