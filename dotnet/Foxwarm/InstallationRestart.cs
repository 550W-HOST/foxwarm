using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Foxwarm;

/// <summary>
/// How the user restarts this installation, for the settings that need it: the way it was
/// installed and, where one command does it, that command. Main never restarts itself:
/// most installations have nothing that would start it again.
/// </summary>
/// <param name="Kind">
/// <c>desktop-windows</c>, <c>desktop-macos</c>, <c>container</c>, <c>terminal</c> (a POSIX
/// shell), <c>powershell</c>, <c>foreground</c> (<c>foxwarmctl run</c> in an open terminal; the
/// command starts it again there) or <c>unknown</c>; the WebUI has the wording for each.
/// </param>
internal sealed partial record InstallationRestart(string Kind, string? Command = null)
{
    internal JsonObject ToJson() => new() { ["kind"] = Kind, ["command"] = Command };

    internal static InstallationRestart Detect(string root, bool desktop, bool container) =>
        desktop ? new(OperatingSystem.IsMacOS() ? "desktop-macos" : "desktop-windows")
        : container
            ? Container(
                File.Exists("/run/.containerenv"),
                Environment.GetEnvironmentVariable("KUBERNETES_SERVICE_HOST") is not null
            )
        : (
            OperatingSystem.IsLinux()
            && Environment.GetEnvironmentVariable("SYSTEMD_EXEC_PID")
                == Environment.ProcessId.ToString(System.Globalization.CultureInfo.InvariantCulture)
                ? Systemd(File.ReadAllText("/proc/self/cgroup"))
                : null
        ) ?? Launcher(
            root,
            OperatingSystem.IsWindows(),
            StartedByControlScript(root),
            terminal: !Console.IsInputRedirected
        );

    // `foxwarmctl start` records Main in its PID file, or on Windows gives it a control pipe;
    // `foxwarmctl run` does neither, and then stop and restart can't find it.
    private static bool StartedByControlScript(string root)
    {
        if (OperatingSystem.IsWindows())
            return !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("FOXWARM_WINDOWS_CONTROL_PIPE"));
        try
        {
            return File.ReadAllText(Path.Combine(root, "foxwarm.pid")).Trim()
                == Environment.ProcessId.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    // The documented `docker run` and the repository's Compose file both name it `foxwarm`.
    internal static InstallationRestart Container(bool podman, bool orchestrated) =>
        orchestrated
            ? new("unknown")
            : new("container", (podman ? "podman" : "docker") + " restart foxwarm");

    /// <summary>The unit Main is the main process of, from <c>/proc/self/cgroup</c>.</summary>
    internal static InstallationRestart? Systemd(string cgroup)
    {
        var path = cgroup.Split('\n').Select(line => line.Split(':', 3)).FirstOrDefault(parts => parts is ["0", "", _])?[2].Trim();
        var unit = path?.Split('/').LastOrDefault();
        return unit?.EndsWith(".service", StringComparison.Ordinal) != true ? null
            : new(
                "terminal",
                (path!.Contains("/user@", StringComparison.Ordinal) ? "systemctl --user" : "sudo systemctl")
                    + " restart "
                    + Quote(unit[..^".service".Length], windows: false)
            );
    }

    /// <summary>A release package's control script, or a source checkout's npm script.</summary>
    /// <param name="controlled">The control script started this Main and can stop it.</param>
    /// <param name="terminal">Main runs in an open terminal.</param>
    internal static InstallationRestart Launcher(string root, bool windows, bool controlled, bool terminal)
    {
        var control = Path.Combine(root, windows ? "foxwarmctl.cmd" : "foxwarmctl");
        if (File.Exists(control) && File.Exists(Path.Combine(root, "runtime", "current", "release.json")))
        {
            var script = windows ? $"& {Quote(control, windows)}" : Quote(control, windows);
            return controlled ? new(windows ? "powershell" : "terminal", script + " restart")
                : terminal ? new("foreground", script + " run")
                : new("unknown");
        }
        if (HostPaths.IsSourceCheckout(root) && File.Exists(Path.Combine(root, "scripts", "restart.sh")))
            return windows
                ? new("powershell", $"Set-Location -LiteralPath {Quote(root, windows)} -ErrorAction Stop; npm run restart:windows")
                : new("terminal", $"cd {Quote(root, windows)} && npm run restart");
        return new("unknown");
    }

    private static string Quote(string value, bool windows) =>
        windows ? "'" + value.Replace("'", "''") + "'"
        : Plain().IsMatch(value) ? value
        : "'" + value.Replace("'", "'\\''") + "'";

    [GeneratedRegex(@"^[\w./@:+-]+$")]
    private static partial Regex Plain();
}
