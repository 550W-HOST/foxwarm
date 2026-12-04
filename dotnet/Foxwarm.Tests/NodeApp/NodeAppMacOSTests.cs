using System.Text;
using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

// The macOS host's platform-neutral pieces in the shared layer: the login-shell environment,
// the LaunchAgent, the More submenu and the macOS dialogs. The shell tests run real POSIX shells.
public sealed class NodeAppMacOSTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 3, 12, 0, 0, TimeSpan.Zero);

    [Fact]
    public void Login_shell_variables_are_NUL_separated_and_may_span_lines()
    {
        var output = Encoding.UTF8.GetBytes(
            "PATH=/opt/homebrew/bin:/usr/bin\0"
                + "MULTI=line one\nline two\0"
                + "EMPTY=\0"
                + "EQUALS=a=b\0"
                + "=no name\0"
                + "not a variable\0"
        );
        var parsed = NodeAppLoginShell.Parse(output);
        Assert.Equal("/opt/homebrew/bin:/usr/bin", parsed["PATH"]);
        Assert.Equal("line one\nline two", parsed["MULTI"]);
        Assert.Equal("", parsed["EMPTY"]);
        Assert.Equal("a=b", parsed["EQUALS"]);
        Assert.Equal(4, parsed.Count);
        Assert.Empty(NodeAppLoginShell.Parse([]));
        Assert.Equal("env -0 > '/tmp/it'\\''s'", NodeAppLoginShell.Script("/tmp/it's"));
    }

    [Fact]
    public void Merge_prefers_the_shell_and_drops_the_shells_own_variables()
    {
        var merged = NodeAppLoginShell.Merge(
            new Dictionary<string, string> { ["PATH"] = "/usr/bin", ["KEEP"] = "1", ["PWD"] = "/" },
            new Dictionary<string, string> { ["PATH"] = "/opt/homebrew/bin:/usr/bin", ["SHLVL"] = "2", ["_"] = "/usr/bin/env", ["OLDPWD"] = "/x" }
        );
        Assert.Equal(new Dictionary<string, string> { ["PATH"] = "/opt/homebrew/bin:/usr/bin", ["KEEP"] = "1" }, merged);
    }

    [Fact]
    public void Fallback_puts_the_conventional_tool_directories_first_once()
    {
        var fallback = NodeAppLoginShell.Fallback(new Dictionary<string, string> { ["PATH"] = "/usr/bin:/bin:/usr/local/bin" }, "timeout");
        Assert.False(fallback.Resolved);
        Assert.Equal("timeout", fallback.Failure);
        Assert.Equal("/opt/homebrew/bin:/usr/bin:/bin:/usr/local/bin", fallback.Variables["PATH"]);
        Assert.Equal(
            "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            NodeAppLoginShell.Fallback(new Dictionary<string, string>(), "no_shell").Variables["PATH"]
        );
    }

    [Fact]
    public async Task Resolve_reads_a_real_login_shell_with_its_startup_files()
    {
        using var root = new TempDirectory();
        var home = Path.Combine(root.Path, "home");
        Directory.CreateDirectory(home);
        // bash -l reads .bash_profile. It prints, and it leaves a process holding stdout open,
        // like an agent started from a startup file; neither may delay or spoil the result.
        await File.WriteAllTextAsync(
            Path.Combine(home, ".bash_profile"),
            "echo 'Welcome from the profile'\nsleep 20 &\nexport FOXWARM_SHELL_FIXTURE='from profile'\nexport PATH=\"$HOME/tools:$PATH\"\n"
        );
        var process = new Dictionary<string, string>
        {
            ["HOME"] = home,
            ["PATH"] = "/usr/bin:/bin",
            ["KEPT"] = "process value",
        };
        var started = DateTime.UtcNow;
        var resolved = await NodeAppLoginShell.Resolve("/bin/bash", process, home, TimeSpan.FromSeconds(20));
        Assert.True(resolved.Resolved, resolved.Failure);
        Assert.True(DateTime.UtcNow - started < TimeSpan.FromSeconds(15));
        Assert.Equal("from profile", resolved.Variables["FOXWARM_SHELL_FIXTURE"]);
        Assert.StartsWith(Path.Combine(home, "tools") + ":", resolved.Variables["PATH"]);
        Assert.Equal("process value", resolved.Variables["KEPT"]);
        Assert.False(resolved.Variables.ContainsKey("SHLVL"));
        Assert.False(resolved.Variables.ContainsKey("PWD"));
    }

    [Fact]
    public async Task Resolve_falls_back_on_a_missing_shell_a_failure_or_a_timeout()
    {
        using var root = new TempDirectory();
        var process = new Dictionary<string, string> { ["HOME"] = root.Path, ["PATH"] = "/usr/bin:/bin" };
        var missing = await NodeAppLoginShell.Resolve(Path.Combine(root.Path, "nope"), process, root.Path, TimeSpan.FromSeconds(5));
        Assert.Equal("no_shell", missing.Failure);
        Assert.StartsWith("/opt/homebrew/bin:/usr/local/bin:", missing.Variables["PATH"]);
        Assert.Equal("no_shell", (await NodeAppLoginShell.Resolve(null, process, root.Path, TimeSpan.FromSeconds(5))).Failure);

        // A "shell" that ignores -c and fails, and one whose startup never finishes.
        var failing = Path.Combine(root.Path, "failing-shell");
        await File.WriteAllTextAsync(failing, "#!/bin/sh\necho broken\nexit 3\n");
        File.SetUnixFileMode(failing, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        Assert.Equal("exit_3", (await NodeAppLoginShell.Resolve(failing, process, root.Path, TimeSpan.FromSeconds(5))).Failure);

        var hanging = Path.Combine(root.Path, "hanging-shell");
        await File.WriteAllTextAsync(hanging, "#!/bin/sh\nsleep 30\n");
        File.SetUnixFileMode(hanging, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        var started = DateTime.UtcNow;
        var slow = await NodeAppLoginShell.Resolve(hanging, process, root.Path, TimeSpan.FromMilliseconds(500));
        Assert.Equal("timeout", slow.Failure);
        Assert.True(DateTime.UtcNow - started < TimeSpan.FromSeconds(10));
    }

    private sealed class Launchctl
    {
        internal readonly List<string> Calls = [];
        internal string? Printed;

        internal NodeAppLaunchctlResult Run(IReadOnlyList<string> arguments)
        {
            Calls.Add(string.Join(' ', arguments));
            return arguments[0] == "print"
                ? Printed is null ? new(113, "Could not find service") : new(0, Printed)
                : new(0, "");
        }
    }

    private static NodeAppLaunchAgent Agent(string root, Launchctl launchctl, string executable = "/Applications/Foxwarm Node.app/Contents/MacOS/FoxwarmNode", Dictionary<string, string>? environment = null) =>
        new(
            "net.foxwarm.node.test-1",
            Path.Combine(root, "LaunchAgents", "net.foxwarm.node.test-1.plist"),
            executable,
            environment ?? [],
            launchctl.Run
        );

    [Fact]
    public void LaunchAgent_plist_runs_the_app_in_the_background_with_crash_restart_only()
    {
        using var root = new TempDirectory();
        var agent = Agent(root.Path, new Launchctl(), "/Users/a&b/Apps/Foxwarm Node.app/Contents/MacOS/FoxwarmNode",
            new Dictionary<string, string> { ["FOXWARM_NODE_APP_DIR"] = "/tmp/<owned>" });
        var plist = agent.Plist();
        Assert.Contains("<key>Label</key>\n  <string>net.foxwarm.node.test-1</string>", plist);
        Assert.Contains(
            "<key>ProgramArguments</key>\n  <array>\n    <string>/Users/a&amp;b/Apps/Foxwarm Node.app/Contents/MacOS/FoxwarmNode</string>\n    <string>--background</string>\n  </array>",
            plist
        );
        Assert.Contains("<key>RunAtLoad</key>\n  <true/>", plist);
        Assert.Contains("<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>", plist);
        Assert.Contains("<key>LimitLoadToSessionType</key>\n  <string>Aqua</string>", plist);
        Assert.Contains("<key>ProcessType</key>\n  <string>Interactive</string>", plist);
        Assert.Contains("<string>net.foxwarm.node</string>", plist);
        Assert.Contains("<key>FOXWARM_NODE_APP_DIR</key>\n    <string>/tmp/&lt;owned&gt;</string>", plist);
        Assert.DoesNotContain("EnvironmentVariables", Agent(root.Path, new Launchctl()).Plist());
    }

    [Fact]
    public void LaunchAgent_turns_on_by_writing_and_off_without_ending_this_process()
    {
        using var root = new TempDirectory();
        var launchctl = new Launchctl();
        var agent = Agent(root.Path, launchctl);
        Assert.False(agent.IsEnabled);
        agent.ApplyDefault();
        Assert.True(agent.IsEnabled);
        Assert.Equal(agent.Plist(), File.ReadAllText(agent.PlistPath));
        // Writing never bootstraps: that would start a second copy, which would yield.
        Assert.Empty(launchctl.Calls);
        Assert.Empty(Directory.GetFiles(Path.GetDirectoryName(agent.PlistPath)!, "*.tmp"));

        // Loaded by launchd for this very process: delete the plist, keep the job.
        launchctl.Printed = "gui/501/net.foxwarm.node.test-1 = {\n\tstate = running\n\tpid = " + Environment.ProcessId + "\n}";
        agent.SetEnabled(false);
        Assert.False(agent.IsEnabled);
        Assert.Equal(["print " + NodeAppLaunchAgent.Domain + "/net.foxwarm.node.test-1"], launchctl.Calls);

        // Loaded for another (stale) process: boot it out.
        launchctl.Calls.Clear();
        launchctl.Printed = "gui/501/net.foxwarm.node.test-1 = {\n\tstate = not running\n}";
        agent.SetEnabled(true);
        agent.SetEnabled(false);
        Assert.Equal("bootout " + NodeAppLaunchAgent.Domain + "/net.foxwarm.node.test-1", launchctl.Calls[^1]);

        // Not loaded: only the file.
        launchctl.Calls.Clear();
        launchctl.Printed = null;
        agent.SetEnabled(false);
        Assert.DoesNotContain(launchctl.Calls, call => call.StartsWith("bootout", StringComparison.Ordinal));
    }

    [Fact]
    public void LaunchAgent_refuses_a_translocated_app_and_follows_a_moved_one()
    {
        using var root = new TempDirectory();
        var launchctl = new Launchctl();
        var translocated = Agent(root.Path, launchctl, "/private/var/folders/xy/T/AppTranslocation/0A1B/d/Foxwarm Node.app/Contents/MacOS/FoxwarmNode");
        Assert.True(translocated.Translocated);
        Assert.Throws<NodeAppTranslocatedException>(() => translocated.SetEnabled(true));
        Assert.Throws<NodeAppTranslocatedException>(translocated.ApplyDefault);
        Assert.False(translocated.IsEnabled);

        var old = Agent(root.Path, launchctl, "/Users/someone/Downloads/Foxwarm Node.app/Contents/MacOS/FoxwarmNode");
        old.SetEnabled(true);
        var moved = Agent(root.Path, launchctl);
        Assert.False(moved.Translocated);
        Assert.True(moved.Refresh());
        Assert.Contains("<string>/Applications/Foxwarm Node.app/", File.ReadAllText(moved.PlistPath));
        Assert.False(moved.Refresh());
        // Off stays off; a translocated start never rewrites the plist.
        Assert.False(translocated.Refresh());
        moved.SetEnabled(false);
        Assert.False(moved.Refresh());
        Assert.False(moved.IsEnabled);
    }

    [Fact]
    public void LaunchAgent_remove_deletes_and_boots_out_a_loaded_job()
    {
        using var root = new TempDirectory();
        var launchctl = new Launchctl { Printed = "state = running\n\tpid = 1\n" };
        var agent = Agent(root.Path, launchctl);
        agent.SetEnabled(true);
        Assert.Equal((true, 1), agent.Job());
        agent.Remove();
        Assert.False(agent.IsEnabled);
        Assert.Equal("bootout " + NodeAppLaunchAgent.Domain + "/net.foxwarm.node.test-1", launchctl.Calls[^1]);
    }

    [Fact]
    public void Test_labels_are_derived_from_the_app_directory()
    {
        Assert.Matches("^net\\.foxwarm\\.node\\.test-[0-9a-f]{8}$", NodeAppLaunchAgent.TestLabel("/tmp/a"));
        Assert.NotEqual(NodeAppLaunchAgent.TestLabel("/tmp/a"), NodeAppLaunchAgent.TestLabel("/tmp/b"));
        Assert.Equal(NodeAppLaunchAgent.TestLabel("/tmp/a"), NodeAppLaunchAgent.TestLabel("/tmp/a"));
    }

    [Fact]
    public void MacOS_menu_moves_logs_into_More_with_About_and_Uninstall()
    {
        var connected = NodeAppState.For(NodeAppStatus.Connected, "https://foxwarm.example", "laptop");
        var windows = NodeAppMenu.Build(connected, null, new("0.9.8"), NodeAppStrings.English, Now);
        Assert.Contains(windows, item => item.Command == NodeAppCommand.OpenLogs);
        Assert.DoesNotContain(windows, item => item.Kind == NodeAppMenuItemKind.Submenu);

        var mac = NodeAppMenu.Build(connected, null, new("0.9.8") { MoreSubmenu = true }, NodeAppStrings.English, Now);
        Assert.DoesNotContain(mac, item => item.Command == NodeAppCommand.OpenLogs);
        var more = Assert.Single(mac, item => item.Kind == NodeAppMenuItemKind.Submenu);
        Assert.Equal("More", more.Text);
        Assert.Equal(
            [NodeAppCommand.About, NodeAppCommand.OpenLogs, NodeAppCommand.None, NodeAppCommand.Uninstall],
            more.Children.Select(item => item.Command)
        );
        Assert.Equal(["About Foxwarm Node", "Open logs folder", "", "Uninstall Foxwarm Node…"], more.Children.Select(item => item.Text));
        // Between Forget and Quit, which stays last.
        Assert.Equal(NodeAppCommand.Forget, mac[^3].Command);
        Assert.Same(more, mac[^2]);
        Assert.Equal(NodeAppCommand.Quit, mac[^1].Command);

        var notPaired = NodeAppMenu.Build(NodeAppState.NotPaired, null, new("0.9.8") { MoreSubmenu = true }, NodeAppStrings.SimplifiedChinese, Now);
        Assert.Equal("更多", notPaired[^2].Text);
    }

    [Fact]
    public void MacOS_dialogs_default_to_the_safe_choice()
    {
        var english = NodeAppStrings.English;
        var uninstall = NodeAppMacDialogs.Uninstall(0, english);
        Assert.Equal("Uninstall Foxwarm Node?", uninstall.Heading);
        Assert.Equal(NodeAppDialogResult.Cancel, uninstall.DefaultButton);
        Assert.Equal(["Uninstall", "Cancel"], uninstall.Buttons.Select(button => button.Text));
        Assert.Single(uninstall.Body);
        Assert.Equal(english[NodeAppText.ForgetRunning], NodeAppMacDialogs.Uninstall(2, english).Body[1]);

        var state = NodeAppState.For(NodeAppStatus.Connected, "https://xn--fxwarm-zua.example:8443/base", "laptop");
        var remove = NodeAppMacDialogs.UninstallRemoveConnection(state, english);
        Assert.Equal("Also remove this computer's connection to xn--fxwarm-zua.example:8443?", remove.Heading);
        Assert.Contains("laptop", remove.Body[0]);
        Assert.Equal(NodeAppDialogResult.Accept, remove.DefaultButton);
        Assert.Equal(["Remove", "Keep"], remove.Buttons.Select(button => button.Text));
        Assert.Equal(NodeAppDialogResult.Cancel, remove.Buttons[1].Result);

        Assert.Contains("/Applications/Foxwarm Node.app", NodeAppMacDialogs.UninstallFailed("/Applications/Foxwarm Node.app", english).Heading);
        var translocated = NodeAppMacDialogs.Translocated(NodeAppStrings.SimplifiedChinese);
        Assert.Equal("请将 Foxwarm Node 移到“应用程序”文件夹", translocated.Heading);
        Assert.Equal(["退出"], translocated.Buttons.Select(button => button.Text));
        Assert.Equal(NodeAppDialogResult.Accept, translocated.Buttons[0].Result);
        Assert.Equal(NodeAppDialogResult.Accept, translocated.DefaultButton);
        Assert.StartsWith("macOS 正在从临时位置运行", translocated.Body[0]);
    }
}
