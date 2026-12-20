using System.Text.Json.Nodes;

namespace Foxwarm.Previews;

// Every name in the configured suffix is reserved, including malformed and unknown previews.
internal sealed class PreviewDomain(string suffix)
{
    internal const string Alphabet = "abcdefghijklmnopqrstuvwxyz234567";

    internal static PreviewDomain? Read(JsonObject? app)
    {
        if (app is null || !app.ContainsKey("previewDomain")) return null;
        if (app["previewDomain"] is not JsonValue value || !value.TryGetValue<string>(out var text)
            || text.Length > 189 || text.Split('.').Any(label => !Label(label)))
            throw new InvalidDataException("previewDomain must be a DNS suffix with room for a preview label.");
        var domain = new PreviewDomain(text.ToLowerInvariant());
        if (Uri.TryCreate((string?)app["url"], UriKind.Absolute, out var url) && domain.Contains(url.IdnHost))
            throw new InvalidDataException("The WebUI URL cannot be under previewDomain.");
        return domain;
    }

    private static bool Label(string value) => value.Length is > 0 and <= 63
        && value[0] != '-' && value[^1] != '-' && value.All(c => char.IsAsciiLetterOrDigit(c) || c == '-');

    internal bool Contains(string host)
    {
        host = host.TrimEnd('.');
        return host.Equals(suffix, StringComparison.OrdinalIgnoreCase) || host.EndsWith("." + suffix, StringComparison.OrdinalIgnoreCase);
    }

    internal (string Id, string? Slug)? Parse(string host, bool hosted)
    {
        host = host.TrimEnd('.').ToLowerInvariant();
        if (!host.EndsWith("." + suffix, StringComparison.Ordinal)) return null;
        var label = host[..^(suffix.Length + 1)];
        if (!Label(label) || label.Length < 10 || !label[..10].All(Alphabet.Contains)) return null;
        if (!hosted) return label.Length == 10 ? (label, null) : null;
        // The ID is fixed-width; valid tenant slugs may themselves contain '--'.
        return label.Length > 12 && label.AsSpan(10, 2).SequenceEqual("--") && Label(label[12..])
            ? (label[..10], label[12..]) : null;
    }

    internal string Host(string id, string? slug)
    {
        if (slug?.Length > 51) throw new InvalidOperationException("The tenant slug is too long for a preview hostname (maximum 51 characters).");
        return id + (slug == null ? "" : "--" + slug) + "." + suffix;
    }
}
