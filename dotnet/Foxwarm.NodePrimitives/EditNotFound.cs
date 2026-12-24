using System.Text;

namespace Foxwarm.Tools;

// The error for an exact replacement whose oldText is absent: the most similar passage and how it
// differs, so the caller can correct the call without reading the file again. It only reports;
// nothing is ever matched or applied approximately.
internal static class EditNotFound
{
    private const string Base =
        "Could not find oldText in file. Make sure whitespace matches exactly.";

    // Search bounds. Larger inputs get the plain message.
    private const int MaxContent = 32 * 1024 * 1024;
    private const int MaxPattern = 20_000;
    private const int MinPattern = 4;
    private const int MaxGramHits = 64;
    private const int Bucket = 32;
    private const double Threshold = 0.7;

    // Output bounds.
    private const int PassageEdge = 8;
    private const int Width = 160;
    private const int MaxDifferences = 4;

    // Text without whitespace and backslashes, the differences that are easiest to get wrong,
    // with the original offset of every kept character.
    private readonly record struct Folded(string Text, int[] Map);

    // Offsets in folded content.
    private readonly record struct Match(int Start, int End, int Distance);

    internal static string Message(string content, string oldText)
    {
        if (content.Length > MaxContent)
            return Base;
        var pattern = Fold(oldText).Text;
        if (pattern.Length is < MinPattern or > MaxPattern)
            return Base;
        var folded = Fold(content);
        if (Find(folded.Text, pattern) is not { } match)
            return Base;
        return Describe(content, oldText, folded.Map[match.Start], folded.Map[match.End - 1] + 1);
    }

    private static bool Dropped(char value) => value == '\\' || char.IsWhiteSpace(value);

    private static Folded Fold(string text)
    {
        var kept = new char[text.Length];
        var map = new int[text.Length];
        var count = 0;
        for (var index = 0; index < text.Length; index++)
            if (!Dropped(text[index]))
            {
                kept[count] = text[index];
                map[count++] = index;
            }
        return new(new string(kept, 0, count), map);
    }

    // Shared runs of characters vote for where the pattern would start; only the best few places
    // are then aligned, so the cost stays linear in the file size.
    private static Match? Find(string text, string pattern)
    {
        var exact = text.IndexOf(pattern, StringComparison.Ordinal);
        if (exact >= 0)
            return new(exact, exact + pattern.Length, 0);

        // Longer runs for longer patterns: short ones are everywhere in a large, regular file.
        var size = Math.Clamp(pattern.Length / 6, MinPattern, 12);
        var grams = new Dictionary<ulong, List<int>>();
        foreach (var (position, key) in Runs(pattern, size))
        {
            if (!grams.TryGetValue(key, out var positions))
                grams[key] = positions = [];
            positions.Add(position);
        }
        var hits = new Dictionary<ulong, int>();
        foreach (var (_, key) in Runs(text, size))
            if (grams.ContainsKey(key))
                hits[key] = hits.GetValueOrDefault(key) + 1;
        var votes = new Dictionary<int, double>();
        foreach (var (at, key) in Runs(text, size))
        {
            if (!grams.TryGetValue(key, out var positions))
                continue;
            var count = hits[key];
            // Runs found all over either side say nothing about the place.
            if (count > MaxGramHits || positions.Count > MaxGramHits)
                continue;
            foreach (var position in positions)
            {
                var bucket = (int)Math.Floor((at - position) / (double)Bucket);
                votes[bucket] = votes.GetValueOrDefault(bucket) + 1.0 / count;
            }
        }

        var tried = new List<int>();
        Match? best = null;
        foreach (
            var (bucket, _) in votes
                .Select(pair => (pair.Key, pair.Value + votes.GetValueOrDefault(pair.Key + 1)))
                .OrderByDescending(pair => pair.Item2)
                .ThenBy(pair => pair.Key)
        )
        {
            if (tried.Any(other => Math.Abs(other - bucket) <= 2))
                continue;
            tried.Add(bucket);
            if (
                Align(text, pattern, (bucket + 1) * Bucket) is { } match
                && (best is null || match.Distance < best.Value.Distance)
            )
                best = match;
            if (tried.Count == 3)
                break;
        }
        return best is { } found && found.Distance <= pattern.Length * (1 - Threshold)
            ? found
            : null;
    }

