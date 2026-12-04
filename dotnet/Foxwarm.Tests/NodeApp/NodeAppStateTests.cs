using Foxwarm.CliNode;
using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

// The app's state model (design 3.1) and its menu presentation (3.2).
public sealed class NodeAppStateTests
{
    private const string Base = "https://tenant.example.net";
    private static readonly NodeAppStrings English = NodeAppStrings.English;
    private static readonly DateTimeOffset Now = DateTimeOffset.FromUnixTimeSeconds(1_800_000_000);

    private static NodeAppState Connecting => NodeAppState.For(NodeAppStatus.Connecting, Base, "my-laptop");

    private static NodeAppState Run(NodeAppState state, params NodeConnectionEvent[] events) =>
        events.Aggregate(state, (current, change) => current.Apply(change));

    private static NodeConnectionEvent Event(NodeConnectionState state) => new(state);

    private static NodeConnectionEvent Failure(NodeConnectionFailure failure) =>
        new(NodeConnectionState.ConnectionError) { Failure = failure };

    [Fact]
    public void Connecting_reads_cant_reach_after_three_failures_with_the_error_class()
    {
        var state = Run(Connecting, Event(NodeConnectionState.Connecting), Failure(NodeConnectionFailure.Refused));
        Assert.Equal("Connecting to tenant.example.net…", state.Line(English));
        state = Run(state, Failure(NodeConnectionFailure.TimedOut), Failure(NodeConnectionFailure.CertificateNotTrusted));
        Assert.Equal(NodeAppStatus.Connecting, state.Status);
        Assert.Equal("Can't reach tenant.example.net — retrying (certificate not trusted)", state.Line(English));
        Assert.Equal("无法连接 tenant.example.net，正在重试（证书不受信任）", state.Line(NodeAppStrings.SimplifiedChinese));
        Assert.Equal(NodeAppIcon.Dimmed, state.Icon);
        state = Run(state, Event(NodeConnectionState.Registered));
        Assert.Equal(NodeAppStatus.Connected, state.Status);
        Assert.Equal(0, state.Failures);
        Assert.Equal("Connected to tenant.example.net as my-laptop", state.Line(English));
        Assert.Equal(NodeAppIcon.Normal, state.Icon);
        // A loss after registration is Connecting again, counting from zero.
        state = Run(state, Event(NodeConnectionState.Disconnected), Event(NodeConnectionState.Reconnecting));
        Assert.Equal("Connecting to tenant.example.net…", state.Line(English));
    }

    [Fact]
    public void Server_signals_lead_to_the_attention_states()
    {
        var connected = Run(Connecting, Event(NodeConnectionState.Registered));
        var removed = Run(connected, Event(NodeConnectionState.Disconnected), Event(NodeConnectionState.CredentialsRemoved));
        Assert.Equal(NodeAppStatus.Removed, removed.Status);
        Assert.Equal("Removed from Foxwarm", removed.Line(English));
        Assert.Equal(NodeAppIcon.Attention, removed.Icon);
        // The rejection that follows keeps the specific reason; slow retries don't flip it back.
        removed = Run(
            removed,
            Event(NodeConnectionState.Reconnecting),
            Event(NodeConnectionState.Connecting),
            Event(NodeConnectionState.Disconnected),
            Event(NodeConnectionState.CredentialsRejected),
            Failure(NodeConnectionFailure.Refused)
        );
        Assert.Equal(NodeAppStatus.Removed, removed.Status);
        Assert.Equal(NodeAppRemovedReason.Deleted, removed.RemovedReason);
        Assert.Equal(
            "Removed from Foxwarm, or its connection was replaced",
            Run(Connecting, Event(NodeConnectionState.CredentialsRejected)).Line(English)
        );
        Assert.Equal(NodeAppRemovedReason.Renamed, Run(connected, Event(NodeConnectionState.Renamed)).RemovedReason);
        Assert.Equal(NodeAppRemovedReason.Reissued, Run(connected, Event(NodeConnectionState.CredentialsReplaced)).RemovedReason);
        // Registration heals a misclassified rejection.
        Assert.Equal(NodeAppStatus.Connected, Run(removed, Event(NodeConnectionState.Registered)).Status);

        var elsewhere = Run(connected, Event(NodeConnectionState.Disconnected), Event(NodeConnectionState.ConnectionReplaced));
        Assert.Equal(NodeAppStatus.Elsewhere, elsewhere.Status);
        Assert.Equal("In use on another computer", elsewhere.Line(English));
        Assert.Equal(NodeAppStatus.Elsewhere, Run(elsewhere, Event(NodeConnectionState.Connecting)).Status);

        var incompatible = Run(Connecting, new NodeConnectionEvent(NodeConnectionState.Incompatible) { MasterProtocol = new(4, 5) });
        Assert.Equal(NodeAppStatus.Incompatible, incompatible.Status);
        Assert.Equal(new NodeProtocolRange(4, 5), incompatible.MasterProtocol);
        Assert.Equal("Update needed for tenant.example.net", incompatible.Line(English));
        Assert.True(incompatible.NeedsAttention);
    }

