using Foxwarm.CliNode;
using Foxwarm.DesktopControl;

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
    DesktopControl,
    // Two or more connections: every connection paused or resumed.
    PauseAll,
    ResumeAll,
}

internal enum NodeAppMenuItemKind
{
    // A disabled line of information.
    Text,
    Action,
    Separator,
    // An item with a submenu (Children): a running command with its Stop, a connection.
    Submenu,
}

internal sealed record NodeAppMenuItem(NodeAppMenuItemKind Kind, string Text = "", NodeAppCommand Command = NodeAppCommand.None)
{
    internal (DesktopSharing Menu, SharingItem Item)? Sharing { get; init; }
    internal bool Checked { get; init; }
    // Indented under the Running heading.
    internal bool Indented { get; init; }
    // The command that StopCommand stops.
    internal NodeExecActivity? Exec { get; init; }
    // The ID of the connection an action is for; null for the app's own items.
    internal string? Connection { get; init; }
    internal IReadOnlyList<NodeAppMenuItem> Children { get; init; } = [];

    internal static NodeAppMenuItem Separator { get; } = new(NodeAppMenuItemKind.Separator);

    internal static NodeAppMenuItem Line(string text, bool indented = false) =>
        new(NodeAppMenuItemKind.Text, text) { Indented = indented };

    internal static NodeAppMenuItem Action(string text, NodeAppCommand command, string? connection = null) =>
        new(NodeAppMenuItemKind.Action, text, command) { Connection = connection };
}

internal sealed record NodeAppMenuOptions(string Version)
{
    internal bool StartAtLogin { get; init; }
    // A newer version from the update check, if any.
    internal string? UpdateVersion { get; init; }
    // macOS: Open logs folder moves into a More submenu with About and Uninstall, since
    // dragging the app to the Trash would leave its LaunchAgent and credential behind.
    internal bool MoreSubmenu { get; init; }
}

// One connection as the menu shows it.
internal sealed record NodeAppMenuConnection(string Id, NodeAppState State, NodeActivity? Activity, DesktopTools? Desktop = null);

// The tray and menu-bar menu (design 3.1 and 3.2), rebuilt each time it opens. With one
// connection or none it is the one-connection menu. With several (decision
// D-node-app-connections) each connection's items move into the submenu of its row, and the
// app's items (Pause all, Paste pairing code and below) stay at the top.
internal static class NodeAppMenu
{
    internal const int CommandLength = 60;