    // Every run of `size` characters with its position and a rolling hash.
    private static IEnumerable<(int Position, ulong Hash)> Runs(string text, int size)
    {
        const ulong Factor = 1_000_003;
        ulong hash = 0,
            leading = 1;
        for (var index = 1; index < size; index++)
            leading *= Factor;
        for (var index = 0; index < text.Length; index++)
        {
            if (index >= size)
                hash -= text[index - size] * leading;
            hash = hash * Factor + text[index];
            if (index >= size - 1)
                yield return (index - size + 1, hash);
        }
    }

    // Edit distance of the pattern against any substring near `expected`, within a diagonal band.
    private static Match? Align(string text, string pattern, int expected)
    {
        var length = pattern.Length;
        var slack = Math.Clamp(length / 8, 16, 256);
        var band = slack + Bucket;
        var origin = Math.Clamp(expected - band, 0, text.Length);
        var offset = expected - origin;
        var columns = Math.Min(text.Length, expected + length + band) - origin;
        var width = 2 * band + 1;
        const int Far = int.MaxValue / 2;
        const byte Diagonal = 0,
            Skip = 1,
            Extra = 2;
        var previous = new int[width];
        var current = new int[width];
        var steps = new byte[(length + 1) * width];
        for (var k = 0; k < width; k++)
        {
            var column = offset - band + k;
            previous[k] = column >= 0 && column <= columns ? 0 : Far;
        }
        for (var row = 1; row <= length; row++)
        {
            for (var k = 0; k < width; k++)
            {
                var column = row + offset - band + k;
                var cost = Far;
                byte step = Skip;
                if (column >= 0 && column <= columns)
                {
                    if (column > 0)
                    {
                        cost =
                            previous[k] + (pattern[row - 1] == text[origin + column - 1] ? 0 : 1);
                        step = Diagonal;
                    }
                    if (k + 1 < width && previous[k + 1] + 1 < cost)
                    {
                        cost = previous[k + 1] + 1;
                        step = Skip;
                    }
                    if (k > 0 && current[k - 1] + 1 < cost)
                    {
                        cost = current[k - 1] + 1;
                        step = Extra;
                    }
                }
                current[k] = cost;
                steps[row * width + k] = step;
            }
            (previous, current) = (current, previous);
        }

        // Among equal ends, the one giving the passage the pattern's length.
        var end = -1;
        var distance = Far;
        for (var k = 0; k < width; k++)
            if (
                previous[k] < distance
                || previous[k] == distance && end >= 0 && Math.Abs(k - band) < Math.Abs(end - band)
            )
            {
                distance = previous[k];
                end = k;
            }
        if (end < 0)
            return null;
        var at = end;
        for (var row = length; row > 0; )
            switch (steps[row * width + at])
            {
                case Diagonal:
                    row--;
                    break;
                case Skip:
                    row--;
                    at++;
                    break;
                default:
                    at--;
                    break;
            }
        var start = origin + offset - band + at;
        var stop = origin + length + offset - band + end;
        return stop > start ? new(start, stop, distance) : null;
    }

    private static bool Break(char value) => value is '\r' or '\n';

    private static int LineStart(string content, int offset)
    {
        while (offset > 0 && !Break(content[offset - 1]))
            offset--;
        return offset;
    }

    private static int LineEnd(string content, int offset)
    {
        while (offset < content.Length && !Break(content[offset]))
            offset++;
        return offset;
    }

    private static string[] Lines(string text) =>
        text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');

