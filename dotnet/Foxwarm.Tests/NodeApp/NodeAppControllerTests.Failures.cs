using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.DesktopControl;
using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

// Several connections where things go wrong: Agent folders that outlive their server, Pause all
// with connections in other states, credentials that can't be read, settings that can't be
// written, servers that differ only by path, and registrations that arrive together.
public sealed partial class NodeAppControllerTests
{
    // A credential file that fails to load while the test says so.
    private sealed class FlakyCredentials(string path, Dictionary<string, int> failures) : INodeCredentialStore
    {
        private readonly NodeCredentialFile file = new(path);

        public Task<NodeCredential?> Load()
        {
            lock (failures)
                if (failures.TryGetValue(path, out var left) && left != 0)
                {
                    failures[path] = left - 1;
                    throw new IOException("The file is in use by another process.");
                }
            return file.Load();
        }

        public Task Save(NodeCredential credential) => file.Save(credential);

        public Task Delete() => file.Delete();
    }

    // The first ApplyDefault waits until the test releases it.
    private sealed class SlowLoginStart : INodeAppLoginStart
    {
        internal int Calls;
        internal readonly ManualResetEventSlim Release = new();
        public bool IsEnabled { get; private set; }

        public void SetEnabled(bool value) => IsEnabled = value;

        public void ApplyDefault()
        {
            if (Interlocked.Increment(ref Calls) == 1)
                Release.Wait(TimeSpan.FromSeconds(10));
            IsEnabled = true;
        }
    }

    // A desktop whose capture waits until the test releases it, so a screenshot call stays
    // admitted and holds its connection's Pause in the drain.
    private sealed class SlowDesktop : IDesktopDriver
    {
        internal readonly ManualResetEventSlim Capturing = new();
        internal readonly ManualResetEventSlim Release = new();

        public string Platform => "windows";

        public DesktopOverlay Overlay { get; } = new(run => run(), _ => () => { });

        public DesktopUnavailable Check() => DesktopUnavailable.None;

        public IReadOnlyList<DesktopMonitor> Monitors() => [new("DISPLAY1", 0, 0, 1920, 1080, true)];

        public bool IsOpen(DesktopWindow window) => false;

        public Task<IReadOnlyList<DesktopWindow>> Windows() => Task.FromResult<IReadOnlyList<DesktopWindow>>([]);

        public Task<DesktopImage> CaptureWindow(DesktopWindow window, int width, int height, int maxBytes, CancellationToken token)
        {
            Capturing.Set();
            Release.Wait(TimeSpan.FromSeconds(10));
            return Task.FromResult(new DesktopImage([0x89, 0x50, 0x4E, 0x47], "image/png", width, height));
        }

        public Task Activate(DesktopWindow window, CancellationToken token) => Task.CompletedTask;

        public bool IsForeground(DesktopWindow window, (int X, int Y)? point) => true;

        public (int X, int Y)? Cursor() => null;

        public bool CanPress(string key) => true;

        public Task<DesktopImage> Capture(DesktopMonitor monitor, int width, int height, int maxBytes)
        {
            Capturing.Set();
            Release.Wait(TimeSpan.FromSeconds(10));
            return Task.FromResult(new DesktopImage([0x89, 0x50, 0x4E, 0x47], "image/png", width, height));
        }

        public bool Send(DesktopInput input) => true;
    }

    private static async Task Seed(NodeAppPaths paths, params (string Id, string Url, string NodeId, bool Paused)[] entries)
    {
        var list = new JsonArray();
        foreach (var (id, url, nodeId, paused) in entries)
        {
            var entry = new JsonObject { ["id"] = id, ["baseUrl"] = url, ["nodeId"] = nodeId, ["paused"] = paused };
            if (id != "c0")
                entry["folder"] = "folder-" + id;
            list.Add(entry);
            var directory = id == "c0" ? paths.State : Path.Combine(paths.State, "connections", id);
            await new NodeCredentialFile(Path.Combine(directory, "credential.json")).Save(
                new NodeCredential(nodeId, "synthetic-" + id) { BaseUrl = url }
            );
        }
        await File.WriteAllTextAsync(paths.Settings, new JsonObject { ["connections"] = list, ["loginStartDefaulted"] = false }.ToJsonString());
    }