    internal static IReadOnlyList<NodeAppMenuItem> Build(
        IReadOnlyList<NodeAppMenuConnection> connections,
        NodeAppMenuOptions options,
        NodeAppStrings strings,
        DateTimeOffset now
    )
    {
        var items = new List<NodeAppMenuItem>
        {
            NodeAppMenuItem.Line(StatusLine(connections.Select(connection => connection.State).ToArray(), strings)),
        };
        if (connections.Count <= 1)
        {
            var single = connections.FirstOrDefault();
            var pasteListed = StateActions(items, single?.State ?? NodeAppState.NotPaired, single?.Id, strings, several: false);
            if (single is not null)
            {
                Commands(items, single, strings, now);
                items.Add(NodeAppMenuItem.Separator);
                PauseOrResume(items, single, strings);
                DesktopControl(items, single, strings);
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuOpenFiles], NodeAppCommand.OpenFiles, single.Id));
                if (!pasteListed)
                    items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuPastePairingCode], NodeAppCommand.PastePairingCode));
            }
            AppItems(items, options, strings, forget: single?.Id);
            return items;
        }
        foreach (var connection in connections)
        {
            var children = new List<NodeAppMenuItem> { NodeAppMenuItem.Line(connection.State.Line(strings)) };
            StateActions(children, connection.State, connection.Id, strings, several: true);
            Commands(children, connection, strings, now);
            children.Add(NodeAppMenuItem.Separator);
            PauseOrResume(children, connection, strings);
            DesktopControl(children, connection, strings);
            children.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuOpenFiles], NodeAppCommand.OpenFiles, connection.Id));
            children.Add(NodeAppMenuItem.Separator);
            children.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuForget], NodeAppCommand.Forget, connection.Id));
            items.Add(
                new NodeAppMenuItem(NodeAppMenuItemKind.Submenu, ConnectionRow(connection, strings))
                {
                    Connection = connection.Id,
                    Children = children,
                }
            );
        }
        items.Add(NodeAppMenuItem.Separator);
        // Pause all also pauses connections that need attention, so none reconnects on its own.
        if (connections.Any(connection => connection.State.Status is not (NodeAppStatus.Paused or NodeAppStatus.Unreadable)))
            items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuPauseAll], NodeAppCommand.PauseAll));
        else if (connections.Any(connection => connection.State.Status == NodeAppStatus.Paused))
            items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuResumeAll], NodeAppCommand.ResumeAll));
        items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuPastePairingCode], NodeAppCommand.PastePairingCode));
        AppItems(items, options, strings, forget: null);
        return items;
    }

    // The menu's first line and the tooltip: the one connection's state; with several, which
    // need attention, that all are paused, or how many are connected.
    internal static string StatusLine(IReadOnlyList<NodeAppState> states, NodeAppStrings strings)
    {
        if (states.Count == 0)
            return strings[NodeAppText.StateNotPaired];
        if (states.Count == 1)
            return states[0].Line(strings);
        var attention = states.Where(state => state.NeedsAttention).ToArray();
        if (attention.Length == 1)
            return strings.Format(NodeAppText.SummaryAttention, ("host", attention[0].Host));
        if (attention.Length > 1)
            return strings.Format(NodeAppText.SummaryAttentionMany, ("count", attention.Length));
        if (states.All(state => state.Status == NodeAppStatus.Paused))
            return strings[NodeAppText.StatePaused];
        var connected = states.Count(state => state.Status == NodeAppStatus.Connected);
        return connected == states.Count
            ? strings.Format(NodeAppText.SummaryConnected, ("count", states.Count))
            : strings.Format(NodeAppText.SummaryPartlyConnected, ("connected", connected), ("count", states.Count));
    }

    // A connection's row when there are several: "lab.example — Connected · 2 running".
    internal static string ConnectionRow(NodeAppMenuConnection connection, NodeAppStrings strings)
    {
        var state = strings[
            connection.State.Status switch
            {
                NodeAppStatus.Connected => NodeAppText.ShortConnected,
                NodeAppStatus.Connecting when connection.State.Unreachable => NodeAppText.ShortUnreachable,
                NodeAppStatus.Paused => NodeAppText.ShortPaused,
                NodeAppStatus.Removed => NodeAppText.ShortRemoved,
                NodeAppStatus.Elsewhere => NodeAppText.ShortElsewhere,
                NodeAppStatus.Incompatible => NodeAppText.ShortIncompatible,
                NodeAppStatus.Unreadable => NodeAppText.ShortUnreadable,
                _ => NodeAppText.ShortConnecting,
            }
        ];
        var running = connection.Activity?.Execs.Count ?? 0;
        return running == 0
            ? strings.Format(NodeAppText.MenuConnectionRow, ("host", connection.State.Host), ("state", state))
            : strings.Format(NodeAppText.MenuConnectionRowRunning, ("host", connection.State.Host), ("state", state), ("count", running));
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

    // The state's own actions. Returns whether Paste pairing code is among them. With several
    // connections Paste pairing code is one of the app's items, so Removed adds only Open Foxwarm.
    private static bool StateActions(
        List<NodeAppMenuItem> items,
        NodeAppState state,
        string? connection,
        NodeAppStrings strings,
        bool several
    )
    {
        switch (state.Status)
        {
            case NodeAppStatus.NotPaired:
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuPastePairingCode], NodeAppCommand.PastePairingCode));
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuHowToConnect], NodeAppCommand.HowToConnect));
                return true;
            case NodeAppStatus.Connecting or NodeAppStatus.Unreadable:
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuRetryNow], NodeAppCommand.RetryNow, connection));
                return false;
            case NodeAppStatus.Removed:
                if (!several)
                    items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuPastePairingCode], NodeAppCommand.PastePairingCode));
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuOpenFoxwarm], NodeAppCommand.OpenFoxwarm, connection));
                return !several;
            case NodeAppStatus.Elsewhere:
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuReconnectHere], NodeAppCommand.ReconnectHere, connection));
                return false;
            case NodeAppStatus.Incompatible:
                items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuDownloadUpdate], NodeAppCommand.DownloadUpdate, connection));
                return false;
            default:
                return false;
        }
    }

    // Running (n) or No commands running, one row with Stop per command, the terminal count
    // and Stop all commands….
    private static void Commands(List<NodeAppMenuItem> items, NodeAppMenuConnection connection, NodeAppStrings strings, DateTimeOffset now)
    {
        var activity = connection.Activity;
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
                    Connection = connection.Id,
                    Children =
                    [
                        new NodeAppMenuItem(NodeAppMenuItemKind.Action, strings[NodeAppText.MenuStop], NodeAppCommand.StopCommand)
                        {
                            Exec = exec,
                            Connection = connection.Id,
                        },
                    ],
                }
            );
        if (activity is { Terminals: > 0 } terminals)
            items.Add(
                NodeAppMenuItem.Line(strings.Format(NodeAppText.MenuTerminals, ("count", terminals.Terminals)), indented: true)
            );
        if (execs.Count > 0)
            items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuStopAll], NodeAppCommand.StopAll, connection.Id));
    }

    private static void PauseOrResume(List<NodeAppMenuItem> items, NodeAppMenuConnection connection, NodeAppStrings strings)
    {
        if (connection.State.Status is NodeAppStatus.Connected or NodeAppStatus.Connecting)
            items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuPause], NodeAppCommand.Pause, connection.Id));
        else if (connection.State.Status == NodeAppStatus.Paused)
            items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuResume], NodeAppCommand.Resume, connection.Id));
    }

    private static void DesktopControl(List<NodeAppMenuItem> items, NodeAppMenuConnection connection, NodeAppStrings strings)
    {
        if (connection.Desktop is not { } tools)
            return;
        var menu = new DesktopSharing(tools, connection.State.Host, strings.Language == NodeAppLanguage.SimplifiedChinese);
        NodeAppMenuItem Row(SharingItem item) => item.IsSeparator ? NodeAppMenuItem.Separator
            : item.Disabled ? NodeAppMenuItem.Line(item.Label)
            : item.Children.Count > 0 ? new NodeAppMenuItem(NodeAppMenuItemKind.Submenu, item.Label) { Children = item.Children.Select(Row).ToArray() }
            : NodeAppMenuItem.Action(item.Label, NodeAppCommand.DesktopControl, connection.Id) with { Checked = item.Checked, Sharing = (menu, item) };
        items.Add(Row(menu.Menu()));
    }

    // Start at login, the logs, updates, Forget (one connection), More (macOS) and Quit.
    private static void AppItems(List<NodeAppMenuItem> items, NodeAppMenuOptions options, NodeAppStrings strings, string? forget)
    {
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
        if (forget is not null)
            items.Add(NodeAppMenuItem.Action(strings[NodeAppText.MenuForget], NodeAppCommand.Forget, forget));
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
    }
}