    private static string Describe(string content, string oldText, int start, int end)
    {
        // The match begins and ends on kept characters; take in the whitespace and backslashes
        // oldText has at its ends, without crossing a line break.
        if (Dropped(oldText[0]))
            while (start > 0 && Dropped(content[start - 1]) && !Break(content[start - 1]))
                start--;
        if (Dropped(oldText[^1]))
            while (end < content.Length && Dropped(content[end]) && !Break(content[end]))
                end++;
        var closed = Break(oldText[^1]);
        var wanted = Lines(oldText);
        if (closed)
            wanted = wanted[..^1];

        // The passage is the whole lines of the match, plus one for each blank line at either end
        // of oldText, which the match itself never covers.
        var from = LineStart(content, start);
        var to = LineEnd(content, end - 1);
        for (var index = 0; index < wanted.Length && from > 0; index++)
        {
            if (wanted[index].Trim().Length > 0)
                break;
            var pair = from > 1 && content[from - 2] == '\r' && content[from - 1] == '\n';
            from = LineStart(content, from - (pair ? 2 : 1));
        }
        for (var index = wanted.Length - 1; index >= 0; index--)
        {
            var below = to + (content.AsSpan(to).StartsWith("\r\n") ? 2 : 1);
            if (wanted[index].Trim().Length > 0 || below >= content.Length)
                break;
            to = LineEnd(content, below);
        }
        var passage = Lines(content[from..to]);
        var first = 1;
        for (var index = 0; index < from; index++)
            if (content[index] == '\n' || content[index] == '\r' && content[index + 1] != '\n')
                first++;

        var oneLine = wanted.Length == 1 && passage.Length == 1;
        var output = new StringBuilder(Base);
        output.Append("\nClosest passage in the file, ");
        output.Append(
            passage.Length == 1 ? $"line {first}" : $"lines {first}–{first + passage.Length - 1}"
        );
        output.Append(" (nothing was changed):");
        for (var index = 0; index < passage.Length; index++)
        {
            if (passage.Length > 2 * PassageEdge && index == PassageEdge)
            {
                output.Append($"\n… {passage.Length - 2 * PassageEdge} lines not shown …");
                index = passage.Length - PassageEdge;
            }
            output.Append($"\n{first + index}| ");
            output.Append(Clip(passage[index], oneLine ? start - from : 0));
        }
        output.Append("\nDifferences:");

        // Only the line breaks oldText covers: those inside the passage, and the one after it
        // when oldText ends with a break.
        var covered = content.AsSpan(from, (closed ? Math.Min(content.Length, to + 2) : to) - from);
        var crlf = covered.Contains("\r\n", StringComparison.Ordinal);
        var endings =
            oldText.Contains('\n')
            && covered.Contains('\n')
            && crlf != oldText.Contains("\r\n", StringComparison.Ordinal);
        if (endings)
            output.Append(
                crlf
                    ? "\n- Line endings: the file uses CRLF (\\r\\n) here, oldText uses LF."
                    : "\n- Line endings: oldText uses CRLF (\\r\\n), the file uses LF here."
            );
        var backslashes = oldText.Count(value => value == '\\');
        var present = content.AsSpan(start, end - start).Count('\\');
        if (backslashes != present)
            output.Append(
                $"\n- Backslashes: oldText has {backslashes}, the file passage has {present}."
            );
        if (wanted.Length == 1 && passage.Length > 1)
            return output
                .Append("\n- oldText is one line; the file breaks this text across lines.")
                .ToString();
        // A one-line oldText is compared with the matching part of the line, to the line's end
        // when oldText ends with a break.
        if (oneLine)
            passage = [content[start..(closed ? to : Math.Min(end, to))]];
        if (Compare(output, passage, wanted, closed, first) == 0 && !endings)
            output.Append("\n- Only the line breaks differ.");
        return output.ToString();
    }

