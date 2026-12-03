using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace Foxwarm.NodeApp;

// The outcome of one launchctl invocation.
internal sealed record NodeAppLaunchctlResult(int ExitCode, string Output);

// Start at login on macOS (design 3.4 and 2.5): the per-user LaunchAgent
// ~/Library/LaunchAgents/net.foxwarm.node.plist runs the app with --background at login,
// restarts it after a crash (KeepAlive.SuccessfulExit=false) and not after Quit or after a
// copy yielded to a running instance (both exit 0). Turning it on only writes the plist:
// bootstrapping it now would start a second copy, which would yield and exit. launchd loads it
// at the next login, so crash restart covers instances that launchd started.
//
// With FOXWARM_NODE_APP_DIR (tests and qualification) the plist lives in LaunchAgents below
// that directory, under a label derived from it, and passes the override on to the app, so a
// test never touches the user's own agent.
internal sealed class NodeAppLaunchAgent : INodeAppLoginStart
{
    internal const string ProductLabel = "net.foxwarm.node";
    internal const string BundleIdentifier = "net.foxwarm.node";
    internal const string BackgroundArgument = "--background";

    private readonly Func<IReadOnlyList<string>, NodeAppLaunchctlResult> launchctl;

    internal NodeAppLaunchAgent(
        string label,
        string plistPath,
        string executable,
        IReadOnlyDictionary<string, string> environment,
        Func<IReadOnlyList<string>, NodeAppLaunchctlResult>? launchctl = null
    )
    {
        Label = label;
        PlistPath = plistPath;
        Executable = executable;
        Environment = environment;
        this.launchctl = launchctl ?? RunLaunchctl;
    }

    internal string Label { get; }
    internal string PlistPath { get; }
    internal string Executable { get; }
    internal IReadOnlyDictionary<string, string> Environment { get; }

    // App Translocation runs a quarantined app from a random read-only path, so a plist
    // naming it would break at the next login.
    internal bool Translocated => IsTranslocated(Executable);

    internal static bool IsTranslocated(string path) =>
        path.Contains("/AppTranslocation/", StringComparison.Ordinal);

