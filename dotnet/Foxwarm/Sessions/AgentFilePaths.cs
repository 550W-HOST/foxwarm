using System.Text;

namespace Foxwarm.Sessions;

/// <summary>
/// The path syntax of the Agent file store. A path is relative and '/'-separated: no leading
/// '/', no backslash, no empty, '.' or '..' segment, no control character (NUL included), at
/// most 255 UTF-8 bytes per segment and 4,096 in total, and in Unicode normalization form C.
/// A path is stored exactly as given, so two spellings of one name can't name two files and no
/// later normalization can turn a stored name into a traversal. The empty path is the Agent's
/// own directory, which only the Agent lifecycle creates or removes.
/// </summary>
internal static class AgentFilePaths
{
    internal const int MaxPathBytes = 4096;
    internal const int MaxSegmentBytes = 255;

    private static readonly UTF8Encoding StrictUtf8 = new(false, throwOnInvalidBytes: true);

    /// <summary>Why <paramref name="path"/> isn't a store path, or null when it is one.</summary>
    internal static string? Problem(string? path, bool allowRoot = false)
    {
        if (path is null)
            return "it has an empty segment";
        if (path.Length == 0)
            return allowRoot ? null : "it has an empty segment";
        // Slash-rooted, drive-prefixed (`C:`, which a Windows file system resolves against a
        // drive rather than the base) or otherwise rooted on this platform.
        if (
            path[0] == '/'
            || path.Length >= 2 && path[1] == ':' && char.IsAsciiLetter(path[0])
            || Path.IsPathRooted(path)
        )
            return "absolute paths aren't allowed";
        if (path.Contains('\\'))
            return "backslashes aren't allowed";
        foreach (var character in path)
            if (char.IsControl(character))
                return "control characters aren't allowed";
        int bytes;
        try
        {
            bytes = StrictUtf8.GetByteCount(path);
        }
        catch (ArgumentException)
        {
            return "it isn't valid Unicode";
        }
        if (bytes > MaxPathBytes)
            return $"it is longer than {MaxPathBytes} bytes";
        if (!path.IsNormalized(NormalizationForm.FormC))
            return "it isn't in Unicode NFC form";
        foreach (var segment in path.Split('/'))
        {
            if (segment.Length == 0)
                return "it has an empty segment";
            if (segment is "." or "..")
                return "'.' and '..' segments aren't allowed";
            if (StrictUtf8.GetByteCount(segment) > MaxSegmentBytes)
                return $"a segment is longer than {MaxSegmentBytes} bytes";
        }
        return null;
    }

    /// <summary>The parent of a valid non-root path; the root's children have the root ("").</summary>
    internal static string Parent(string path)
    {
        var slash = path.LastIndexOf('/');
        return slash < 0 ? "" : path[..slash];
    }
}
