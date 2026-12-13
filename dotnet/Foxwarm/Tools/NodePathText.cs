namespace Foxwarm.Tools;

/// <summary>
/// Path text on another Node, where Main cannot ask the filesystem: whether a path is absolute
/// (POSIX, or a Windows drive path) and the absolute form of a path against a known absolute
/// basis. Display and activity evidence only, never path or policy authority.
/// </summary>
internal static class NodePathText
{
    internal static bool IsAbsolute(string path) =>
        path.StartsWith('/')
        || path.Length >= 3
            && char.IsAsciiLetter(path[0])
            && path[1] == ':'
            && path[2] is '\\' or '/';

    /// <summary>
    /// The absolute path a path names, with `.` and `..` folded lexically: the path itself when
    /// absolute, else joined onto an absolute basis. Null when that is unknown here: no absolute
    /// basis, or a `~` path, which only the target's shell expands.
    /// </summary>
    internal static string? Absolute(string path, string? basis)
    {
        if (path.Contains('\0') || path.StartsWith('~'))
            return null;
        if (IsAbsolute(path))
            return Normalize(path);
        if (basis is null || !IsAbsolute(basis))
            return null;
        return Normalize(basis + (basis.StartsWith('/') ? "/" : "\\") + path);
    }

    // An absolute path with `.` and `..` folded (never above its root) and repeated separators
    // merged; a drive path is written with backslashes.
    private static string Normalize(string path)
    {
        var windows = !path.StartsWith('/');
        var separator = windows ? '\\' : '/';
        var root = windows ? path[..2] + separator : "/";
        var segments = new List<string>();
        foreach (
            var segment in path[root.Length..]
                .Split(windows ? ['\\', '/'] : ['/'], StringSplitOptions.RemoveEmptyEntries)
        )
        {
            if (segment == ".")
                continue;
            if (segment == "..")
            {
                if (segments.Count > 0)
                    segments.RemoveAt(segments.Count - 1);
                continue;
            }
            segments.Add(segment);
        }
        return root + string.Join(separator, segments);
    }
}
