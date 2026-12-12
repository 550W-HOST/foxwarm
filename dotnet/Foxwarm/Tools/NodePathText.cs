namespace Foxwarm.Tools;

/// <summary>
/// Path text on another Node, where Main cannot ask the filesystem: whether a path is absolute
/// (POSIX, or a Windows drive path) and the absolute form of a relative one against a known
/// absolute basis. Display and activity evidence only, never path or policy authority.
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
    /// The path itself when absolute; joined onto an absolute basis, with `.` and `..` folded,
    /// when relative; otherwise null, because the Node's own default directory is unknown here.
    /// </summary>
    internal static string? Absolute(string path, string? basis)
    {
        if (IsAbsolute(path))
            return path;
        if (basis is null || !IsAbsolute(basis) || path.Contains('\0'))
            return null;
        var windows = !basis.StartsWith('/');
        var separator = windows ? '\\' : '/';
        var root = windows ? basis[..2] + separator : "/";
        var segments = new List<string>();
        foreach (
            var segment in (basis[root.Length..] + separator + path).Split(
                windows ? ['\\', '/'] : ['/'],
                StringSplitOptions.RemoveEmptyEntries
            )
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
