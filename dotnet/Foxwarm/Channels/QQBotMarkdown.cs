using System.Text;
using System.Text.RegularExpressions;

namespace Foxwarm.Channels;

// Maps model Markdown to what QQ renders in C2C/group Markdown messages (msg_type 2).
// Kept: headings 1-2, emphasis, strikethrough, HTTP(S) links and autolinks, lists, blockquotes,
// fenced and inline code. Transformed: headings 3-6 become bold lines, tables become lists,
// images become links, links without an HTTP(S) target become text, thematic breaks become a
// separated "***", nested lists use four spaces per level, a list or code fence that follows
// text gets a blank line, and a line-leading "#" that is not a heading cannot become one.
// The contract is D-qqbot-markdown-replies in the QQ Bot Code Index unit.
internal static partial class QQBotMarkdown
{
    private const string ZeroWidthSpace = "\u200B";

    [GeneratedRegex(@"^( *)(`{3,}|~{3,})(.*)$")]
    private static partial Regex FenceOpen();

    [GeneratedRegex(@"^ {0,3}([-*_])( *\1){2,} *$")]
    private static partial Regex ThematicBreak();

    [GeneratedRegex(@"^ {0,3}(#{1,6})(?:[ \t]+(.*?))??(?:[ \t]+#+)?[ \t]*$")]
    private static partial Regex Heading();

    [GeneratedRegex(@"^ {0,3}#")]
    private static partial Regex LeadingHash();

    [GeneratedRegex(@"^( *)([-*+]|\d{1,9}[.)])( +|$)(.*)$")]
    private static partial Regex ListItem();

    [GeneratedRegex(@"^ *\|? *:?-+:? *(\| *:?-+:? *)*\|? *$")]
    private static partial Regex TableDelimiter();

    [GeneratedRegex(@"!\[([^\[\]]*)\]\(\s*<?([^\s()<>]*)>?(?:\s+(?:""[^""]*""|'[^']*'))?\s*\)")]
    private static partial Regex Image();

    [GeneratedRegex(
        @"(?<!!)\[([^\[\]]*)\]\(\s*<?([^\s()<>]*)>?(?:\s+(?:""[^""]*""|'[^']*'))?\s*\)"
    )]
    private static partial Regex Link();

    [GeneratedRegex(@"<br\s*/?>", RegexOptions.IgnoreCase)]
    private static partial Regex LineBreakTag();

