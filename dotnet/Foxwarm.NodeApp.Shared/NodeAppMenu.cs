using Foxwarm.CliNode;

namespace Foxwarm.NodeApp;

internal enum NodeAppCommand
{
    None,
    PastePairingCode,
    HowToConnect,
    RetryNow,
    Pause,
    Resume,
    OpenFoxwarm,
    ReconnectHere,
    DownloadUpdate,
    StopCommand,
    StopAll,
    OpenFiles,
    StartAtLogin,
    OpenLogs,
    CheckUpdates,
    Forget,
    Quit,
    // macOS: the standard About panel and the app's own Uninstall (design 5.2).
    About,
    Uninstall,
    // Allow desktop control: the desktop_* tools on or off.
    DesktopControl,
}

internal enum NodeAppMenuItemKind
{
    // A disabled line of information.
    Text,
    Action,
    Separator,
    // An item with a submenu (Children); a running command with its Stop.
    Submenu,
}

internal sealed record NodeAppMenuItem(NodeAppMenuItemKind Kind, string Text = "", NodeAppCommand Command = NodeAppCommand.None)
{
    internal bool Checked { get; init; }
    // Indented under the Running heading.
    internal bool Indented { get; init; }
    // The command that StopCommand stops.
    internal NodeExecActivity? Exec { get; init; }
    internal IReadOnlyList<NodeAppMenuItem> Children { get; init; } = [];

    internal static NodeAppMenuItem Separator { get; } = new(NodeAppMenuItemKind.Separator);

    internal static NodeAppMenuItem Line(string text, bool indented = false) =>
        new(NodeAppMenuItemKind.Text, text) { Indented = indented };

    internal static NodeAppMenuItem Action(string text, NodeAppCommand command) =>
        new(NodeAppMenuItemKind.Action, text, command);
}

internal sealed record NodeAppMenuOptions(string Version)
{
    internal bool StartAtLogin { get; init; }
    // Allow desktop control, checked or not; null when the host has no desktop tools.
    internal bool? DesktopControl { get; init; }
    // A newer version from the update check, if any.
    internal string? UpdateVersion { get; init; }
    // macOS: Open logs folder moves into a More submenu with About and Uninstall, since
    // dragging the app to the Trash would leave its LaunchAgent and credential behind.
    internal bool MoreSubmenu { get; init; }
}

// The tray and menu-bar menu (design 3.1 and 3.2), rebuilt each time it opens.
internal static class NodeAppMenu
{
    internal const int CommandLength = 60;