    internal static NodeAppLaunchAgent ForCurrentUser(string executable)
    {
        var root = System.Environment.GetEnvironmentVariable(NodeAppPaths.DirectoryOverride);
        if (!string.IsNullOrWhiteSpace(root))
        {
            root = Path.GetFullPath(root);
            var environment = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                [NodeAppPaths.DirectoryOverride] = root,
            };
            if (System.Environment.GetEnvironmentVariable(NodeAppStrings.LanguageOverride) is { Length: > 0 } language)
                environment[NodeAppStrings.LanguageOverride] = language;
            var label = TestLabel(root);
            return new(label, Path.Combine(root, "LaunchAgents", label + ".plist"), executable, environment);
        }
        var home = System.Environment.GetFolderPath(System.Environment.SpecialFolder.UserProfile);
        return new(
            ProductLabel,
            Path.Combine(home, "Library", "LaunchAgents", ProductLabel + ".plist"),
            executable,
            new Dictionary<string, string>()
        );
    }

    // net.foxwarm.node.test-<first 8 hex digits of SHA-256 of the directory>.
    internal static string TestLabel(string root) =>
        ProductLabel
        + ".test-"
        + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(root)))[..8];

    public bool IsEnabled => File.Exists(PlistPath);

    public void SetEnabled(bool enabled)
    {
        if (enabled)
        {
            if (Translocated)
                throw new NodeAppTranslocatedException();
            Write();
            return;
        }
        File.Delete(PlistPath);
        // A job launchd loaded at login keeps running this process; booting it out would
        // terminate it. It ends with this process and isn't loaded at the next login.
        if (Job() is { } job && job.Pid != System.Environment.ProcessId)
            launchctl(["bootout", Domain + "/" + Label]);
    }

    // After the first pairing (design Q11: on by default). A translocated app can't.
    public void ApplyDefault() => SetEnabled(true);

    // At start: when the agent is on and the app moved or was updated in another place,
    // point the plist at this executable again.
    internal bool Refresh()
    {
        if (!IsEnabled || Translocated)
            return false;
        string current;
        try
        {
            current = File.ReadAllText(PlistPath);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return false;
        }
        if (current == Plist())
            return false;
        Write();
        return true;
    }

    // Uninstall: deletes the plist and boots the job out. When launchd started this process,
    // bootout ends it, so the host calls this last.
    internal void Remove()
    {
        File.Delete(PlistPath);
        if (Job() is not null)
            launchctl(["bootout", Domain + "/" + Label]);
    }

    // Whether launchd has the job loaded, and its process while one runs (0 otherwise).
    internal (bool Loaded, int Pid)? Job()
    {
        var result = launchctl(["print", Domain + "/" + Label]);
        if (result.ExitCode != 0)
            return null;
        foreach (var line in result.Output.Split('\n'))
        {
            var trimmed = line.Trim();
            if (
                trimmed.StartsWith("pid = ", StringComparison.Ordinal)
                && int.TryParse(trimmed["pid = ".Length..], NumberStyles.None, CultureInfo.InvariantCulture, out var pid)
            )
                return (true, pid);
        }
        return (true, 0);
    }

    internal static string Domain => "gui/" + getuid().ToString(CultureInfo.InvariantCulture);

    internal string Plist()
    {
        var text = new StringBuilder();
        text.Append("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
        text.Append("<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n");
        text.Append("<plist version=\"1.0\">\n<dict>\n");
        Key(text, "Label").Append("  <string>").Append(Escape(Label)).Append("</string>\n");
        Key(text, "ProgramArguments").Append("  <array>\n");
        text.Append("    <string>").Append(Escape(Executable)).Append("</string>\n");
        text.Append("    <string>").Append(BackgroundArgument).Append("</string>\n");
        text.Append("  </array>\n");
        Key(text, "RunAtLoad").Append("  <true/>\n");
        Key(text, "KeepAlive").Append("  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>\n");
        Key(text, "LimitLoadToSessionType").Append("  <string>Aqua</string>\n");
        Key(text, "ProcessType").Append("  <string>Interactive</string>\n");
        // Login Items in System Settings shows the app's name and icon for the agent.
        Key(text, "AssociatedBundleIdentifiers").Append("  <array>\n    <string>").Append(BundleIdentifier).Append("</string>\n  </array>\n");
        if (Environment.Count > 0)
        {
            Key(text, "EnvironmentVariables").Append("  <dict>\n");
            foreach (var (key, value) in Environment.OrderBy(pair => pair.Key, StringComparer.Ordinal))
                text.Append("    <key>").Append(Escape(key)).Append("</key>\n    <string>").Append(Escape(value)).Append("</string>\n");
            text.Append("  </dict>\n");
        }
        text.Append("</dict>\n</plist>\n");
        return text.ToString();
    }

    private void Write()
    {
        var directory = Path.GetDirectoryName(PlistPath)!;
        Directory.CreateDirectory(directory);
        var temporary = PlistPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, Plist(), new UTF8Encoding(false));
            File.Move(temporary, PlistPath, overwrite: true);
        }
        finally
        {
            File.Delete(temporary);
        }
    }

    private static StringBuilder Key(StringBuilder text, string key) => text.Append("  <key>").Append(key).Append("</key>\n");

    private static string Escape(string value) =>
        value.Replace("&", "&amp;", StringComparison.Ordinal)
            .Replace("<", "&lt;", StringComparison.Ordinal)
            .Replace(">", "&gt;", StringComparison.Ordinal);

    private static NodeAppLaunchctlResult RunLaunchctl(IReadOnlyList<string> arguments)
    {
        var start = new ProcessStartInfo("/bin/launchctl")
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        foreach (var argument in arguments)
            start.ArgumentList.Add(argument);
        try
        {
            using var process = Process.Start(start)!;
            var output = process.StandardOutput.ReadToEndAsync();
            var errors = process.StandardError.ReadToEndAsync();
            if (!process.WaitForExit(10_000))
            {
                process.Kill();
                return new(-1, "");
            }
            return new(process.ExitCode, output.GetAwaiter().GetResult() + errors.GetAwaiter().GetResult());
        }
        catch (Exception error) when (error is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            return new(-1, "");
        }
    }

    [DllImport("libc")]
    private static extern uint getuid();
}

// Start at login can't be turned on while macOS runs the app translocated.
internal sealed class NodeAppTranslocatedException()
    : InvalidOperationException("The app runs from a translocated location.");