    [Fact]
    public void Pause_and_resume_come_from_the_core_events()
    {
        var paused = Run(Connecting, Event(NodeConnectionState.Registered), Event(NodeConnectionState.Paused), Event(NodeConnectionState.Disconnected));
        Assert.Equal(NodeAppStatus.Paused, paused.Status);
        Assert.Equal(NodeAppIcon.Paused, paused.Icon);
        Assert.Equal("Paused — Agents can't use this computer", paused.Line(English));
        Assert.Equal(NodeAppStatus.Paused, Run(paused, Event(NodeConnectionState.CredentialsRejected)).Status);
        Assert.Equal(NodeAppStatus.Connecting, Run(paused, Event(NodeConnectionState.Resumed)).Status);
        Assert.Equal(NodeAppState.NotPaired, NodeAppState.NotPaired.Apply(Event(NodeConnectionState.Registered)));
    }

    private static string[] Lines(IReadOnlyList<NodeAppMenuItem> items) =>
        items.Select(item => item.Kind switch
        {
            NodeAppMenuItemKind.Separator => "---",
            NodeAppMenuItemKind.Text => (item.Indented ? "  " : "") + "[" + item.Text + "]",
            NodeAppMenuItemKind.Submenu => "  " + item.Text + " > " + string.Join(",", item.Children.Select(child => child.Text)),
            _ => item.Text + (item.Checked ? " ✓" : ""),
        }).ToArray();

    [Fact]
    public void The_connected_menu_lists_running_commands_with_stop()
    {
        var activity = new NodeActivity(
            [
                new("calm-bay", "main", "main/one", null, "npm run build", Now - TimeSpan.FromMinutes(4), false, 10, false),
                new("bold-fox", null, null, "mcp-client", "python train.py --epochs 100 --learning-rate 0.001 --batch-size 64 --seed 7", Now - TimeSpan.FromMinutes(72), true, 11, false),
            ],
            [],
            1,
            0
        );
        var menu = NodeAppMenu.Build(
            Run(Connecting, Event(NodeConnectionState.Registered)),
            activity,
            new NodeAppMenuOptions("0.9.8") { StartAtLogin = true },
            English,
            Now
        );
        Assert.Equal(
            [
                "[Connected to tenant.example.net as my-laptop]",
                "[Running (2)]",
                "  npm run build — main · 4 min > Stop",
                "  python train.py --epochs 100 --learning-rate 0.001 --batch-… — external · 1 h 12 min > Stop",
                "  [Terminal sessions: 1]",
                "Stop all commands…",
                "---",
                "Pause",
                "Open Agent folder",
                "Paste pairing code",
                "---",
                "Start at login ✓",
                "Open logs folder",
                "Check for updates (current: 0.9.8)",
                "Forget this connection…",
                "Quit Foxwarm Node",
            ],
            Lines(menu)
        );
        var stop = menu[2].Children.Single();
        Assert.Equal(NodeAppCommand.StopCommand, stop.Command);
        Assert.Equal("calm-bay", stop.Exec!.ExecId);
    }

