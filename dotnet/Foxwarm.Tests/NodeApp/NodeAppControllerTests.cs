using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

public sealed partial class NodeAppControllerTests
{
    private sealed class LoginStart : INodeAppLoginStart
    {
        public bool IsEnabled { get; private set; }
        public void SetEnabled(bool value) => IsEnabled = value;
        public void ApplyDefault() => SetEnabled(true);
    }

    private static NodeAppOptions Options(NodeAppPaths paths, NodeAppLog log, INodeAppLoginStart? loginStart = null) =>
        new(
            paths,
            "credential.json",
            file => new NodeCredentialFile(file),
            loginStart ?? new LoginStart(),
            NodeAppPlatform.Windows,
            NodeAppStrings.English,
            log
        );

    private static async Task Until(Func<bool> probe)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (!probe())
            await Task.Delay(20, deadline.Token);
    }

    private static Task Connected(NodeAppConnection connection) =>
        Until(() => connection.State.Status == NodeAppStatus.Connected);

    // Pairs through a link and accepts the registration at the peer.
    private static async Task<NodeCoreSocket> Pair(NodeAppController app, NodeCorePeer peer, string nodeId, string token)
    {
        var request = app.BeginPairing(NodePairingLinkTests.PairingLink(peer.Url, nodeId, token), pasted: false);
        Assert.NotNull(request?.Pairing);
        Assert.True((await app.CompletePairing(request, NodeAppDialogResult.Accept)).Applied);
        var socket = await peer.Accept();
        Assert.Contains("id=" + nodeId, socket.Query);
        await socket.Register(nodeId);
        return socket;
    }

    private static JsonObject Settings(NodeAppPaths paths) =>
        JsonNode.Parse(File.ReadAllText(paths.Settings))!.AsObject();

    [Fact]
    public async Task Pair_pause_restart_resume_and_forget_against_a_WebSocket_peer()
    {
        using var root = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        var paths = NodeAppPaths.Under(root.Path);
        var credentials = new NodeCredentialFile(Path.Combine(paths.State, "credential.json"));
        using var log = new NodeAppLog(paths.Logs);
        var options = Options(paths, log);
        const string token = "synthetic-app-token";
        var link = NodePairingLinkTests.PairingLink(peer.Url, "one", token);
        await using (var app = new NodeAppController(options))
        {
            await app.Start();
            var confirmation = app.BeginPairing(link, pasted: false);
            Assert.NotNull(confirmation?.Pairing);
            await app.CompletePairing(confirmation, NodeAppDialogResult.Accept);
            var socket = await peer.Accept();
            Assert.Contains("id=one", socket.Query);
            Assert.Contains("auth=" + token, socket.Query);
            Assert.Equal("app", (await socket.Register())["launchInfo"]!["method"]!.ToString());
            var connection = Assert.Single(app.Connections);
            await Connected(connection);
            // The first connection keeps the app's own locations.
            Assert.True(connection.Root);
            Assert.Equal(paths.Agents, connection.AgentsDirectory);
            Assert.Equal(paths.State, connection.StateDirectory);
            Assert.Equal(token, (await credentials.Load())!.AuthToken);
            await app.Pause(connection);
            Assert.Equal(NodeAppStatus.Paused, connection.State.Status);
            Assert.Equal(NodeAppIcon.Paused, app.Icon);
            Assert.Equal(WebSocketCloseStatus.NormalClosure, (await socket.Closed.WaitAsync(TimeSpan.FromSeconds(10))).Item1);
        }
        await using (var reopened = new NodeAppController(options))
        {
            await reopened.Start();
            var connection = Assert.Single(reopened.Connections);
            Assert.Equal(NodeAppStatus.Paused, connection.State.Status);
            Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
            await reopened.Resume(connection);
            var socket = await peer.Accept();
            await socket.Register();
            await Connected(connection);
            Directory.CreateDirectory(paths.Agents);
            var agentFile = Path.Combine(paths.Agents, "kept.txt");
            await File.WriteAllTextAsync(agentFile, "kept");
            await reopened.Forget(connection);
            Assert.Empty(reopened.Connections);
            Assert.Equal(NodeAppIcon.Dimmed, reopened.Icon);
            Assert.Equal(NodeAppStrings.English[NodeAppText.StateNotPaired], reopened.StatusLine);
            Assert.Null(await credentials.Load());
            Assert.True(File.Exists(agentFile));
        }
        log.Dispose();
        foreach (var path in Directory.GetFiles(paths.Logs))
            Assert.DoesNotContain(token, await File.ReadAllTextAsync(path));
    }

    [Fact]
    public async Task Two_servers_pause_separately_restore_after_restart_and_replace_in_place()
    {
        using var root = new TempDirectory();
        await using var first = await NodeCorePeer.Start();
        await using var second = await NodeCorePeer.Start();
        var paths = NodeAppPaths.Under(root.Path);
        using var log = new NodeAppLog(paths.Logs);
        var options = Options(paths, log);
        var strings = NodeAppStrings.English;
        string addedId;
        string addedFolder;
        await using (var app = new NodeAppController(options))
        {
            await app.Start();
            var firstSocket = await Pair(app, first, "one", "synthetic-first");
            var request = app.BeginPairing(NodePairingLinkTests.PairingLink(second.Url, "two", "synthetic-second"), pasted: false);
            // A different server adds a connection; the confirmation names the one that stays.
            Assert.Null(request!.Replaces);
            var host = NodePairing.DisplayHostOf(first.Url);
            Assert.Contains(strings.Format(NodeAppText.PairKeeps, ("hosts", host)), request.Dialog.Body);
            Assert.True((await app.CompletePairing(request, NodeAppDialogResult.Accept)).Applied);
            var secondSocket = await second.Accept();
            await secondSocket.Register("two");
            Assert.Equal(2, app.Connections.Count);
            var (one, two) = (app.Connections[0], app.Connections[1]);
            await Connected(one);
            await Connected(two);
            Assert.True(one.Root);
            Assert.False(two.Root);
            addedId = two.Id;
            addedFolder = NodeAppConnections.FolderName(NodePairing.DisplayHostOf(second.Url));
            Assert.Equal(Path.Combine(root.Path, addedFolder, "agents"), two.AgentsDirectory);
            Assert.Equal(Path.Combine(paths.State, "connections", two.Id), two.StateDirectory);
            Assert.Equal("synthetic-second", (await new NodeCredentialFile(Path.Combine(two.StateDirectory, "credential.json")).Load())!.AuthToken);
            Assert.Equal("synthetic-first", (await new NodeCredentialFile(Path.Combine(paths.State, "credential.json")).Load())!.AuthToken);
            Assert.Equal(NodeAppIcon.Normal, app.Icon);
            Assert.Equal(strings.Format(NodeAppText.SummaryConnected, ("count", 2)), app.StatusLine);
            var menu = app.Menu();
            Assert.Equal([one.Id, two.Id], menu.Where(item => item.Kind == NodeAppMenuItemKind.Submenu).Select(item => item.Connection));
            Assert.Contains(menu, item => item.Command == NodeAppCommand.PauseAll);

            // Pause is per connection.
            await app.Pause(two);
            Assert.Equal(WebSocketCloseStatus.NormalClosure, (await secondSocket.Closed.WaitAsync(TimeSpan.FromSeconds(10))).Item1);
            Assert.Equal(NodeAppStatus.Paused, two.State.Status);
            Assert.Equal(NodeAppStatus.Connected, one.State.Status);
            Assert.Equal(NodeAppIcon.Normal, app.Icon);
            Assert.Equal(strings.Format(NodeAppText.SummaryPartlyConnected, ("connected", 1), ("count", 2)), app.StatusLine);

            await app.PauseAll();
            Assert.Equal(WebSocketCloseStatus.NormalClosure, (await firstSocket.Closed.WaitAsync(TimeSpan.FromSeconds(10))).Item1);
            Assert.Equal(NodeAppIcon.Paused, app.Icon);
            Assert.Equal(strings[NodeAppText.StatePaused], app.StatusLine);
            Assert.Contains(app.Menu(), item => item.Command == NodeAppCommand.ResumeAll);
        }
        var saved = Settings(paths);
        Assert.Null(saved["connection"]);
        Assert.All(saved["connections"]!.AsArray(), entry => Assert.True(entry!["paused"]!.GetValue<bool>()));

        await using (var reopened = new NodeAppController(options))
        {
            await reopened.Start();
            Assert.Equal(2, reopened.Connections.Count);
            Assert.All(reopened.Connections, connection => Assert.Equal(NodeAppStatus.Paused, connection.State.Status));
            Assert.Equal(addedId, reopened.Connections[1].Id);
            Assert.True(await first.NoConnectionWithin(TimeSpan.FromMilliseconds(300)));
            Assert.True(await second.NoConnectionWithin(TimeSpan.FromMilliseconds(300)));
            await reopened.ResumeAll();
            await (await first.Accept()).Register("one");
            var secondSocket = await second.Accept();
            await secondSocket.Register("two");
            await Until(() => reopened.Connections.All(connection => connection.State.Status == NodeAppStatus.Connected));

            // The same server with another Node ID replaces that server's connection in place.
            var two = reopened.Connections[1];
            var request = reopened.BeginPairing(NodePairingLinkTests.PairingLink(second.Url, "three", "synthetic-third"), pasted: false);
            Assert.Same(two, request!.Replaces);
            Assert.Contains(
                strings.Format(NodeAppText.PairReplaces, ("host", NodePairing.DisplayHostOf(second.Url)), ("node", "two")),
                request.Dialog.Body
            );
            Assert.True((await reopened.CompletePairing(request, NodeAppDialogResult.Accept)).Applied);
            Assert.Equal(WebSocketCloseStatus.NormalClosure, (await secondSocket.Closed.WaitAsync(TimeSpan.FromSeconds(10))).Item1);
            await (await second.Accept()).Register("three");
            Assert.Equal(2, reopened.Connections.Count);
            Assert.Same(two, reopened.Connections[1]);
            await Until(() => two.State is { Status: NodeAppStatus.Connected, NodeId: "three" });
            Assert.Equal("three", (await two.Credentials.Load())!.NodeId);

            // Forget removes the connection's state directory and keeps its Agent files.
            Directory.CreateDirectory(two.AgentsDirectory);
            var kept = Path.Combine(two.AgentsDirectory, "kept.txt");
            await File.WriteAllTextAsync(kept, "kept");
            await reopened.Forget(two);
            Assert.False(Directory.Exists(two.StateDirectory));
            Assert.True(File.Exists(kept));
            var remaining = Assert.Single(reopened.Connections);
            Assert.True(remaining.Root);
            // Back to one connection: the one-connection menu.
            Assert.DoesNotContain(reopened.Menu(), item => item.Kind == NodeAppMenuItemKind.Submenu);
        }
        var entry = Assert.Single(Settings(paths)["connections"]!.AsArray());
        Assert.Equal("c0", entry!["id"]!.ToString());
    }

    [Fact]
    public async Task Upgrade_from_one_connection_keeps_its_locations_pause_and_settings()
    {
        using var root = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        var paths = NodeAppPaths.Under(root.Path);
        Directory.CreateDirectory(paths.State);
        // What the one-connection app wrote.
        await File.WriteAllTextAsync(
            paths.Settings,
            new JsonObject
            {
                ["connection"] = new JsonObject { ["baseUrl"] = peer.Url, ["nodeId"] = "one", ["paused"] = true },
                ["loginStartDefaulted"] = true,
                ["updateCheckedAt"] = 1234,
                ["desktopControl"] = false,
            }.ToJsonString()
        );
        await new NodeCredentialFile(Path.Combine(paths.State, "credential.json")).Save(
            new NodeCredential("one", "synthetic-upgrade") { BaseUrl = peer.Url }
        );
        using var log = new NodeAppLog(paths.Logs);
        await using var app = new NodeAppController(Options(paths, log));
        await app.Start();
        var connection = Assert.Single(app.Connections);
        Assert.True(connection.Root);
        Assert.Equal(paths.State, connection.StateDirectory);
        Assert.Equal(paths.Agents, connection.AgentsDirectory);
        Assert.Equal(NodeAppStatus.Paused, connection.State.Status);
        Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
        await app.Resume(connection);
        await (await peer.Accept()).Register();
        await Connected(connection);
        var saved = Settings(paths);
        Assert.Null(saved["connection"]);
        var entry = Assert.Single(saved["connections"]!.AsArray())!;
        Assert.Equal("c0", entry["id"]!.ToString());
        Assert.Equal(peer.Url.TrimEnd('/'), entry["baseUrl"]!.ToString().TrimEnd('/'));
        Assert.False(entry["paused"]!.GetValue<bool>());
        Assert.Null(entry["folder"]);
        Assert.Equal(1234, saved["updateCheckedAt"]!.GetValue<long>());
        Assert.False(saved["desktopControl"]!.GetValue<bool>());
        Assert.True(saved["loginStartDefaulted"]!.GetValue<bool>());
    }

    [Fact]
    public async Task At_most_five_servers_and_one_connection_per_server()
    {
        using var root = new TempDirectory();
        var paths = NodeAppPaths.Under(root.Path);
        var connections = new JsonArray();
        // Five servers nothing listens on; they stay Connecting.
        for (var index = 0; index < NodeAppConnections.MaxConnections; index++)
        {
            var url = "http://127.0.0.1:" + (9 + index);
            var id = index == 0 ? "c0" : "abcde" + index;
            var folder = index == 0 ? null : "127.0.0.1-" + (9 + index);
            var entry = new JsonObject { ["id"] = id, ["baseUrl"] = url, ["nodeId"] = "n" + index, ["paused"] = false };
            if (folder is not null)
                entry["folder"] = folder;
            connections.Add(entry);
            var directory = index == 0 ? paths.State : Path.Combine(paths.State, "connections", id);
            await new NodeCredentialFile(Path.Combine(directory, "credential.json")).Save(
                new NodeCredential("n" + index, "synthetic-" + index) { BaseUrl = url }
            );
        }
        // A second entry for the first server's address isn't a connection of its own.
        connections.Add(new JsonObject { ["id"] = "abcde9", ["baseUrl"] = "http://127.0.0.1:9", ["nodeId"] = "dup", ["folder"] = "dup" });
        await new NodeCredentialFile(Path.Combine(paths.State, "connections", "abcde9", "credential.json")).Save(
            new NodeCredential("dup", "synthetic-dup") { BaseUrl = "http://127.0.0.1:9" }
        );
        await File.WriteAllTextAsync(paths.Settings, new JsonObject { ["connections"] = connections }.ToJsonString());
        using var log = new NodeAppLog(paths.Logs);
        await using var app = new NodeAppController(Options(paths, log));
        await app.Start();
        Assert.Equal(NodeAppConnections.MaxConnections, app.Connections.Count);
        Assert.Equal(NodeAppIcon.Dimmed, app.Icon);

        var sixth = app.BeginPairing(NodePairingLinkTests.PairingLink("http://127.0.0.1:20", "six", "synthetic-six"), pasted: false);
        Assert.Null(sixth!.Pairing);
        Assert.Equal(
            NodeAppStrings.English.Format(NodeAppText.PairLimit, ("count", NodeAppConnections.MaxConnections)),
            sixth.Dialog.Heading
        );
        await app.CompletePairing(sixth, NodeAppDialogResult.Accept);

        // A server already connected is replaced even at the limit.
        var again = app.BeginPairing(NodePairingLinkTests.PairingLink("http://127.0.0.1:11", "other", "synthetic-other"), pasted: false);
        Assert.Same(app.Connections[2], again!.Replaces);
        await app.CompletePairing(again, NodeAppDialogResult.Cancel);
    }
}