    // A finished command in the registry of the Agent `main` under the folder, as a client
    // records it; without server, as before servers were recorded.
    private static async Task<string> SeedFinishedCommand(string agents, string nodeId)
    {
        var exec = Path.Combine(agents, "main", ".temp", "exec");
        Directory.CreateDirectory(exec);
        var log = Path.Combine(exec, "seeded.log");
        await File.WriteAllTextAsync(log, "SYNTHETICRESULT");
        await File.WriteAllTextAsync(
            log + ".exit.json",
            new JsonObject { ["exitCode"] = 0, ["finishedAt"] = DateTimeOffset.UtcNow.ToString("O") }.ToJsonString()
        );
        var registry = Path.Combine(exec, "running-exec.json");
        await File.WriteAllTextAsync(
            registry,
            new JsonObject
            {
                ["execs"] = new JsonArray(
                    new JsonObject
                    {
                        ["id"] = "seeded-otter",
                        ["pid"] = Environment.ProcessId,
                        ["sessionId"] = "main/own",
                        ["agentName"] = "main",
                        ["nodeId"] = nodeId,
                        ["command"] = "printf SYNTHETICRESULT",
                        ["initialCwd"] = agents,
                        ["logPath"] = log,
                        ["statusPath"] = log + ".exit.json",
                        ["cwdPath"] = log + ".cwd.txt",
                        ["startedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                        ["notifyOnCompletion"] = true,
                        ["completionCapability"] = "synthetic-original-grant",
                    }
                ),
            }.ToJsonString()
        );
        return registry;
    }

    private static async Task NoSessionEvent(NodeCoreSocket socket) =>
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => socket.Next("session_event", 1.5));

    [Fact]
    public async Task An_upgraded_connection_still_receives_its_commands_results()
    {
        using var root = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        var paths = NodeAppPaths.Under(root.Path);
        Directory.CreateDirectory(paths.State);
        await File.WriteAllTextAsync(
            paths.Settings,
            new JsonObject { ["connection"] = new JsonObject { ["baseUrl"] = peer.Url, ["nodeId"] = "one", ["paused"] = false } }.ToJsonString()
        );
        await new NodeCredentialFile(Path.Combine(paths.State, "credential.json")).Save(
            new NodeCredential("one", "synthetic-upgrade") { BaseUrl = peer.Url }
        );
        await SeedFinishedCommand(paths.Agents, "one");
        using var log = new NodeAppLog(paths.Logs);
        await using var app = new NodeAppController(Options(paths, log));
        await app.Start();
        var socket = await peer.Accept();
        await socket.Register("one");
        var completion = await socket.Next("session_event");
        Assert.Equal("main/own", completion["sessionId"]!.ToString());
        Assert.Equal("synthetic-original-grant", completion["completionCapability"]!.ToString());
        Assert.Contains("SYNTHETICRESULT", completion["message"]!.ToString());
    }

    [Fact]
    public async Task A_forgotten_servers_commands_never_report_to_the_next_connection_in_its_folders()
    {
        using var root = new TempDirectory();
        await using var first = await NodeCorePeer.Start();
        await using var next = await NodeCorePeer.Start();
        await using var further = await NodeCorePeer.Start();
        var paths = NodeAppPaths.Under(root.Path);
        // The first server's connection is paused, so its finished command waits for it.
        await Seed(paths, ("c0", first.Url, "one", true));
        var registry = await SeedFinishedCommand(paths.Agents, "one");
        using var log = new NodeAppLog(paths.Logs);
        await using var app = new NodeAppController(Options(paths, log));
        await app.Start();
        await app.Forget(Assert.Single(app.Connections));

        // Another server, with a Node of the same name, gets the first connection's locations.
        var socket = await Pair(app, next, "one", "synthetic-next");
        var connection = Assert.Single(app.Connections);
        Assert.Equal(paths.Agents, connection.AgentsDirectory);
        await Connected(connection);
        await NoSessionEvent(socket);
        // The command stays recorded for its own server.
        var entry = Assert.Single(JsonNode.Parse(await File.ReadAllTextAsync(registry))!["execs"]!.AsArray())!;
        Assert.Equal("seeded-otter", entry["id"]!.ToString());
        Assert.True(NodeServerAddress.Same(first.Url, entry["server"]!.ToString()));

        // A further connection forgotten with its command: the next pairing for that host gets
        // a folder of its own, and doesn't receive the command either.
        var added = await Pair(app, further, "two", "synthetic-two");
        var two = app.Connections[1];
        await Connected(two);
        var folder = two.AgentsDirectory;
        await app.Pause(two);
        await SeedFinishedCommand(folder, "two");
        await app.Forget(two);
        var again = await Pair(app, further, "two", "synthetic-again");
        var replacement = app.Connections[1];
        Assert.NotEqual(folder, replacement.AgentsDirectory);
        await Connected(replacement);
        await NoSessionEvent(again);
    }

