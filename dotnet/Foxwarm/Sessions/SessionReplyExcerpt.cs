using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Foxwarm.Sessions;

// Extracts a short plain-text preview from the first non-empty line of a Session's latest
// committed model text reply. Stored in the Main catalog as presentation metadata only.
internal static partial class SessionReplyExcerpt
{
    internal const int MaxLength = 200;

    internal static string? FromHistory(IReadOnlyList<HistoryMessage> history)
    {
        for (var index = history.Count - 1; index >= 0; index--)
        {
            var message = history[index];
            if (!IsCommittedModelReply(message))
                continue;
            var text = ModelText(message.Data);
            if (text.Length == 0)
                continue;
            if (Extract(text) is { } excerpt)
                return excerpt;
        }
        return null;
    }

    internal static bool HasContextBlock(IReadOnlyList<HistoryMessage> history)
    {
        for (var index = 0; index < history.Count; index++)
            if (IsContextBlock(history[index].Data))
                return true;
        return false;
    }

    internal static string? Extract(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
            return null;
        var normalized = raw.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');
        foreach (var segment in normalized.Split('\n'))
        {
            var trimmed = segment.Trim();
            if (
                trimmed.Length == 0
                || IsFenceLine(trimmed)
                || IsThematicBreak(trimmed)
                || IsTableSeparator(trimmed)
            )
                continue;
            var plain = StripMarkdownLine(trimmed);
            if (plain.Length == 0)
                continue;
            return Cap(plain, MaxLength);
        }
        return null;
    }

    internal static string? CommittedText(HistoryMessage message) =>
        IsCommittedModelReply(message) ? ModelText(message.Data) : null;

    private static bool IsCommittedModelReply(HistoryMessage message)
    {
        if (message.Role is not ("model" or "assistant") || !message.IsModelVisible)
            return false;
        if (
            !message.Data.TryGetProperty("__meta", out var meta)
            || meta.ValueKind != JsonValueKind.Object
        )
            return true;
        if (HasNonNull(meta, "contextBlock") || HasNonNull(meta, "noticeType"))
            return false;
        if (
            IsTrue(meta, "temporary")
            || IsTrue(meta, "optimistic")
            || IsTrue(meta, "isCommandResponse")
        )
            return false;
        return true;
    }

    private static bool IsContextBlock(JsonElement data) =>
        data.TryGetProperty("__meta", out var meta)
        && meta.ValueKind == JsonValueKind.Object
        && HasNonNull(meta, "contextBlock");

    private static bool HasNonNull(JsonElement obj, string property) =>
        obj.TryGetProperty(property, out var value) && value.ValueKind != JsonValueKind.Null;

    private static bool IsTrue(JsonElement obj, string property) =>
        obj.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.True;

    private static string ModelText(JsonElement row)
    {
        if (!row.TryGetProperty("parts", out var parts) || parts.ValueKind != JsonValueKind.Array)
            return "";
        var text = new StringBuilder();
        foreach (var part in parts.EnumerateArray())
        {
            if (part.ValueKind != JsonValueKind.Object)
                continue;
            if (
                part.TryGetProperty("thinking", out _)
                || IsTrue(part, "thought")
                || part.TryGetProperty("functionCall", out _)
                || part.TryGetProperty("functionResponse", out _)
                || part.TryGetProperty("system", out _)
            )
                continue;
            if (HistoryMessage.Text(part, "text") is { } value)
                text.Append(value);
        }
        return text.ToString();
    }

    private static bool IsFenceLine(string trimmed) =>
        trimmed.StartsWith("```", StringComparison.Ordinal)
        || trimmed.StartsWith("~~~", StringComparison.Ordinal);

    private static bool IsThematicBreak(string trimmed) => ThematicBreakRegex().IsMatch(trimmed);

    private static bool IsTableSeparator(string trimmed) => TableSeparatorRegex().IsMatch(trimmed);

