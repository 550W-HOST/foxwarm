using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm.Secrets;

internal sealed record KnownSecret(string Label, string Value);

// An immutable matcher for one generation of known values. Matching covers a fixed list
// of encodings (raw, JSON string escapes, percent-encoding, the stable core of base64 and
// base64url at each byte alignment, and hex), plus the other line breaks of a value
// with several lines and the lines of a private key; it is accident protection, not a guarantee against a process
// that deliberately transforms a value.
internal sealed partial class SecretRedactor
{
    internal const string MarkerPrefix = "[[FW_SECRET:";
    private const ulong HashBase = 1099511628211UL;
    private const int FilterBits = 16;

    private sealed record Pattern(string Text, string Label);

    internal static SecretRedactor Empty { get; } = new([]);

    private readonly Dictionary<ulong, Pattern[]> candidates = new();
    private readonly bool[] filter = new bool[1 << FilterBits];
    private readonly HashSet<string> exactValues = new(StringComparer.Ordinal);
    private readonly HashSet<string> labels = new(StringComparer.Ordinal);
    private readonly int window;
    private readonly ulong power = 1;

    internal SecretRedactor(IEnumerable<KnownSecret> secrets)
    {
        var patterns = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var secret in secrets)
        {
            // Values below the minimum length are neither masked nor treated as known.
            if (secret.Value.Length < SecretStore.MinimumRedactableLength)
                continue;
            exactValues.Add(secret.Value);
            var label = Label(secret.Label);
            labels.Add(label);
            foreach (var form in Forms(secret.Value).Concat(MultilineForms(secret.Value)))
                if (form.Length >= SecretStore.MinimumRedactableLength)
                    patterns.TryAdd(form, label);
        }
        if (patterns.Count == 0)
            return;
        window = patterns.Keys.Min(text => text.Length);
        for (var index = 1; index < window; index++)
            power = unchecked(power * HashBase);
        foreach (
            var group in patterns
                .Select(pair => new Pattern(pair.Key, pair.Value))
                .GroupBy(pattern => Hash(pattern.Text.AsSpan(0, window)))
        )
        {
            candidates[group.Key] = group
                .OrderByDescending(pattern => pattern.Text.Length)
                .ToArray();
            filter[Slot(group.Key)] = true;
        }
    }

    internal bool IsEmpty => candidates.Count == 0;


    // Whether a marker label stands for a value this matcher masks.
    internal bool HasLabel(string label) => labels.Contains(label);

    internal static string Marker(string label) => MarkerPrefix + label + "]]";

    // Labels appear inside markers; keep them to a marker-safe character set.
    internal static string Label(string label)
    {
        var builder = new StringBuilder(label.Length);
        foreach (var character in label)
            builder.Append(
                char.IsAsciiLetterOrDigit(character) || character is '.' or '_' or '-' or ':' or '/'
                    ? character
                    : '_'
            );
        return builder.Length == 0 ? "secret" : builder.ToString();
    }

    // Whether this exact text is a known value (used to drop inherited environment values).
    internal bool IsKnownValue(string value) => exactValues.Contains(value);

    internal bool Contains(string? text) => text is not null && Scan(text, false, null) is not null;

    internal string Redact(string text, ICollection<string>? hits = null) =>
        Scan(text, true, hits) ?? text;

    // Shorter starts say nothing about a value and are common in ordinary text.
    private const int MinimumPartialLength = 4;

    // Redacts text that is still being written, without its longest ending that is the start of a
    // known form. The ending is found in the text as written: once the finished lines of a key are
    // masked one by one, what is written of the next one no longer continues the whole key.
    internal string RedactUnfinished(string text, ICollection<string>? hits = null)
    {
        var end = PartialStart(text, 0);
        StringBuilder? output = null;
        var last = 0;
        while (last < end && Next(text, last) is { } match && match.Start < end)
        {
            output ??= new StringBuilder(text.Length);
            output.Append(text, last, match.Start - last).Append(Marker(match.Pattern.Label));
            if (hits is not null && !hits.Contains(match.Pattern.Label))
                hits.Add(match.Pattern.Label);
            last = match.Start + match.Pattern.Text.Length;
            // A complete value whose own ending starts another form: only what follows it counts.
            if (last > end)
                end = PartialStart(text, last);
        }
        return output is null ? text[..end] : output.Append(text, last, end - last).ToString();
    }

    // Where the longest ending of text[from..] that starts a known form begins; its length if none.
    private int PartialStart(string text, int from)
    {
        var longest = 0;
        foreach (var pattern in candidates.Values.SelectMany(group => group))
            for (
                var length = Math.Min(pattern.Text.Length - 1, text.Length - from);
                length >= MinimumPartialLength && length > longest;
                length--
            )
                if (text.AsSpan(text.Length - length).SequenceEqual(pattern.Text.AsSpan(0, length)))
                    longest = length;
        return text.Length - longest;
    }

    // Copy-on-write: returns the same node when nothing matched.
    internal JsonNode? Redact(JsonNode? node, ICollection<string>? hits = null)
    {
        if (IsEmpty || node is null || !Contains(node))
            return node;
        var copy = node.DeepClone();
        Replace(copy, hits);
        return copy;
    }

    internal JsonObject Redact(JsonObject node, ICollection<string>? hits = null) =>
        (JsonObject)Redact((JsonNode)node, hits)!;

    internal bool Contains(JsonNode? node)
    {
        switch (node)
        {
            case JsonObject obj:
                foreach (var (_, child) in obj)
                    if (Contains(child))
                        return true;
                return false;
            case JsonArray array:
                foreach (var child in array)
                    if (Contains(child))
                        return true;
                return false;
            case JsonValue value:
                return SessionWait.Text(value) is string text && Contains(text);
            default:
                return false;
        }
    }

    private void Replace(JsonNode node, ICollection<string>? hits)
    {
        switch (node)
        {
            case JsonObject obj:
                foreach (var key in obj.Select(pair => pair.Key).ToArray())
                {
                    if (obj[key] is JsonValue value && SessionWait.Text(value) is string text)
                    {
                        var redacted = Redact(text, hits);
                        if (!ReferenceEquals(redacted, text))
                            obj[key] = redacted;
                    }
                    else if (obj[key] is { } child)
                        Replace(child, hits);
                }
                break;
            case JsonArray array:
                for (var index = 0; index < array.Count; index++)
                {
                    if (array[index] is JsonValue value && SessionWait.Text(value) is string text)
                    {
                        var redacted = Redact(text, hits);
                        if (!ReferenceEquals(redacted, text))
                            array[index] = redacted;
                    }
                    else if (array[index] is { } child)
                        Replace(child, hits);
                }
                break;
        }
    }

    // Leftmost-longest, non-overlapping replacement with a rolling hash over the shortest
    // pattern length. Without build it only reports whether anything matched.
    private string? Scan(string text, bool build, ICollection<string>? hits)
    {
        StringBuilder? output = null;
        var last = 0;
        while (Next(text, last) is { } match)
        {
            if (!build)
                return text;
            output ??= new StringBuilder(text.Length);
            output.Append(text, last, match.Start - last).Append(Marker(match.Pattern.Label));
            if (hits is not null && !hits.Contains(match.Pattern.Label))
                hits.Add(match.Pattern.Label);
            last = match.Start + match.Pattern.Text.Length;
        }
        if (output is null)
            return null;
        output.Append(text, last, text.Length - last);
        return output.ToString();
    }

    // The first match at or after a position.
    private (int Start, Pattern Pattern)? Next(string text, int position)
    {
        if (IsEmpty || position + window > text.Length)
            return null;
        var hash = Hash(text.AsSpan(position, window));
        while (position + window <= text.Length)
        {
            if (
                filter[Slot(hash)]
                && candidates.TryGetValue(hash, out var group)
                && Match(text, position, group) is { } pattern
            )
                return (position, pattern);
            if (position + window < text.Length)
                hash = unchecked(
                    (hash - text[position] * power) * HashBase + text[position + window]
                );
            position++;
        }
        return null;
    }

    private static Pattern? Match(string text, int position, Pattern[] group)
    {
        foreach (var pattern in group)
            if (text.AsSpan(position).StartsWith(pattern.Text, StringComparison.Ordinal))
                return pattern;
        return null;
    }

    private static ulong Hash(ReadOnlySpan<char> text)
    {
        ulong hash = 0;
        foreach (var character in text)
            hash = unchecked(hash * HashBase + character);
        return hash;
    }

    private static int Slot(ulong hash) => (int)(hash >> (64 - FilterBits));

    internal static IEnumerable<string> Forms(string value)
    {
        yield return value;
        foreach (var json in JsonForms(value))
            yield return json;
        var percent = Uri.EscapeDataString(value);
        yield return percent;
        yield return LowerPercent(percent);
        var bytes = Encoding.UTF8.GetBytes(value);
        yield return Convert.ToHexStringLower(bytes);
        yield return Convert.ToHexString(bytes);
        // The characters of base64 that depend only on the value's own bytes, for each
        // position of its first byte within a 3-byte group.
        for (var skip = 0; skip < 3 && skip < bytes.Length; skip++)
        {
            var whole = (bytes.Length - skip) / 3 * 3;
            if (whole == 0)
                continue;
            var core = Convert.ToBase64String(bytes, skip, whole);
            yield return core;
            yield return core.Replace('+', '-').Replace('/', '_');
        }
    }

    private static IEnumerable<string> JsonForms(string value)
    {
        yield return JsonEncodedText.Encode(value, JsonText.Encoder).Value;
        yield return JsonEncodedText.Encode(value).Value;
    }

    private const int MinimumKeyLineLength = 20;

    // The first line of every OpenSSH private key encodes only this format name and the
    // cipher settings, so it is the same in unrelated keys.
    private const string OpenSshHeader = "b3BlbnNzaC1rZXktdjE";

    [GeneratedRegex(
        "-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----(.*?)-----END \\1-----",
        RegexOptions.Singleline | RegexOptions.CultureInvariant
    )]
    private static partial Regex PrivateKeyPattern();

    // Line breaks inside a key, also written as \n where the key is part of JSON.
    [GeneratedRegex(@"\r?\n|(?:\\+r)?\\+n", RegexOptions.CultureInvariant)]
    private static partial Regex KeyLineBreakPattern();

    [GeneratedRegex("^[A-Za-z0-9+/=]+$", RegexOptions.CultureInvariant)]
    private static partial Regex EncodedLinePattern();

    // Ways a value with several lines appears other than as stored: the whole value with other
    // line breaks or none and, for each private key in it, the encoded body alone or some of its
    // lines. Lines of anything else, such as a commit in an .env file or a certificate, are not
    // secret on their own, and a pattern for them would mask ordinary text everywhere.
    internal static IEnumerable<string> MultilineForms(string value)
    {
        var whole = SecretStore.NormalizeValue(value);
        yield return whole;
        // Each also as JSON writes it: tool arguments still being written are read that way.
        if (whole.Contains('\n'))
            foreach (var separator in new[] { "\n", "\r\n", " ", "" })
            {
                var form = whole.Replace("\n", separator);
                yield return form;
                foreach (var json in JsonForms(form))
                    yield return json;
            }
        foreach (Match key in PrivateKeyPattern().Matches(whole))
        {
            var lines = KeyLineBreakPattern()
                .Split(key.Groups[2].Value)
                .Select(line => line.Trim())
                .Where(line => EncodedLinePattern().IsMatch(line))
                .ToArray();
            // Joined, the lines include a last one that is too short on its own.
            foreach (var separator in new[] { "\n", "\r\n", "\\n", "\\r\\n", " ", "" })
                yield return string.Join(separator, lines);
            foreach (var line in lines)
                if (
                    line.Length >= MinimumKeyLineLength
                    && !(lines.Length > 1 && line.StartsWith(OpenSshHeader, StringComparison.Ordinal))
                )
                    yield return line;
        }
    }

    private static string LowerPercent(string text)
    {
        var builder = new StringBuilder(text);
        for (var index = 0; index + 2 < builder.Length; index++)
            if (builder[index] == '%')
            {
                builder[index + 1] = char.ToLowerInvariant(builder[index + 1]);
                builder[index + 2] = char.ToLowerInvariant(builder[index + 2]);
                index += 2;
            }
        return builder.ToString();
    }
}