    [Fact]
    public void Each_state_offers_its_actions()
    {
        NodeAppCommand[] Commands(NodeAppState state, string? update = null) =>
            NodeAppMenu.Build(state, null, new NodeAppMenuOptions("0.9.8") { UpdateVersion = update }, English, Now)
                .Where(item => item.Kind == NodeAppMenuItemKind.Action)
                .Select(item => item.Command)
                .ToArray();

        Assert.Equal(
            [
                NodeAppCommand.PastePairingCode,
                NodeAppCommand.HowToConnect,
                NodeAppCommand.StartAtLogin,
                NodeAppCommand.OpenLogs,
                NodeAppCommand.CheckUpdates,
                NodeAppCommand.Quit,
            ],
            Commands(NodeAppState.NotPaired)
        );
        Assert.Equal(
            "[No commands running]",
            Lines(NodeAppMenu.Build(Connecting, null, new("0.9.8"), English, Now))[2]
        );
        Assert.Equal(NodeAppCommand.RetryNow, Commands(Connecting)[0]);
        Assert.Contains(NodeAppCommand.Pause, Commands(Connecting));
        var paused = Connecting with { Status = NodeAppStatus.Paused };
        Assert.Contains(NodeAppCommand.Resume, Commands(paused));
        Assert.DoesNotContain(NodeAppCommand.Pause, Commands(paused));
        var removed = Commands(Connecting with { Status = NodeAppStatus.Removed });
        Assert.Equal([NodeAppCommand.PastePairingCode, NodeAppCommand.OpenFoxwarm], removed[..2]);
        Assert.Single(removed, command => command == NodeAppCommand.PastePairingCode);
        Assert.Contains(NodeAppCommand.Forget, removed);
        Assert.DoesNotContain(NodeAppCommand.Pause, removed);
        Assert.Equal(NodeAppCommand.ReconnectHere, Commands(Connecting with { Status = NodeAppStatus.Elsewhere })[0]);
        Assert.Equal(NodeAppCommand.DownloadUpdate, Commands(Connecting with { Status = NodeAppStatus.Incompatible })[0]);
        var withUpdate = NodeAppMenu.Build(NodeAppState.NotPaired, null, new("0.9.8") { UpdateVersion = "0.9.9" }, English, Now);
        Assert.Contains(withUpdate, item => item.Text == "Update available (0.9.9)" && item.Command == NodeAppCommand.DownloadUpdate);
    }

    [Fact]
    public void Truncation_keeps_surrogate_pairs_whole()
    {
        Assert.Equal("short", NodeAppMenu.Truncate("short", 60));
        var text = new string('a', 58) + "😀" + "tail";
        Assert.Equal(new string('a', 58) + "…", NodeAppMenu.Truncate(text, 60));
        Assert.Equal(60, NodeAppMenu.Truncate(new string('b', 80), 60).Length);
    }

    [Fact]
    public void Dialogs_name_the_server_node_and_replacement()
    {
        var pairing = new NodePairing("http://new.example.net", "desk", "token");
        var current = Run(Connecting, Event(NodeConnectionState.Registered));
        var dialog = NodeAppDialogs.Pairing(pairing, current, English);
        Assert.Equal("Connect this computer to new.example.net as desk?", dialog.Heading);
        Assert.Equal(
            [
                "Agents on that server will be able to run commands and read and change files on this computer without asking.",
                "The connection to this server isn't encrypted.",
                "This replaces the current connection to tenant.example.net as my-laptop.",
            ],
            dialog.Body
        );
        Assert.Equal(NodeAppDialogResult.Cancel, dialog.DefaultButton);
        Assert.Equal(["Connect", "Cancel"], dialog.Buttons.Select(button => button.Text));
        Assert.Single(NodeAppDialogs.Pairing(new NodePairing(Base, "desk", "token"), NodeAppState.NotPaired, English).Body);
        var forget = NodeAppDialogs.Forget(current, 2, NodeAppStrings.SimplifiedChinese);
        Assert.Equal("忘记与 tenant.example.net 的连接？", forget.Heading);
        Assert.Equal(2, forget.Body.Count);
        Assert.Equal(
            [NodeAppDialogResult.Accept, NodeAppDialogResult.Secondary, NodeAppDialogResult.Cancel],
            forget.Buttons.Select(button => button.Result)
        );
    }
}