    [Fact]
    public async Task Pause_all_closes_every_gate_first_and_persists_connections_that_need_attention()
    {
        using var root = new TempDirectory();
        await using var first = await NodeCorePeer.Start();
        await using var second = await NodeCorePeer.Start();
        await using var third = await NodeCorePeer.Start();
        var paths = NodeAppPaths.Under(root.Path);
        using var log = new NodeAppLog(paths.Logs);
        var desktop = new SlowDesktop();
        var options = Options(paths, log) with { Desktop = desktop };
        await using (var app = new NodeAppController(options))
        {
            await app.Start();
            var firstSocket = await Pair(app, first, "one", "synthetic-one");
            await Pair(app, second, "two", "synthetic-two");
            var thirdSocket = await Pair(app, third, "three", "synthetic-three");
            await Until(() => app.Connections.All(connection => connection.State.Status == NodeAppStatus.Connected));
            // Another computer takes the third Node.
            await thirdSocket.Close(WebSocketCloseStatus.NormalClosure, "Node connection replaced");
            await Until(() => app.Connections[2].State.Status == NodeAppStatus.Elsewhere);
            Assert.Contains(app.Menu(), item => item.Command == NodeAppCommand.PauseAll);

            // A call on the first connection holds its Pause in the drain.
            await firstSocket.Send(
                new JsonObject { ["type"] = "tool_call", ["callId"] = "held", ["tool"] = "desktop_screenshot", ["args"] = new JsonObject(), ["agentName"] = "main" }
            );
            Assert.True(desktop.Capturing.Wait(TimeSpan.FromSeconds(10)));
            var pausing = app.PauseAll();
            // Every connection refuses new work before any of them has finished closing.
            Assert.All(app.Connections, connection => Assert.Equal(NodeAppStatus.Paused, connection.State.Status));
            Assert.False(pausing.IsCompleted);
            desktop.Release.Set();
            await pausing;
        }
        Assert.All(Settings(paths)["connections"]!.AsArray(), entry => Assert.True(entry!["paused"]!.GetValue<bool>()));
        await using (var reopened = new NodeAppController(options))
        {
            await reopened.Start();
            Assert.All(reopened.Connections, connection => Assert.Equal(NodeAppStatus.Paused, connection.State.Status));
            Assert.True(await third.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
            Assert.True(await first.NoConnectionWithin(TimeSpan.FromMilliseconds(100)));
        }
    }

    [Fact]
    public async Task An_unreadable_credential_keeps_its_connection_until_it_reads_again()
    {
        using var root = new TempDirectory();
        await using var first = await NodeCorePeer.Start();
        await using var second = await NodeCorePeer.Start();
        var paths = NodeAppPaths.Under(root.Path);
        await Seed(paths, ("c0", first.Url, "one", false), ("abcdef", second.Url, "two", false));
        var rootFile = Path.Combine(paths.State, "credential.json");
        var addedFile = Path.Combine(paths.State, "connections", "abcdef", "credential.json");
        // The first file fails once (read again at once); the second keeps failing.
        var failures = new Dictionary<string, int> { [rootFile] = 1, [addedFile] = -1 };
        using var log = new NodeAppLog(paths.Logs);
        var options = Options(paths, log) with
        {
            Credentials = file => new FlakyCredentials(file, failures),
            CredentialRetryDelay = TimeSpan.FromMilliseconds(10),
        };
        await using (var app = new NodeAppController(options))
        {
            await app.Start();
            await (await first.Accept()).Register("one");
            var (one, two) = (app.Connections[0], app.Connections[1]);
            await Connected(one);
            Assert.Equal(NodeAppStatus.Unreadable, two.State.Status);
            Assert.Equal(NodeAppIcon.Attention, app.Icon);
            Assert.True(await second.NoConnectionWithin(TimeSpan.FromMilliseconds(300)));
            var row = Assert.Single(app.Menu(), item => item.Connection == two.Id && item.Kind == NodeAppMenuItemKind.Submenu);
            Assert.Contains(row.Children!, item => item.Command == NodeAppCommand.RetryNow);
            Assert.Equal(2, Settings(paths)["connections"]!.AsArray().Count);

            // Still unreadable: nothing changes.
            await app.RetryNow(two);
            Assert.Equal(NodeAppStatus.Unreadable, two.State.Status);
            lock (failures)
                failures[addedFile] = 0;
            await app.RetryNow(two);
            await (await second.Accept()).Register("two");
            await Connected(two);
        }
        // A credential that is gone ends its connection.
        File.Delete(addedFile);
        await using (var reopened = new NodeAppController(options))
        {
            await reopened.Start();
            Assert.Single(reopened.Connections);
            Assert.Single(Settings(paths)["connections"]!.AsArray());
        }
    }

    [Fact]
    public async Task A_pairing_that_cannot_be_saved_is_not_applied()
    {
        using var root = new TempDirectory();
        await using var first = await NodeCorePeer.Start();
        await using var second = await NodeCorePeer.Start();
        var paths = NodeAppPaths.Under(root.Path);
        using var log = new NodeAppLog(paths.Logs);
        await using var app = new NodeAppController(Options(paths, log));
        await app.Start();
        await Pair(app, first, "one", "synthetic-one");
        // The first registration saves the login-start default on the connection's own
        // thread; wait for that write before replacing the settings file.
        await Until(() => Settings(paths)["loginStartDefaulted"]?.GetValue<bool>() == true);
        // The settings can't be replaced any more.
        File.Delete(paths.Settings);
        Directory.CreateDirectory(paths.Settings);
        var request = app.BeginPairing(NodePairingLinkTests.PairingLink(second.Url, "two", "synthetic-two"), pasted: false);
        var outcome = await app.CompletePairing(request!, NodeAppDialogResult.Accept);
        Assert.False(outcome.Applied);
        Assert.Equal(NodeAppStrings.English[NodeAppText.PairSaveFailed], outcome.Message!.Heading);
        Assert.Single(app.Connections);
        Assert.False(Directory.Exists(Path.Combine(paths.State, "connections")));
        Assert.True(await second.NoConnectionWithin(TimeSpan.FromMilliseconds(300)));
    }

    [Fact]
    public async Task Servers_on_one_host_are_named_with_their_paths()
    {
        using var root = new TempDirectory();
        var paths = NodeAppPaths.Under(root.Path);
        // Nothing listens there; the connections stay Connecting.
        await Seed(paths, ("c0", "http://127.0.0.1:9/one", "same", false), ("abcdef", "http://127.0.0.1:9/two", "same", false));
        using var log = new NodeAppLog(paths.Logs);
        await using var app = new NodeAppController(Options(paths, log));
        await app.Start();
        Assert.Equal(2, app.Connections.Count);
        var rows = app.Menu().Where(item => item.Kind == NodeAppMenuItemKind.Submenu).Select(item => item.Text).ToArray();
        Assert.StartsWith("127.0.0.1:9/one — ", rows[0]);
        Assert.StartsWith("127.0.0.1:9/two — ", rows[1]);
        Assert.Equal("127.0.0.1:9/two", app.StateOf(app.Connections[1]).Host);
        // The path's letter case makes another server; the confirmation names the paths.
        var request = app.BeginPairing(NodePairingLinkTests.PairingLink("http://127.0.0.1:9/One", "same", "synthetic-new"), pasted: false);
        Assert.Null(request!.Replaces);
        Assert.Equal(NodeAppStrings.English.Format(NodeAppText.PairHeading, ("host", "127.0.0.1:9/One"), ("node", "same")), request.Dialog.Heading);
        await app.CompletePairing(request, NodeAppDialogResult.Cancel);
        // A trailing slash doesn't.
        var replacing = app.BeginPairing(NodePairingLinkTests.PairingLink("http://127.0.0.1:9/two/", "other", "synthetic-other"), pasted: false);
        Assert.Same(app.Connections[1], replacing!.Replaces);
        await app.CompletePairing(replacing, NodeAppDialogResult.Cancel);
    }

    [Fact]
    public async Task The_login_start_default_is_applied_once_when_two_connections_register_together()
    {
        using var root = new TempDirectory();
        await using var first = await NodeCorePeer.Start();
        await using var second = await NodeCorePeer.Start();
        var paths = NodeAppPaths.Under(root.Path);
        await Seed(paths, ("c0", first.Url, "one", false), ("abcdef", second.Url, "two", false));
        var loginStart = new SlowLoginStart();
        using var log = new NodeAppLog(paths.Logs);
        await using var app = new NodeAppController(Options(paths, log, loginStart));
        await app.Start();
        await (await first.Accept()).Register("one");
        await Until(() => Volatile.Read(ref loginStart.Calls) == 1);
        // The second registers while the first still applies the default.
        await (await second.Accept()).Register("two");
        await Connected(app.Connections[1]);
        loginStart.Release.Set();
        await Connected(app.Connections[0]);
        Assert.Equal(1, loginStart.Calls);
        Assert.True(Settings(paths)["loginStartDefaulted"]!.GetValue<bool>());
    }
}
