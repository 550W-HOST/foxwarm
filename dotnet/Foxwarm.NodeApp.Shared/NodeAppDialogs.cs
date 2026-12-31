using Foxwarm.CliNode;

namespace Foxwarm.NodeApp;

internal enum NodeAppDialogResult
{
    Cancel,
    Accept,
    // A third choice, such as Open Foxwarm in Forget.
    Secondary,
}

internal enum NodeAppDialogIcon
{
    Information,
    Warning,
    Error,
}

internal sealed record NodeAppDialogButton(NodeAppDialogResult Result, string Text);

// One native confirmation or message (TaskDialog on Windows, NSAlert on macOS): a heading,
// body paragraphs and buttons. Closing the dialog any other way is Cancel. DefaultButton is
// what Enter chooses; confirmations that grant access or remove something default to Cancel.
internal sealed record NodeAppDialog(
    string Title,
    string Heading,
    IReadOnlyList<string> Body,
    IReadOnlyList<NodeAppDialogButton> Buttons,
    NodeAppDialogIcon Icon,
    NodeAppDialogResult DefaultButton
);

internal static class NodeAppDialogs
{
    internal static NodeAppDialog Sharing(Foxwarm.DesktopControl.SharingPrompt prompt) => new(
        "Foxwarm Node", prompt.Title, [prompt.Body],
        [new(NodeAppDialogResult.Accept, prompt.Accept), new(NodeAppDialogResult.Cancel, prompt.Cancel)],
        NodeAppDialogIcon.Information, NodeAppDialogResult.Cancel
    );

    // The pairing confirmation (design 1.1 and 1.3): names the server and the Node, states the
    // access granted, warns about plain http, and names the connection to the same server it
    // replaces, or the connections to other servers that stay. Host is how the menu will name
    // the server (NodeAppConnections.Labels).
    internal static NodeAppDialog Pairing(
        NodePairing pairing,
        string host,
        NodeAppState replaces,
        IReadOnlyList<string> keeps,
        NodeAppStrings strings
    )
    {
        var body = new List<string> { strings[NodeAppText.PairAccess] };
        if (pairing.Unencrypted)
            body.Add(strings[NodeAppText.PairUnencrypted]);
        if (replaces.Paired)
            body.Add(strings.Format(NodeAppText.PairReplaces, ("host", replaces.Host), ("node", replaces.NodeId ?? "")));
        else if (keeps.Count > 0)
            body.Add(strings.Format(NodeAppText.PairKeeps, ("hosts", string.Join(strings[NodeAppText.ListSeparator], keeps))));
        return new(
            strings[NodeAppText.AppName],
            strings.Format(NodeAppText.PairHeading, ("host", host), ("node", pairing.NodeId)),
            body,
            [
                new(NodeAppDialogResult.Accept, strings[NodeAppText.PairConnect]),
                new(NodeAppDialogResult.Cancel, strings[NodeAppText.Cancel]),
            ],
            NodeAppDialogIcon.Warning,
            NodeAppDialogResult.Cancel
        );
    }

    internal static NodeAppDialog PairingFailed(NodePairingError error, NodeAppStrings strings) =>
        error == NodePairingError.UpdateRequired
            ? Message(strings, strings[NodeAppText.PairUpdateRequired], [], NodeAppDialogIcon.Warning)
            : Message(strings, strings[NodeAppText.PairInvalid], [strings[NodeAppText.PairCopyAgain]], NodeAppDialogIcon.Error);

    internal static NodeAppDialog PairingLimit(NodeAppStrings strings) =>
        Message(
            strings,
            strings.Format(NodeAppText.PairLimit, ("count", NodeAppConnections.MaxConnections)),
            [],
            NodeAppDialogIcon.Information
        );

    internal static NodeAppDialog PairingNotSaved(NodeAppStrings strings) =>
        Message(strings, strings[NodeAppText.PairSaveFailed], [], NodeAppDialogIcon.Error);

    internal static NodeAppDialog ClipboardEmpty(NodeAppStrings strings) =>
        Message(strings, strings[NodeAppText.PairClipboardEmpty], [strings[NodeAppText.PairCopyAgain]], NodeAppDialogIcon.Information);