    internal static string Convert(string text)
    {
        var lines = text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
        var output = new List<string>();
        // Open list items: original indentation and the delta applied to their lines.
        var items = new List<(int Indent, int Delta)>();

        void Blank()
        {
            if (output.Count > 0 && output[^1].Length > 0)
                output.Add("");
        }

        string Shift(string line)
        {
            if (items.Count == 0)
                return line;
            var delta = items[^1].Delta;
            if (delta > 0)
                return new string(' ', delta) + line;
            var remove = Math.Min(-delta, Indentation(line));
            return line[remove..];
        }

        for (var index = 0; index < lines.Length; index++)
        {
            var line = ExpandLeadingTabs(lines[index]);
            if (line.Trim().Length == 0)
            {
                Blank();
                continue;
            }
            var indent = Indentation(line);
            if (FenceOpen().Match(line) is { Success: true } fence && ValidFence(fence))
            {
                if (indent == 0)
                    items.Clear();
                index = EmitFence(
                    lines,
                    index,
                    fence,
                    output,
                    items.Count > 0 ? Shift : null,
                    items.Count == 0 ? Blank : null
                );
                continue;
            }
            if (ThematicBreak().IsMatch(line))
            {
                items.Clear();
                Blank();
                output.Add("***");
                continue;
            }
            if (Heading().Match(line) is { Success: true } heading)
            {
                items.Clear();
                var level = heading.Groups[1].Length;
                var content = Inline(heading.Groups[2].Value.Trim());
                if (content.Length > 0)
                    output.Add(level <= 2 ? new string('#', level) + " " + content : Bold(content));
                continue;
            }
            if (
                index + 1 < lines.Length
                && line.Contains('|')
                && TableDelimiter().IsMatch(lines[index + 1])
                && lines[index + 1].Contains('|')
                && lines[index + 1].Contains('-')
                && Cells(line).Count == Cells(lines[index + 1]).Count
            )
            {
                items.Clear();
                var headers = Cells(line);
                var rows = new List<List<string>>();
                index += 2;
                while (
                    index < lines.Length
                    && lines[index].Trim().Length > 0
                    && lines[index].Contains('|')
                )
                    rows.Add(Cells(lines[index++]));
                index--;
                Blank();
                if (rows.Count == 0)
                {
                    // A header-only table lists its headers.
                    var named = headers
                        .Select(header => Inline(Cell(header)))
                        .Where(header => header.Length > 0)
                        .ToList();
                    if (named.Count > 0)
                        output.Add("- " + string.Join(" · ", named));
                }
                foreach (var row in rows)
                    if (TableRow(headers, row) is { } entry)
                        output.Add(entry);
                if (index + 1 < lines.Length && lines[index + 1].Trim().Length > 0)
                    output.Add("");
                continue;
            }
            if (ListItem().Match(line) is { Success: true } item)
            {
                if (items.Count == 0)
                    Blank();
                while (items.Count > 0 && items[^1].Indent > indent)
                    items.RemoveAt(items.Count - 1);
                if (items.Count > 0 && items[^1].Indent == indent)
                    items.RemoveAt(items.Count - 1);
                var target = 4 * items.Count;
                items.Add((indent, target - indent));
                var marker = item.Groups[2].Value;
                var rest = item.Groups[4].Value;
                output.Add(new string(' ', target) + marker + " " + Inline(rest));
                continue;
            }
            if (items.Count > 0)
            {
                if (indent > 0)
                {
                    output.Add(Inline(Shift(line)));
                    continue;
                }
                // A flush-left line after a list is chat text, not a lazy continuation.
                items.Clear();
                Blank();
            }
            var paragraph = Inline(line);
            if (LeadingHash().IsMatch(paragraph))
                paragraph = ZeroWidthSpace + paragraph;
            output.Add(paragraph);
        }
        while (output.Count > 0 && output[^1].Length == 0)
            output.RemoveAt(output.Count - 1);
        return string.Join("\n", output);
    }

    private static bool ValidFence(Match fence) =>
        fence.Groups[2].Value[0] != '`' || !fence.Groups[3].Value.Contains('`');

    // Emits one fenced block verbatim with a backtick fence. Returns the index of its last line.
    private static int EmitFence(
        string[] lines,
        int start,
        Match fence,
        List<string> output,
        Func<string, string>? shift,
        Action? separate
    )
    {
        var indent = fence.Groups[1].Value;
        var marker = fence.Groups[2].Value;
        var info = fence.Groups[3].Value.Trim();
        var body = new List<string>();
        var index = start + 1;
        var closed = false;
        for (; index < lines.Length; index++)
        {
            var candidate = lines[index].TrimStart(' ');
            if (
                candidate.StartsWith(marker[0])
                && candidate.TrimEnd().All(c => c == marker[0])
                && candidate.TrimEnd().Length >= marker.Length
            )
            {
                closed = true;
                break;
            }
            body.Add(lines[index]);
        }
        var longest = body.Select(LongestBacktickRun).DefaultIfEmpty(0).Max();
        var ticks = new string('`', Math.Max(marker[0] == '`' ? marker.Length : 3, longest + 1));
        separate?.Invoke();
        string Place(string value) => shift is null ? value : shift(value);
        output.Add(Place(indent + ticks + info));
        foreach (var line in body)
            output.Add(Place(line));
        output.Add(Place(indent + ticks));
        return closed ? index : lines.Length - 1;
    }

    private static int LongestBacktickRun(string line)
    {
        var longest = 0;
        var current = 0;
        foreach (var c in line)
        {
            current = c == '`' ? current + 1 : 0;
            longest = Math.Max(longest, current);
        }
        return longest;
    }

    private static int Indentation(string line)
    {
        var count = 0;
        while (count < line.Length && line[count] == ' ')
            count++;
        return count;
    }