    private static string StripMarkdownLine(string line)
    {
        var text = line;
        string previous;
        do
        {
            previous = text;
            text = BlockPrefixRegex().Replace(text, "");
            text = HeadingTrailingRegex().Replace(text, "");
            text = text.Trim();
        } while (text != previous);

        // Table rows: replace leading/trailing pipes and column separators with spaces.
        if (text.StartsWith('|') && text.EndsWith('|') && text.Length > 1)
            text = text[1..^1].Replace('|', ' ');

        // Images and links: keep alt/label text.
        text = ImageRegex().Replace(text, "$1");
        text = LinkRegex().Replace(text, "$1");
        text = ReferenceLinkRegex().Replace(text, "$1");
        text = AutolinkRegex().Replace(text, "$1");

        // Inline code spans (preserve inner content, drop surrounding backticks).
        text = InlineCodeRegex().Replace(text, "$2");

        // Emphasis and strikethrough.
        text = StrikeRegex().Replace(text, "$1");
        text = BoldItalicAsteriskRegex().Replace(text, "$1");
        text = BoldAsteriskRegex().Replace(text, "$1");
        text = BoldUnderscoreRegex().Replace(text, "$1");
        text = ItalicAsteriskRegex().Replace(text, "$1");
        text = ItalicUnderscoreRegex().Replace(text, "$1");

        // Unescape common markdown punctuation escapes.
        text = EscapeRegex().Replace(text, "$1");

        return CollapseWhitespace(text);
    }

    private static string CollapseWhitespace(string value)
    {
        var builder = new StringBuilder(value.Length);
        var pendingSpace = false;
        foreach (var ch in value)
        {
            if (char.IsWhiteSpace(ch) || char.IsControl(ch))
            {
                pendingSpace = builder.Length > 0;
                continue;
            }
            if (pendingSpace)
                builder.Append(' ');
            builder.Append(ch);
            pendingSpace = false;
        }
        return builder.ToString();
    }

    private static string Cap(string text, int maxLength)
    {
        if (text.Length <= maxLength)
            return text;
        var end = maxLength - 1;
        if (end > 0 && char.IsHighSurrogate(text[end - 1]))
            end--;
        return text[..end].TrimEnd() + "…";
    }

    [GeneratedRegex(@"^([-*_])(?:\s*\1){2,}$")]
    private static partial Regex ThematicBreakRegex();

    [GeneratedRegex(@"^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$")]
    private static partial Regex TableSeparatorRegex();

    [GeneratedRegex(@"^(?:>\s*|#{1,6}\s+|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)")]
    private static partial Regex BlockPrefixRegex();

    [GeneratedRegex(@"\s+#+$")]
    private static partial Regex HeadingTrailingRegex();

    [GeneratedRegex(@"!\[([^\]]*)\]\([^)]*\)")]
    private static partial Regex ImageRegex();

    [GeneratedRegex(@"\[([^\]]+)\]\([^)]*\)")]
    private static partial Regex LinkRegex();

    [GeneratedRegex(@"\[([^\]]+)\]\[[^\]]*\]")]
    private static partial Regex ReferenceLinkRegex();

    [GeneratedRegex(@"<(https?://[^>\s]+)>")]
    private static partial Regex AutolinkRegex();

    [GeneratedRegex(@"(`+)([^`]+?)\1")]
    private static partial Regex InlineCodeRegex();

    [GeneratedRegex(@"~~([^~]+)~~")]
    private static partial Regex StrikeRegex();

    [GeneratedRegex(@"\*\*\*([^*]+)\*\*\*")]
    private static partial Regex BoldItalicAsteriskRegex();

    [GeneratedRegex(@"\*\*([^*]+)\*\*")]
    private static partial Regex BoldAsteriskRegex();

    [GeneratedRegex(@"(?<!\w)__([^_]+)__(?!\w)")]
    private static partial Regex BoldUnderscoreRegex();

    [GeneratedRegex(@"(?<!\*)\*([^*]+)\*(?!\*)")]
    private static partial Regex ItalicAsteriskRegex();

    [GeneratedRegex(@"(?<!\w)_([^_]+)_(?!\w)")]
    private static partial Regex ItalicUnderscoreRegex();

    [GeneratedRegex(@"\\([\\`*_{}\[\]()#+\-.!|>~])")]
    private static partial Regex EscapeRegex();
}