    // Walks both line by line, stepping over a single extra or missing line, and returns the
    // number of differing lines. The first and last lines of oldText may start and end inside a
    // line.
    private static int Compare(
        StringBuilder output,
        string[] file,
        string[] old,
        bool closed,
        int first
    )
    {
        bool Same(int i, int j)
        {
            var line = file[i];
            var wanted = old[j];
            if (old.Length > 1 && j == 0 && !(wanted.Length > 0 && char.IsWhiteSpace(wanted[0])))
                return line.EndsWith(wanted, StringComparison.Ordinal);
            if (old.Length > 1 && j == old.Length - 1 && !closed)
                return line.StartsWith(wanted, StringComparison.Ordinal);
            return line == wanted;
        }

        var found = 0;
        for (int i = 0, j = 0; i < file.Length || j < old.Length; )
        {
            if (i < file.Length && j < old.Length && Same(i, j))
            {
                i++;
                j++;
                continue;
            }
            var shown = ++found <= MaxDifferences;
            if (j >= old.Length || i + 1 < file.Length && Same(i + 1, j))
            {
                if (shown)
                    output
                        .Append($"\n- Line {first + i} is missing from oldText: ")
                        .Append(Clip(file[i], 0));
                i++;
            }
            else if (i >= file.Length || j + 1 < old.Length && Same(i, j + 1))
            {
                if (shown)
                    output.Append("\n- Only in oldText: ").Append(Clip(old[j], 0));
                j++;
            }
            else
            {
                if (shown)
                    Pair(output, first + i, file[i], old[j], j == 0);
                i++;
                j++;
            }
        }
        if (found > MaxDifferences)
            output.Append($"\n- … and {found - MaxDifferences} more differing lines.");
        return found;
    }

    private static void Pair(
        StringBuilder output,
        int number,
        string file,
        string old,
        bool opening
    )
    {
        var text = file.TrimStart();
        if (text.Length > 0 && text == old.TrimStart())
        {
            output.Append(
                $"\n- Line {number}: indentation differs: the file has {Whitespace(file[..^text.Length])}, oldText has {Whitespace(old[..^text.Length])}."
            );
            return;
        }
        // The first line of oldText may start after the file line's indentation.
        if (opening && old.Length > 0 && !char.IsWhiteSpace(old[0]))
            file = text;
        var at = 0;
        while (at < file.Length && at < old.Length && file[at] == old[at])
            at++;
        output.Append($"\n- Line {number}");
        if (Hidden(file, at) || Hidden(old, at))
            output.Append(
                $" (at character {at + 1} the file has {Name(file, at)}, oldText has {Name(old, at)})"
            );
        output.Append(":\n    file:    ").Append(Clip(file, at));
        output.Append("\n    oldText: ").Append(Clip(old, at));
    }

    private static string Whitespace(string value)
    {
        if (value.Length == 0)
            return "none";
        var parts = new List<string>();
        for (var index = 0; index < value.Length; )
        {
            var start = index;
            while (index < value.Length && value[index] == value[start])
                index++;
            var count = index - start;
            var name = value[start] switch
            {
                ' ' => "space",
                '\t' => "tab",
                var other => $"U+{(int)other:X4}",
            };
            parts.Add($"{count} {name}{(count == 1 ? "" : "s")}");
        }
        return parts.Count > 4 ? "mixed whitespace" : string.Join(" + ", parts);
    }

    // Characters that are easy to overlook or mistake for another one.
    private static bool Hidden(string line, int index) =>
        index < line.Length
        && (
            char.IsWhiteSpace(line[index])
            || char.IsControl(line[index])
            || line[index] > 127 && !char.IsLetterOrDigit(line[index])
        );

    private static string Name(string line, int index) =>
        index >= line.Length
            ? "the end of the line"
            : line[index] switch
            {
                ' ' => "a space",
                '\t' => "a tab",
                var value when Hidden(line, index) => $"U+{(int)value:X4}",
                var value => $"`{value}`",
            };

    // A long line is cut to the characters around `focus`.
    private static string Clip(string line, int focus)
    {
        if (line.Length <= Width)
            return line;
        var start = Math.Clamp(focus - Width / 4, 0, line.Length - Width);
        var end = start + Width;
        if (start > 0 && char.IsLowSurrogate(line[start]))
            start--;
        if (end < line.Length && char.IsLowSurrogate(line[end]))
            end++;
        return (start > 0 ? "…" : "") + line[start..end] + (end < line.Length ? "…" : "");
    }
}