    private static string ExpandLeadingTabs(string line)
    {
        if (!line.StartsWith('\t') && !line.StartsWith(' '))
            return line;
        var result = new StringBuilder();
        var index = 0;
        for (; index < line.Length && line[index] is ' ' or '\t'; index++)
            if (line[index] == '\t')
                result.Append(' ', 4 - result.Length % 4);
            else
                result.Append(' ');
        return result.Append(line, index, line.Length - index).ToString();
    }

    private static string Bold(string content) =>
        content.StartsWith("**", StringComparison.Ordinal)
        && content.EndsWith("**", StringComparison.Ordinal)
        && content.Length > 4
            ? content
            : "**" + content + "**";

    private static List<string> Cells(string row)
    {
        var value = row.Trim();
        if (value.StartsWith('|'))
            value = value[1..];
        if (value.EndsWith('|') && !value.EndsWith("\\|", StringComparison.Ordinal))
            value = value[..^1];
        var cells = new List<string>();
        var cell = new StringBuilder();
        for (var index = 0; index < value.Length; index++)
        {
            if (value[index] == '\\' && index + 1 < value.Length && value[index + 1] == '|')
            {
                cell.Append('|');
                index++;
            }
            else if (value[index] == '|')
            {
                cells.Add(cell.ToString().Trim());
                cell.Clear();
            }
            else
                cell.Append(value[index]);
        }
        cells.Add(cell.ToString().Trim());
        return cells;
    }

    private static string? TableRow(List<string> headers, List<string> row)
    {
        var parts = new List<string>();
        for (var column = 0; column < Math.Max(headers.Count, row.Count); column++)
        {
            var header = column < headers.Count ? Inline(Cell(headers[column])) : "";
            var value = column < row.Count ? Inline(Cell(row[column])) : "";
            if (value.Length == 0)
                continue;
            if (column == 0)
                parts.Add(Bold(value));
            else
                parts.Add(header.Length > 0 ? header + ": " + value : value);
        }
        return parts.Count == 0 ? null : "- " + string.Join(" · ", parts);
    }

    private static string Cell(string value) => LineBreakTag().Replace(value, " ").Trim();

    // Rewrites images and non-HTTP links outside inline code spans.
    private static string Inline(string line)
    {
        var result = new StringBuilder();
        var segment = 0;
        var index = 0;
        while (index < line.Length)
        {
            if (line[index] != '`')
            {
                index++;
                continue;
            }
            var run = index;
            while (run < line.Length && line[run] == '`')
                run++;
            var length = run - index;
            var close = FindRun(line, run, length);
            if (close < 0)
            {
                index = run;
                continue;
            }
            result.Append(Rewrite(line[segment..index]));
            result.Append(line, index, close + length - index);
            index = close + length;
            segment = index;
        }
        result.Append(Rewrite(line[segment..]));
        return result.ToString();
    }

    private static int FindRun(string line, int from, int length)
    {
        var index = from;
        while (index < line.Length)
        {
            if (line[index] != '`')
            {
                index++;
                continue;
            }
            var run = index;
            while (run < line.Length && line[run] == '`')
                run++;
            if (run - index == length)
                return index;
            index = run;
        }
        return -1;
    }

    private static string Rewrite(string text)
    {
        if (!text.Contains('['))
            return text;
        text = Image()
            .Replace(
                text,
                match =>
                {
                    var alt = match.Groups[1].Value.Trim();
                    var target = match.Groups[2].Value;
                    if (Web(target))
                        return alt.Length > 0
                            ? "[" + alt + "](" + target + ")"
                            : "<" + target + ">";
                    return alt.Length > 0 ? alt : target;
                }
            );
        return Link()
            .Replace(
                text,
                match =>
                {
                    var label = match.Groups[1].Value.Trim();
                    var target = match.Groups[2].Value;
                    if (Web(target))
                        return match.Value;
                    if (label.Length == 0)
                        return target;
                    return target.Length == 0 || target == label
                        ? label
                        : label + " (" + target + ")";
                }
            );
    }

    private static bool Web(string target) =>
        Uri.TryCreate(target, UriKind.Absolute, out var uri)
        && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps);
}