    internal static IReadOnlyList<NodeAppMenuItem> Build(
        NodeAppState state,
        NodeActivity? activity,
        NodeAppMenuOptions options,
        NodeAppStrings strings,
        DateTimeOffset now
    )
    {
        var items = new List<NodeAppMenuItem> { NodeAppMenuItem.Line(state.Line(strings)) };
        var pasteListed = false;
        switch (state.Status)
        {
            case NodeAppStatus.NotPaired:
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuPastePairingCode], NodeAppCommand.PastePairingCode));
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuHowToConnect], NodeAppCommand.HowToConnect));
                pasteListed = true;
                break;
            case NodeAppStatus.Connecting:
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuRetryNow], NodeAppCommand.RetryNow));
                break;
            case NodeAppStatus.Removed:
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuPastePairingCode], NodeAppCommand.PastePairingCode));
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuOpenFoxwarm], NodeAppCommand.OpenFoxwarm));
                pasteListed = true;
                break;
            case NodeAppStatus.Elsewhere:
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuReconnectHere], NodeAppCommand.ReconnectHere));
                break;
            case NodeAppStatus.Incompatible:
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuDownloadUpdate], NodeAppCommand.DownloadUpdate));
                break;
        }
        if (state.Paired)
        {
            var execs = activity?.Execs ?? [];
            items.Add(
                NodeAppMenuItem.Line(
                    execs.Count == 0
                        ? strings[NodeAppText.MenuNoCommands]
                        : strings.Format(NodeAppText.MenuRunning, ("count", execs.Count))
                )
            );
            foreach (var exec in execs)
                items.Add(
                    new NodeAppMenuItem(NodeAppMenuItemKind.Submenu, CommandRow(exec, strings, now))
                    {
                        Indented = true,
                        Exec = exec,
                        Children =
                        [
                            new NodeAppMenuItem(NodeAppMenuItemKind.Action, strings[NodeAppText.MenuStop], NodeAppCommand.StopCommand)
                            {
                                Exec = exec,
                            },
                        ],
                    }
                );
            if (activity is { Terminals: > 0 } terminals)
                items.Add(
                    NodeAppMenuItem.Line(strings.Format(NodeAppText.MenuTerminals, ("count", terminals.Terminals)), indented: true)
                );
            if (execs.Count > 0)
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuStopAll], NodeAppCommand.StopAll));
            items.Add(NodeAppMenuItem.Separator);
            if (state.Status is NodeAppStatus.Connected or NodeAppStatus.Connecting)
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuPause], NodeAppCommand.Pause));
            else if (state.Status == NodeAppStatus.Paused)
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuResume], NodeAppCommand.Resume));
            if (options.DesktopControl is { } desktop)
                items.Add(
                    NodeAppMenuItem.Action(strings[NodeAppText.MenuDesktopControl], NodeAppCommand.DesktopControl) with
                    {
                        Checked = desktop,
                    }
                );
            items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuOpenFiles], NodeAppCommand.OpenFiles));
            if (!pasteListed)
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuPastePairingCode], NodeAppCommand.PastePairingCode));
        }
        items.Add(NodeAppMenuItem.Separator);
        items.Add(
            NodeAppMenuItem.Action(strings[NodeAppText.MenuStartAtLogin], NodeAppCommand.StartAtLogin) with
            {
                Checked = options.StartAtLogin,
            }
        );
        if (!options.MoreSubmenu)
            items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuOpenLogs], NodeAppCommand.OpenLogs));
        items.Add(
            options.UpdateVersion is { } update
                ? NodeAppMenuItem.Action(strings.Format(NodeAppText.MenuUpdateAvailable, ("version", update)), NodeAppCommand.DownloadUpdate)
                : NodeAppMenuItem.Action(strings.Format(NodeAppText.MenuCheckUpdates, ("version", options.Version)), NodeAppCommand.CheckUpdates)
        );
        if (state.Paired)
            items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuForget], NodeAppCommand.Forget));
        if (options.MoreSubmenu)
            items.Add(
                new NodeAppMenuItem(NodeAppMenuItemKind.Submenu, strings[NodeAppText.MenuMore])
                {
                    Children =
                    [
                        NodeAppMenuItem.Action(strings[NodeAppText.MenuAbout], NodeAppCommand.About),
                        NodeAppMenuItem.Action(strings[NodeAppText.MenuOpenLogs], NodeAppCommand.OpenLogs),
                        NodeAppMenuItem.Separator,
                        NodeAppMenuItem.Action(strings[NodeAppText.MenuUninstall], NodeAppCommand.Uninstall),
                    ],
                }
            );
        items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuQuit], NodeAppCommand.Quit));
        return items;
    }

    // "npm run build — main · 4 min": the command's first line (at most 60 characters), its
    // Agent or "external", and the time since it started.
    internal static string CommandRow(NodeExecActivity exec, NodeAppStrings strings, DateTimeOffset now) =>
        strings.Format(
            NodeAppText.MenuCommandRow,
            ("command", Truncate(exec.Command, CommandLength)),
            ("owner", exec.AgentName is { Length: > 0 } agent ? agent : strings[NodeAppText.MenuExternal]),
            ("elapsed", strings.Elapsed(now - exec.StartedAt))
        );

    internal static string Truncate(string text, int length)
    {
        if (text.Length <= length)
            return text;
        var end = length - 1;
        // Don't split a surrogate pair.
        if (char.IsHighSurrogate(text[end - 1]))
            end--;
        return text[..end] + "…";
    }
}