    internal static NodeAppDialog AlreadyConnected(NodeAppState current, NodeAppStrings strings) =>
        Message(
            strings,
            strings.Format(NodeAppText.PairAlreadyConnected, ("host", current.Host), ("node", current.NodeId ?? "")),
            [],
            NodeAppDialogIcon.Information
        );

    internal static NodeAppDialog StopCommand(NodeExecActivity exec, NodeAppStrings strings, DateTimeOffset now) =>
        new(
            strings[NodeAppText.AppName],
            strings[NodeAppText.StopHeading],
            [NodeAppMenu.CommandRow(exec, strings, now), strings[NodeAppText.StopNote]],
            [
                new(NodeAppDialogResult.Accept, strings[NodeAppText.StopConfirm]),
                new(NodeAppDialogResult.Cancel, strings[NodeAppText.Cancel]),
            ],
            NodeAppDialogIcon.Warning,
            NodeAppDialogResult.Cancel
        );

    internal static NodeAppDialog StopAll(int count, NodeAppStrings strings) =>
        new(
            strings[NodeAppText.AppName],
            strings[NodeAppText.StopAllHeading],
            [strings.Format(NodeAppText.StopAllBody, ("count", count))],
            [
                new(NodeAppDialogResult.Accept, strings[NodeAppText.StopAllConfirm]),
                new(NodeAppDialogResult.Cancel, strings[NodeAppText.Cancel]),
            ],
            NodeAppDialogIcon.Warning,
            NodeAppDialogResult.Cancel
        );

    // Forget (design 3.4): the Node stays on the server; Open Foxwarm removes it there.
    internal static NodeAppDialog Forget(NodeAppState current, int running, NodeAppStrings strings)
    {
        var body = new List<string> { strings.Format(NodeAppText.ForgetBody, ("node", current.NodeId ?? "")) };
        if (running > 0)
            body.Add(strings[NodeAppText.ForgetRunning]);
        return new(
            strings[NodeAppText.AppName],
            strings.Format(NodeAppText.ForgetHeading, ("host", current.Host)),
            body,
            [
                new(NodeAppDialogResult.Accept, strings[NodeAppText.ForgetConfirm]),
                new(NodeAppDialogResult.Secondary, strings[NodeAppText.MenuOpenFoxwarm]),
                new(NodeAppDialogResult.Cancel, strings[NodeAppText.Cancel]),
            ],
            NodeAppDialogIcon.Warning,
            NodeAppDialogResult.Cancel
        );
    }

    // Shown by Quit only while commands are running.
    internal static NodeAppDialog Quit(int running, NodeAppStrings strings) =>
        new(
            strings[NodeAppText.AppName],
            strings[NodeAppText.QuitHeading],
            [strings.Format(NodeAppText.QuitBody, ("count", running))],
            [
                new(NodeAppDialogResult.Accept, strings[NodeAppText.QuitConfirm]),
                new(NodeAppDialogResult.Cancel, strings[NodeAppText.Cancel]),
            ],
            NodeAppDialogIcon.Information,
            NodeAppDialogResult.Accept
        );

    internal static NodeAppDialog UpdateAvailable(string version, NodeAppStrings strings) =>
        new(
            strings[NodeAppText.AppName],
            strings.Format(NodeAppText.UpdateAvailable, ("version", version)),
            [],
            [
                new(NodeAppDialogResult.Accept, strings[NodeAppText.UpdateDownload]),
                new(NodeAppDialogResult.Cancel, strings[NodeAppText.Cancel]),
            ],
            NodeAppDialogIcon.Information,
            NodeAppDialogResult.Accept
        );

    internal static NodeAppDialog UpToDate(NodeAppStrings strings) =>
        Message(strings, strings[NodeAppText.UpdateNone], [], NodeAppDialogIcon.Information);

    internal static NodeAppDialog UpdateFailed(NodeAppStrings strings) =>
        Message(strings, strings[NodeAppText.UpdateFailed], [], NodeAppDialogIcon.Warning);

    internal static NodeAppDialog Message(
        NodeAppStrings strings,
        string heading,
        IReadOnlyList<string> body,
        NodeAppDialogIcon icon
    ) =>
        new(
            strings[NodeAppText.AppName],
            heading,
            body,
            [new(NodeAppDialogResult.Accept, strings[NodeAppText.Ok])],
            icon,
            NodeAppDialogResult.Accept
        );
}

