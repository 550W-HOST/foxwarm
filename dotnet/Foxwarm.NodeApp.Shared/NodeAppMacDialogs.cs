namespace Foxwarm.NodeApp;

// The macOS host's own confirmations and messages (design 5.2 and 5.3), as data like
// NodeAppDialogs.
internal static class NodeAppMacDialogs
{
    // Uninstall Foxwarm Node…: removing something, so it defaults to Cancel.
    internal static NodeAppDialog Uninstall(int running, NodeAppStrings strings)
    {
        var body = new List<string> { strings[NodeAppText.UninstallBody] };
        if (running > 0)
            body.Add(strings[NodeAppText.ForgetRunning]);
        return new(
            strings[NodeAppText.AppName],
            strings[NodeAppText.UninstallHeading],
            body,
            [
                new(NodeAppDialogResult.Accept, strings[NodeAppText.UninstallConfirm]),
                new(NodeAppDialogResult.Cancel, strings[NodeAppText.Cancel]),
            ],
            NodeAppDialogIcon.Warning,
            NodeAppDialogResult.Cancel
        );
    }

    // The second question while paired (design Q10: default Yes, as the Windows uninstaller
    // asks), naming every connection. Closing it any other way keeps the connections.
    internal static NodeAppDialog UninstallRemoveConnection(IReadOnlyList<NodeAppState> connections, NodeAppStrings strings) =>
        new(
            strings[NodeAppText.AppName],
            connections.Count == 1
                ? strings.Format(NodeAppText.UninstallRemoveHeading, ("host", connections[0].Host))
                : strings.Format(
                    NodeAppText.UninstallRemoveHeadingMany,
                    ("hosts", string.Join(strings[NodeAppText.ListSeparator], connections.Select(connection => connection.Host)))
                ),
            [
                connections.Count == 1
                    ? strings.Format(NodeAppText.UninstallRemoveBody, ("node", connections[0].NodeId ?? ""))
                    : strings[NodeAppText.UninstallRemoveBodyMany],
            ],
            [
                new(NodeAppDialogResult.Accept, strings[NodeAppText.UninstallRemove]),
                new(NodeAppDialogResult.Cancel, strings[NodeAppText.UninstallKeep]),
            ],
            NodeAppDialogIcon.Warning,
            NodeAppDialogResult.Accept
        );

    internal static NodeAppDialog UninstallFailed(string bundlePath, NodeAppStrings strings) =>
        NodeAppDialogs.Message(
            strings,
            strings.Format(NodeAppText.UninstallFailed, ("path", bundlePath)),
            [],
            NodeAppDialogIcon.Warning
        );

    // A translocated start (launched from Downloads with the quarantine flag), and Start at
    // login while translocated. Its only button is Quit, and the host quits however the dialog
    // ends: a translocated copy can't start at login, and moving its bundle while it runs
    // crashes it (macOS can no longer page in its code), so the user moves it after it quit.
    internal static NodeAppDialog Translocated(NodeAppStrings strings) =>
        new(
            strings[NodeAppText.AppName],
            strings[NodeAppText.TranslocatedHeading],
            [strings[NodeAppText.TranslocatedBody]],
            [new(NodeAppDialogResult.Accept, strings[NodeAppText.QuitConfirm])],
            NodeAppDialogIcon.Warning,
            NodeAppDialogResult.Accept
        );
}
