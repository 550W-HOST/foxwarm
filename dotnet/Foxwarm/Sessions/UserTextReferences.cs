using System.Text.RegularExpressions;

namespace Foxwarm.Sessions;

/// <summary>
/// References (`&lt;ref …&gt;`) a person picked in the WebUI composer, for places that show or
/// summarize user text in one line. The message itself keeps its tags. The wire form belongs to
/// packages/webui/src/messageReference.ts.
/// </summary>
internal static partial class UserTextReferences
{
    /// <summary>The text with each reference as its name; pasted blocks and quotes stay as they are.</summary>
    internal static string Names(string text) =>
        text.Contains("<ref ", StringComparison.Ordinal)
            ? Reference().Replace(text, match => Name(match) ?? match.Value)
            : text;

    private static string? Name(Match match)
    {
        if (match.Groups["session"] is { Success: true } session)
            return Unescape(match.Groups["name"].Value.Trim() is { Length: > 0 } name ? name : session.Value);
        if (match.Groups["model"] is { Success: true } model)
            return Unescape(model.Value);
        if (match.Groups["node"] is not { Success: true } node)
            return null;
        return match.Groups["path"] is { Success: true } path
            ? Unescape(node.Value) + ":" + WithoutTrailingSeparator(Unescape(path.Value))
            : Unescape(node.Value);
    }

    // `/work/app/` reads `/work/app`; a root (`/`, `C:\`) keeps its separator.
    private static string WithoutTrailingSeparator(string path) =>
        path.Length > 1 && path[^1] is '/' or '\\' && path.Length > 1 && path[^2] != ':' ? path[..^1] : path;

    private static string Unescape(string value) =>
        value
            .Replace("&quot;", "\"", StringComparison.Ordinal)
            .Replace("&lt;", "<", StringComparison.Ordinal)
            .Replace("&gt;", ">", StringComparison.Ordinal)
            .Replace("&amp;", "&", StringComparison.Ordinal);

    // Pasted blocks and quotes match first, so a tag inside one stays its content.
    [GeneratedRegex(
        """
            <pasted-text>(?:(?!<pasted-text>).)*?</pasted-text>
            |<quote[ ][^<>]*>(?:(?!</?quote\b).)*</quote>
            |<ref[ ]session="(?<session>[^"<>]{1,512})"(?:[ ]notify="true")?>(?<name>[^<>]{0,1024})</ref>
            |<ref[ ]node="(?<node>[^"<>]{1,256})"(?:[ ]path="(?<path>[^"<>]{1,8192})")?/>
            |<ref[ ]model="(?<model>[^"<>]{1,512})"/>
            """,
        RegexOptions.Singleline | RegexOptions.IgnorePatternWhitespace | RegexOptions.CultureInvariant
    )]
    private static partial Regex Reference();
}
