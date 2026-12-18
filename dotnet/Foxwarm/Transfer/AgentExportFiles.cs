using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Foxwarm.Tools;

namespace Foxwarm.Transfer;

internal static class AgentExportFiles
{
    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    internal static void CreatePrivateWindowsDirectory(string path)
    {
        using var identity = System.Security.Principal.WindowsIdentity.GetCurrent();
        var user =
            identity.User ?? throw new IOException("Cannot determine the export file owner.");
        var security = new System.Security.AccessControl.DirectorySecurity();
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(
            new System.Security.AccessControl.FileSystemAccessRule(
                user,
                System.Security.AccessControl.FileSystemRights.FullControl,
                System.Security.AccessControl.InheritanceFlags.ContainerInherit
                    | System.Security.AccessControl.InheritanceFlags.ObjectInherit,
                System.Security.AccessControl.PropagationFlags.None,
                System.Security.AccessControl.AccessControlType.Allow
            )
        );
        new DirectoryInfo(path).Create(security);
    }

    internal static string Destination(string value, string root, string folder)
    {
        if (!Path.IsPathFullyQualified(value))
            throw new InvalidDataException("The output must be an absolute Main server path.");
        if (new DirectoryInfo(value).LinkTarget != null)
            throw new IOException("The output already exists as a link.");
        var path = AuthorizationPaths.CanonicalPotential(
            Path.TrimEndingDirectorySeparator(Path.GetFullPath(value))
        );
        var parent = Path.GetDirectoryName(path);
        if (parent is null || !Directory.Exists(parent))
            throw new DirectoryNotFoundException("The output parent must already exist.");
        foreach (var source in new[] { root, folder })
        {
            var relative = Path.GetRelativePath(
                AuthorizationPaths.CanonicalPotential(source),
                path
            );
            if (
                !Path.IsPathRooted(relative)
                && relative != ".."
                && !relative.StartsWith(
                    ".." + Path.DirectorySeparatorChar,
                    StringComparison.Ordinal
                )
            )
                throw new InvalidDataException(
                    "Choose an output outside the source installation and Agent directory."
                );
        }
        if (Path.Exists(path) || Path.Exists(path + ".report.json"))
            throw new IOException("The output or its report already exists.");
        return path;
    }

    internal static void Publish(string staging, string target)
    {
        if (OperatingSystem.IsWindows())
        {
            Directory.Move(staging, target);
            return;
        }
        var result =
            OperatingSystem.IsLinux() ? RenameNoReplace(-100, staging, -100, target, 1)
            : OperatingSystem.IsMacOS() ? RenameExclusive(staging, target, 4)
            : throw new PlatformNotSupportedException(
                "Exclusive directory publication is unavailable."
            );
        if (result != 0)
            throw new IOException(
                "Cannot publish the exported directory.",
                new Win32Exception(Marshal.GetLastPInvokeError())
            );
    }

    [DllImport("libc", EntryPoint = "renameat2", SetLastError = true)]
    private static extern int RenameNoReplace(
        int fromDir,
        string from,
        int toDir,
        string to,
        uint flags
    );

    [DllImport("libc", EntryPoint = "renamex_np", SetLastError = true)]
    private static extern int RenameExclusive(string from, string to, uint flags);

    internal static string? FolderExclusion(FileSystemInfo info, string agent, string relative)
    {
        if (info.LinkTarget is not null || info.Attributes.HasFlag(FileAttributes.ReparsePoint))
            return "Symbolic link or reparse point.";
        if (
            relative.Any(char.IsControl)
            || relative.Contains('\\')
            || !relative.IsNormalized()
            || (relative.Length >= 2 && char.IsAsciiLetter(relative[0]) && relative[1] == ':')
            || Encoding.UTF8.GetByteCount(relative) + Encoding.UTF8.GetByteCount(agent) > 2560
            || Encoding.UTF8.GetByteCount(info.Name) > 255
        )
            return "Unsupported Agent file path.";
        if (info is DirectoryInfo)
            return relative is "tmp" or ".temp" ? "Temporary Agent directory." : null;
        if (info is not FileInfo file || !WorkspaceTools.RegularFile(info.FullName))
            return "Not a regular file.";
        if (
            !OperatingSystem.IsWindows()
            && (
                File.GetUnixFileMode(info.FullName)
                & (UnixFileMode.UserExecute | UnixFileMode.GroupExecute | UnixFileMode.OtherExecute)
            ) != 0
        )
            return "Executable file.";
        return file.Length > 64L * 1024 * 1024 ? "Larger than the per-file limit." : null;
    }

    // Resolve directory links (including /tmp on macOS), never the final component.
    internal static string ResolveParent(string input)
    {
        var path = Path.GetFullPath(input);
        return Path.GetDirectoryName(path) is { } parent
            ? Path.Combine(AuthorizationPaths.CanonicalPotential(parent), Path.GetFileName(path))
            : path;
    }

    internal static FileStream OpenRegular(string path)
    {
        if (
            !WorkspaceTools.RegularFile(path)
            || new FileInfo(path).LinkTarget is not null
            || Path.GetFullPath(path) != AuthorizationPaths.CanonicalPotential(path)
        )
            throw new IOException("Export source is not an ordinary file: " + path);
        var input = File.OpenRead(path);
        if (WorkspaceTools.RegularFileHandle(input, path))
            return input;
        input.Dispose();
        throw new IOException("Export source changed: " + path);
    }

    internal static string Digest(string path)
    {
        using var input = OpenRegular(path);
        return Convert.ToHexStringLower(SHA256.HashData(input));
    }
}
