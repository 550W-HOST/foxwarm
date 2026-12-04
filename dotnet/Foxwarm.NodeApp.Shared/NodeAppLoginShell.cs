using System.Diagnostics;
using System.Globalization;
using System.Text;

namespace Foxwarm.NodeApp;

// The environment commands and terminals start from (design 2.6). An app started by launchd
// or Finder gets PATH=/usr/bin:/bin:/usr/sbin:/sbin and none of the user's shell setup, so
// Homebrew and version-manager tools wouldn't be found. The macOS host resolves the login
// shell's environment once at start and on every Resume, as editors do for GUI launches.
internal sealed record NodeAppEnvironment(IReadOnlyDictionary<string, string> Variables, string? Failure)
{
    internal bool Resolved => Failure is null;
}

internal static class NodeAppLoginShell
{
    internal static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(10);

    // Directories the fallback puts in front of PATH: Homebrew on Apple silicon, then Intel.
    internal static readonly string[] FallbackPath = ["/opt/homebrew/bin", "/usr/local/bin"];

    // Variables that describe the resolving shell process rather than the user's setup.
    private static readonly HashSet<string> ShellOwn = new(StringComparer.Ordinal) { "PWD", "OLDPWD", "SHLVL", "_" };

    // Runs `$SHELL -l -i -c 'env -0 > <owner-only file>'` with stdin closed. The variables go
    // to a file rather than stdout, so output of startup files can't be mistaken for them, and
    // a background process started by a startup file that keeps stdout open can't delay the
    // result. On any failure (no shell, a timeout, a nonzero exit, no output) the fallback is
    // returned with the reason.
    internal static async Task<NodeAppEnvironment> Resolve(
        string? shell,
        IReadOnlyDictionary<string, string> process,
        string workingDirectory,
        TimeSpan timeout,
        CancellationToken cancellation = default
    )
    {
        if (string.IsNullOrWhiteSpace(shell) || !Path.IsPathRooted(shell) || !File.Exists(shell))
            return Fallback(process, "no_shell");
        var output = Path.Combine(Path.GetTempPath(), "foxwarm-node-env-" + Guid.NewGuid().ToString("N"));
        try
        {
            var created = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write };
            if (!OperatingSystem.IsWindows())
                created.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            new FileStream(output, created).Dispose();
            var start = new ProcessStartInfo(shell)
            {
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = Directory.Exists(workingDirectory) ? workingDirectory : "/",
            };
            foreach (var argument in new[] { "-l", "-i", "-c", Script(output) })
                start.ArgumentList.Add(argument);
            start.Environment.Clear();
            foreach (var (key, value) in process)
                start.Environment[key] = value;
            using var child = Process.Start(start) ?? throw new InvalidOperationException();
            child.StandardInput.Close();
            // Startup files may print; their output is read and dropped, never awaited.
            _ = Discard(child.StandardOutput.BaseStream);
            _ = Discard(child.StandardError.BaseStream);
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            limit.CancelAfter(timeout);
            try
            {
                await child.WaitForExitAsync(limit.Token);
            }
            catch (OperationCanceledException)
            {
                try
                {
                    child.Kill(entireProcessTree: true);
                }
                catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception) { }
                return Fallback(process, cancellation.IsCancellationRequested ? "cancelled" : "timeout");
            }
            if (child.ExitCode != 0)
                return Fallback(process, "exit_" + child.ExitCode.ToString(CultureInfo.InvariantCulture));
            var parsed = Parse(await File.ReadAllBytesAsync(output, cancellation));
            return parsed.Count == 0 ? Fallback(process, "empty") : new(Merge(process, parsed), null);
        }
        catch (Exception error) when (error is System.ComponentModel.Win32Exception or InvalidOperationException or IOException or UnauthorizedAccessException)
        {
            return Fallback(process, "start_failed");
        }
        finally
        {
            try
            {
                File.Delete(output);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
    }

    // env -0 exists on macOS and in GNU coreutils; the redirection is valid in sh, zsh, bash and fish.
    internal static string Script(string output) => "env -0 > '" + output.Replace("'", "'\\''", StringComparison.Ordinal) + "'";

    // NUL-separated NAME=value entries; anything without a name is skipped.
    internal static Dictionary<string, string> Parse(byte[] output)
    {
        var variables = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var entry in new UTF8Encoding(false, false).GetString(output).Split('\0'))
        {
            var equals = entry.IndexOf('=', StringComparison.Ordinal);
            if (equals > 0)
                variables[entry[..equals]] = entry[(equals + 1)..];
        }
        return variables;
    }

    // The login shell's variables over the process environment, without the shell's own.
    internal static Dictionary<string, string> Merge(IReadOnlyDictionary<string, string> process, IReadOnlyDictionary<string, string> shell)
    {
        var merged = new Dictionary<string, string>(process, StringComparer.Ordinal);
        foreach (var (key, value) in shell)
            merged[key] = value;
        foreach (var key in ShellOwn)
            merged.Remove(key);
        return merged;
    }

    // The process environment with the conventional tool directories in front of PATH.
    internal static NodeAppEnvironment Fallback(IReadOnlyDictionary<string, string> process, string failure)
    {
        var merged = new Dictionary<string, string>(process, StringComparer.Ordinal);
        var path = merged.TryGetValue("PATH", out var current) && current.Length > 0 ? current : "/usr/bin:/bin:/usr/sbin:/sbin";
        var parts = path.Split(':', StringSplitOptions.RemoveEmptyEntries).ToList();
        var missing = FallbackPath.Where(directory => !parts.Contains(directory, StringComparer.Ordinal));
        merged["PATH"] = string.Join(':', missing.Concat(parts));
        return new(merged, failure);
    }

    internal static Dictionary<string, string> ProcessEnvironment()
    {
        var variables = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (System.Collections.DictionaryEntry entry in Environment.GetEnvironmentVariables())
            if (entry.Key is string key && entry.Value is string value)
                variables[key] = value;
        return variables;
    }

    private static async Task Discard(Stream stream)
    {
        var buffer = new byte[4096];
        try
        {
            while (await stream.ReadAsync(buffer) > 0) { }
        }
        catch (Exception error) when (error is IOException or ObjectDisposedException) { }
    }
}
