using System.Globalization;
using System.Text;

namespace Foxwarm.Sessions;

/// <summary>
/// Prepared first-run welcome for the main Agent's default Session. The text is a
/// packaged resource, chosen by client language with an English fallback.
/// </summary>
internal static class FirstRunWelcome
{
    internal const string English = "en";
    internal const string Chinese = "zh";

    // The simple-mode welcome topic's prepared name, in the welcome's language. It counts as
    // an automatic title: the first exchange there replaces it (SessionAutoTitle.ProvisionalName).
    internal static string Title(string language) => language == Chinese ? "欢迎" : "Welcome";

    internal static readonly IReadOnlySet<string> Titles = new HashSet<string>(StringComparer.Ordinal)
    {
        Title(English),
        Title(Chinese),
    };

    /// <summary>
    /// Chooses the welcome language. An explicit client locale wins; otherwise the
    /// Accept-Language preference with the highest weight among the available
    /// languages is used. Anything else falls back to English.
    /// </summary>
    internal static string Language(string? locale, string? acceptLanguage)
    {
        if (!string.IsNullOrWhiteSpace(locale))
            return Supported(locale) ?? English;
        string? best = null;
        var bestWeight = 0d;
        foreach (var entry in (acceptLanguage ?? "").Split(','))
        {
            var fields = entry.Split(';');
            var tag = fields[0].Trim();
            var weight = 1d;
            foreach (var parameter in fields.Skip(1))
            {
                var pair = parameter.Split('=', 2);
                if (
                    pair.Length == 2
                    && pair[0].Trim() == "q"
                    && double.TryParse(
                        pair[1].Trim(),
                        NumberStyles.Float,
                        CultureInfo.InvariantCulture,
                        out var parsed
                    )
                )
                    weight = parsed;
            }
            if (Supported(tag) is not { } language || weight <= bestWeight)
                continue;
            best = language;
            bestWeight = weight;
        }
        return best ?? English;
    }

    private static string? Supported(string tag)
    {
        var primary = tag.Trim().Split('-', '_')[0].ToLowerInvariant();
        return primary switch
        {
            "zh" => Chinese,
            "en" => English,
            _ => null,
        };
    }

    /// <summary>
    /// The welcome text; simple mode has its own plain welcome in both languages. A full-mode
    /// welcome without a master Node (a hosted tenant) has no computer Foxwarm is installed on:
    /// its own text points to sandboxes and connected computers instead.
    /// </summary>
    internal static async Task<string> TextAsync(
        string resourceRoot,
        string language,
        bool simple = false,
        bool masterNode = true
    )
    {
        var path = Path.Combine(
            resourceRoot,
            "templates",
            "main",
            "welcome",
            (simple ? "simple-" : masterNode ? "" : "hosted-")
                + (language == Chinese ? Chinese : English)
                + ".md"
        );
        return (await File.ReadAllTextAsync(path, Encoding.UTF8)).Trim();
    }
}
