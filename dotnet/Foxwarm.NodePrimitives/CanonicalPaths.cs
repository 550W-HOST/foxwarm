namespace Foxwarm.Tools;

/// <summary>
/// The physical location a path names on this machine, shared by Main and the Node client:
/// every symbolic link followed, and components that do not exist yet kept below the nearest
/// existing parent.
/// </summary>
internal static class CanonicalPaths
{
    private const int MaxLinks = 64;

    private static readonly char[] separators =
        [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar];

    internal static string Potential(string path)
    {
        // The callers' own path text is folded lexically, as the file APIs that use it do. A
        // link's text is not: the filesystem follows `link/..` to the parent of the link's target.
        var full = Path.GetFullPath(path);
        var current = Path.GetPathRoot(full)!;
        var pending = new Stack<string>();
        void Push(string text)
        {
            foreach (var segment in text.Split(separators, StringSplitOptions.RemoveEmptyEntries).Reverse())
                pending.Push(segment);
        }
        Push(full[current.Length..]);
        var links = 0;
        while (pending.TryPop(out var segment))
        {
            if (segment == ".")
                continue;
            if (segment == "..")
            {
                current = Path.GetDirectoryName(current) ?? current;
                continue;
            }
            var next = Path.Combine(current, segment);
            if (new FileInfo(next).LinkTarget is { } link)
            {
                if (++links > MaxLinks)
                    throw new IOException("Symlink cycle in authorization path.");
                if (Path.IsPathRooted(link))
                    current = Path.GetPathRoot(Path.GetFullPath(link, current))!;
                Push(link[Path.GetPathRoot(link)!.Length..]);
                continue;
            }
            try
            {
                _ = File.GetAttributes(next);
            }
            catch (Exception error)
                when (error is FileNotFoundException or DirectoryNotFoundException) { }
            current = next;
        }
        return Path.TrimEndingDirectorySeparator(current);
    }
}
