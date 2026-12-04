using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

// The shared app controller over the Node core, against an owned Main-like peer: pairing
// through the confirmation, persisted Pause, Forget, the server's close signals and the
// rules for dropped links.
public sealed class NodeAppControllerTests
{
    private sealed class LoginStart : INodeAppLoginStart
    {
        internal int Defaults;
        public bool IsEnabled { get; private set; }

        public void SetEnabled(bool enabled) => IsEnabled = enabled;

        public void ApplyDefault()
        {
            Defaults++;
            IsEnabled = true;
        }
    }

    private sealed class Feed(NodeAppRelease? release) : INodeAppUpdateFeed
    {
        public Task<NodeAppRelease?> Latest(CancellationToken cancellation) => Task.FromResult(release);
    }

    private sealed class App : IAsyncDisposable
    {
        private readonly SemaphoreSlim changes = new(0);
        private readonly List<NodeAppNotice> notices = [];

        internal App(
            string root,
            LoginStart? login = null,
            INodeAppUpdateFeed? updates = null,
            NodeAppVersion? version = null,
            NodeAppPlatform platform = NodeAppPlatform.Windows
        )
        {
            Paths = NodeAppPaths.Under(root);
            Credentials = new NodeCredentialFile(System.IO.Path.Combine(Paths.State, "credential.json"));
            Login = login ?? new LoginStart();
            Log = new NodeAppLog(Paths.Logs);
            Controller = new NodeAppController(
                new NodeAppOptions(Paths, Credentials, Login, platform, NodeAppStrings.English, Log)
                {
                    Changed = () => changes.Release(),
                    Notify = notice =>
                    {
                        lock (notices)
                            notices.Add(notice);
                    },
                    Backoff = _ => TimeSpan.FromMilliseconds(100),
                    LocalTrigger = false,
                    Updates = updates,
                    Version = version ?? new NodeAppVersion("0.9.8", 100),
                }
            );
        }

        internal NodeAppPaths Paths { get; }
        internal NodeCredentialFile Credentials { get; }
        internal LoginStart Login { get; }
        internal NodeAppLog Log { get; }
        internal NodeAppController Controller { get; }

        internal NodeAppNotice[] Notices
        {
            get
            {
                lock (notices)
                    return notices.ToArray();
            }
        }

        internal async Task Until(Func<bool> condition, double seconds = 10)
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(seconds));
            while (!condition())
            {
                try
                {
                    await changes.WaitAsync(TimeSpan.FromMilliseconds(50), deadline.Token);
                }
                catch (OperationCanceledException)
                {
                    throw new TimeoutException("Condition not reached; state " + Controller.State);
                }
            }
        }

        internal Task Status(NodeAppStatus status, double seconds = 10) =>
            Until(() => Controller.State.Status == status, seconds);

        internal async Task Pair(string link, NodeAppDialogResult answer = NodeAppDialogResult.Accept)
        {
            var request = Controller.BeginPairing(link, pasted: false);
            Assert.NotNull(request);
            Assert.NotNull(request.Pairing);
            await Controller.CompletePairing(request, answer);
        }

        public async ValueTask DisposeAsync()
        {
            await Controller.DisposeAsync();
            Log.Dispose();
        }
    }

    private static string Link(NodeCorePeer peer, string nodeId = "one", string token = "synthetic-app-token") =>
        NodePairingLink.Compose(new NodePairing(peer.Url, nodeId, token));

    [Fact]
    public async Task Pairing_confirms_stores_the_credential_and_connects_as_an_app_node()
    {
        using var root = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using var app = new App(root.Path);
        await app.Controller.Start();
        Assert.Equal(NodeAppStatus.NotPaired, app.Controller.State.Status);
        Assert.False(File.Exists(app.Paths.Settings));

        // Cancel changes nothing.
        await app.Pair(Link(peer), NodeAppDialogResult.Cancel);
        Assert.Null(await app.Credentials.Load());
        Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(300)));

        await app.Pair(Link(peer));
        var socket = await peer.Accept();
        Assert.Contains("id=one", socket.Query);
        Assert.Contains("auth=synthetic-app-token", socket.Query);
        var registration = await socket.Register();
        var launch = registration["launchInfo"]!.AsObject();
        Assert.Equal("app", launch["method"]!.ToString());
        Assert.Equal(app.Paths.State, launch["stateDir"]!.ToString());
        Assert.Equal("0.9.8+100", launch["version"]!.ToString());
        Assert.Equal("cli-node", registration["nodeType"]!.ToString());
        await app.Status(NodeAppStatus.Connected);
        Assert.Equal(1, app.Login.Defaults);

        var stored = await app.Credentials.Load();
        Assert.Equal(("one", "synthetic-app-token", peer.Url.TrimEnd('/')), (stored!.NodeId, stored.AuthToken, stored.BaseUrl));
        var settings = NodeAppSettings.Load(app.Paths.Settings);
        Assert.Equal("one", settings.Connection!.NodeId);
        Assert.False(settings.Connection.Paused);
        Assert.True(settings.LoginStartDefaulted);

        // The same link again is a no-op message.
        var again = app.Controller.BeginPairing(Link(peer), pasted: true);
        Assert.Null(again!.Pairing);
        Assert.StartsWith("This computer is already connected to", again.Dialog.Heading);
        await app.Controller.CompletePairing(again, NodeAppDialogResult.Accept);

        // Logs never carry the token or the link.
        app.Log.Dispose();
        foreach (var log in Directory.GetFiles(app.Paths.Logs))
        {
            var text = File.ReadAllText(log);
            Assert.DoesNotContain("synthetic-app-token", text);
            Assert.DoesNotContain("pair?p=", text);
            Assert.Contains("state Connected", text);
        }
    }

    [Fact]
    public async Task One_confirmation_at_a_time_and_none_while_quitting()
    {
        using var root = new TempDirectory();
        await using var app = new App(root.Path);
        await app.Controller.Start();
        var link = NodePairingLink.Compose(new NodePairing("https://tenant.example.net", "one", "token"));
        var first = app.Controller.BeginPairing(link, pasted: false);
        Assert.NotNull(first);
        Assert.Null(app.Controller.BeginPairing(link, pasted: false));
        await app.Controller.CompletePairing(first!, NodeAppDialogResult.Cancel);
        var invalid = app.Controller.BeginPairing("foxwarm-node://pair?p=nonsense", pasted: true);
        Assert.Equal("This pairing code isn't valid.", invalid!.Dialog.Heading);
        Assert.Null(invalid.Pairing);
        await app.Controller.CompletePairing(invalid, NodeAppDialogResult.Accept);
        var empty = app.Controller.BeginPairing("  ", pasted: true);
        Assert.Equal("The clipboard doesn't contain a pairing code.", empty!.Dialog.Heading);
        await app.Controller.CompletePairing(empty, NodeAppDialogResult.Accept);
        await app.Controller.Quit();
        Assert.Null(app.Controller.BeginPairing(link, pasted: false));
    }

    [Fact]
    public async Task Pause_persists_across_restart_and_resume_reconnects()
    {
        using var root = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using (var app = new App(root.Path))
        {
            await app.Controller.Start();
            await app.Pair(Link(peer));
            var socket = await peer.Accept();
            await socket.Register();
            await app.Status(NodeAppStatus.Connected);
            await app.Controller.Pause();
            Assert.Equal(NodeAppStatus.Paused, app.Controller.State.Status);
            Assert.Equal((WebSocketCloseStatus.NormalClosure, "Paused on this computer"), await socket.Closed.WaitAsync(TimeSpan.FromSeconds(10)));
            Assert.True(NodeAppSettings.Load(app.Paths.Settings).Connection!.Paused);
            Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
        }
        await using (var app = new App(root.Path))
        {
            await app.Controller.Start();
            Assert.Equal(NodeAppStatus.Paused, app.Controller.State.Status);
            Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
            Assert.Contains(app.Controller.Menu(), item => item.Command == NodeAppCommand.Resume);
            await app.Controller.Resume();
            var socket = await peer.Accept();
            await socket.Register();
            await app.Status(NodeAppStatus.Connected);
            Assert.False(NodeAppSettings.Load(app.Paths.Settings).Connection!.Paused);
            // Start at login was defaulted once, after the first pairing.
            Assert.Equal(0, app.Login.Defaults);
        }
    }

    [Fact]
    public async Task Forget_closes_deletes_the_credential_and_keeps_agent_files()
    {
        using var root = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using var app = new App(root.Path);
        await app.Controller.Start();
        await app.Pair(Link(peer));
        var socket = await peer.Accept();
        await socket.Register();
        await app.Status(NodeAppStatus.Connected);
        var agentFile = Path.Combine(app.Paths.Agents, "main", "kept.txt");
        Directory.CreateDirectory(Path.GetDirectoryName(agentFile)!);
        await File.WriteAllTextAsync(agentFile, "kept");
        await File.WriteAllTextAsync(Path.Combine(app.Paths.State, "node_local_trigger_token"), "old");

        await app.Controller.Forget();
        Assert.Equal(NodeAppStatus.NotPaired, app.Controller.State.Status);
        Assert.Equal((WebSocketCloseStatus.NormalClosure, "Paused on this computer"), await socket.Closed.WaitAsync(TimeSpan.FromSeconds(10)));
        Assert.Null(await app.Credentials.Load());
        Assert.Null(NodeAppSettings.Load(app.Paths.Settings).Connection);
        Assert.False(File.Exists(Path.Combine(app.Paths.State, "node_local_trigger_token")));
        Assert.True(File.Exists(agentFile));
        Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
    }

    [Fact]
    public async Task Uninstall_drains_and_removes_the_connection_and_state_only_when_asked()
    {
        using var root = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        var keep = new App(Path.Combine(root.Path, "keep"), platform: NodeAppPlatform.MacOS);
        await keep.Controller.Start();
        await keep.Pair(Link(peer));
        var socket = await peer.Accept();
        await socket.Register();
        await keep.Status(NodeAppStatus.Connected);
        Assert.Contains(keep.Controller.Menu(), item => item.Kind == NodeAppMenuItemKind.Submenu && item.Text == "More");

        await keep.Controller.Uninstall(removeConnection: false);
        await socket.Closed.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.True(keep.Controller.Quitting);
        Assert.NotNull(await keep.Credentials.Load());
        Assert.True(File.Exists(keep.Paths.Settings));
        Assert.Null(keep.Controller.BeginPairing(Link(peer, "two"), pasted: false));
        await keep.DisposeAsync();

        var remove = new App(Path.Combine(root.Path, "remove"), platform: NodeAppPlatform.MacOS);
        await remove.Controller.Start();
        await remove.Pair(Link(peer));
        socket = await peer.Accept();
        await socket.Register();
        await remove.Status(NodeAppStatus.Connected);
        var agentFile = Path.Combine(remove.Paths.Agents, "main", "kept.txt");
        Directory.CreateDirectory(Path.GetDirectoryName(agentFile)!);
        await File.WriteAllTextAsync(agentFile, "kept");

        await remove.Controller.Uninstall(removeConnection: true);
        await socket.Closed.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Null(await remove.Credentials.Load());
        Assert.False(Directory.Exists(remove.Paths.State));
        Assert.True(File.Exists(agentFile));
        Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
        await remove.DisposeAsync();
    }

    [Fact]
    public async Task A_second_pairing_replaces_the_first_connection()
    {
        using var root = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using var app = new App(root.Path);
        await app.Controller.Start();
        await app.Pair(Link(peer));
        var first = await peer.Accept();
        await first.Register();
        await app.Status(NodeAppStatus.Connected);

        var request = app.Controller.BeginPairing(Link(peer, "two", "second-token"), pasted: true)!;
        Assert.Contains(request.Dialog.Body, line => line.StartsWith("This replaces the current connection to", StringComparison.Ordinal));
        await app.Controller.CompletePairing(request, NodeAppDialogResult.Accept);
        Assert.Equal("Paused on this computer", (await first.Closed.WaitAsync(TimeSpan.FromSeconds(10))).Reason);
        var second = await peer.Accept();
        Assert.Contains("id=two", second.Query);
        await second.Register("two");
        await app.Status(NodeAppStatus.Connected);
        Assert.Equal("two", app.Controller.State.NodeId);
        Assert.Equal("second-token", (await app.Credentials.Load())!.AuthToken);
    }

    [Fact]
    public async Task Server_signals_reach_the_attention_states_with_their_retry_rules()
    {
        using var root = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using var app = new App(root.Path);
        await app.Controller.Start();
        await app.Pair(Link(peer));
        var socket = await peer.Accept();
        await socket.Register();
        await app.Status(NodeAppStatus.Connected);

        // Replaced by another client: no automatic reconnect, wake and network changes don't
        // take the connection back, Reconnect here does.
        await socket.Close(WebSocketCloseStatus.NormalClosure, "Node connection replaced");
        await app.Status(NodeAppStatus.Elsewhere);
        Assert.Equal("In use on another computer", Assert.Single(app.Notices).Text);
        app.Controller.NetworkChanged();
        Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
        app.Controller.ReconnectHere();
        socket = await peer.Accept();
        await socket.Register();
        await app.Status(NodeAppStatus.Connected);

        // Rejected: Removed, retried only slowly; a network change retries now.
        await socket.Close(WebSocketCloseStatus.PolicyViolation, "Invalid node credentials");
        await app.Status(NodeAppStatus.Removed);
        Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
        app.Controller.NetworkChanged();
        socket = await peer.Accept();
        await socket.Register();
        await app.Status(NodeAppStatus.Connected);

        // Incompatible ends the connection loop; Download update names Main's channel.
        await socket.Close(WebSocketCloseStatus.NormalClosure, "bye");
        socket = await peer.Accept();
        await socket.Next();
        await socket.Send(
            new JsonObject
            {
                ["type"] = "registered",
                ["nodeId"] = "one",
                ["nodeProtocol"] = new JsonObject
                {
                    ["negotiated"] = 5,
                    ["master"] = new JsonObject { ["min"] = 5, ["max"] = 6 },
                },
            }
        );
        await app.Status(NodeAppStatus.Incompatible);
        Assert.Equal(
            "https://foxwarm.net/downloads/foxwarm-node-win-x64-setup-latest-v6.exe",
            app.Controller.DownloadUrl
        );
        Assert.Equal(3, app.Notices.Length);
    }

    [Fact]
    public async Task Update_check_reports_a_newer_build()
    {
        using var root = new TempDirectory();
        await using var app = new App(
            root.Path,
            updates: new Feed(new NodeAppRelease("0.9.9", 200, "foxwarm-node-win-x64-setup-latest-v3.exe"))
        );
        await app.Controller.Start();
        var dialog = await app.Controller.CheckForUpdates();
        Assert.Equal("Foxwarm Node 0.9.9 is available.", dialog.Heading);
        Assert.Equal("0.9.9", app.Controller.Update!.Version);
        Assert.Equal("https://foxwarm.net/downloads/foxwarm-node-win-x64-setup-latest-v3.exe", app.Controller.DownloadUrl);
        Assert.Contains(app.Controller.Menu(), item => item.Text == "Update available (0.9.9)");
        await using var current = new App(Path.Combine(root.Path, "b"), updates: new Feed(new NodeAppRelease("0.9.8", 100, null)));
        Assert.Equal("Foxwarm Node is up to date.", (await current.Controller.CheckForUpdates()).Heading);
        await using var failing = new App(Path.Combine(root.Path, "c"), updates: new Feed(null));
        Assert.Equal("Couldn't check for updates. Try again later.", (await failing.Controller.CheckForUpdates()).Heading);
    }

    [Fact]
    public void Update_manifest_parsing_takes_the_platform_asset()
    {
        var manifest =
            "{\"protocol\":3,\"version\":\"0.9.9\",\"build\":1800000000,\"commit\":\"abc\","
            + "\"windows\":{\"file\":\"foxwarm-node-win-x64-setup-latest-v3.exe\",\"sha256\":\"00\",\"bytes\":1},"
            + "\"macos\":{\"file\":\"../escape.zip\"}}";
        Assert.Equal(
            new NodeAppRelease("0.9.9", 1800000000, "foxwarm-node-win-x64-setup-latest-v3.exe"),
            NodeAppUpdateFeed.Parse(manifest, NodeAppPlatform.Windows)
        );
        Assert.Null(NodeAppUpdateFeed.Parse(manifest, NodeAppPlatform.MacOS)!.File);
        Assert.Null(NodeAppUpdateFeed.Parse("{\"version\":\"1\"}", NodeAppPlatform.Windows));
        Assert.Null(NodeAppUpdateFeed.Parse("not json", NodeAppPlatform.Windows));
    }

    [Fact]
    public void Update_feed_and_guide_are_the_published_locations()
    {
        // The channel deployment writes this manifest (scripts/release/node-app/channel-manifest.mjs).
        Assert.Equal("https://foxwarm.net/downloads/foxwarm-node-latest-v3.json", NodeAppDownloads.ManifestUrl(3));
        Assert.Equal(
            NodeAppDownloads.ManifestUrl(NodeClient.ProtocolMax),
            new NodeAppUpdateFeed(NodeAppPlatform.Windows, new NodeAppVersion("0.9.8", 1)).Url
        );
        // The install guide's sections; both languages keep the same anchors.
        Assert.Equal(
            "https://foxwarm.net/docs/installing/#node-app-windows",
            NodeAppLinks.Guide(NodeAppPlatform.Windows, NodeAppLanguage.English)
        );
        Assert.Equal(
            "https://foxwarm.net/zh/docs/installing/#node-app-macos",
            NodeAppLinks.Guide(NodeAppPlatform.MacOS, NodeAppLanguage.SimplifiedChinese)
        );
    }

    [Fact]
    public void Settings_round_trip_and_unreadable_settings_read_as_defaults()
    {
        using var root = new TempDirectory();
        var path = Path.Combine(root.Path, "settings.json");
        Assert.Equal(new NodeAppSettings(), NodeAppSettings.Load(path));
        var settings = new NodeAppSettings
        {
            Connection = new("https://tenant.example.net", "one") { Paused = true },
            LoginStartDefaulted = true,
            UpdateCheckedAt = 42,
        };
        settings.Save(path);
        Assert.Equal(settings, NodeAppSettings.Load(path));
        Assert.True(settings.Matches("https://TENANT.example.net/", "one"));
        Assert.False(settings.Matches("https://tenant.example.net", "two"));
        File.WriteAllText(path, "{not json");
        Assert.Equal(new NodeAppSettings(), NodeAppSettings.Load(path));
        Assert.Single(Directory.GetFiles(root.Path));
    }

    [Fact]
    public void Log_keeps_seven_days_and_caps_each_file()
    {
        using var root = new TempDirectory();
        var now = new DateTimeOffset(2026, 12, 3, 8, 0, 0, TimeSpan.Zero);
        Directory.CreateDirectory(root.Path);
        foreach (var day in new[] { "2026-11-26", "2026-11-27", "2026-12-02" })
            File.WriteAllText(Path.Combine(root.Path, day + ".log"), "old\n");
        File.WriteAllText(Path.Combine(root.Path, "other.txt"), "kept");
        using (var log = new NodeAppLog(root.Path, () => now))
        {
            log.Write("state", "Connected");
            var line = new string('x', 1024);
            for (var index = 0; index < 5200; index++)
                log.Write("filler", line);
        }
        Assert.Equal(
            ["2026-11-27.log", "2026-12-02.log", "2026-12-03.log", "other.txt"],
            Directory.GetFiles(root.Path).Select(Path.GetFileName).Order(StringComparer.Ordinal)
        );
        var today = Path.Combine(root.Path, "2026-12-03.log");
        Assert.InRange(new FileInfo(today).Length, 1, NodeAppLog.FileLimit + 64);
        Assert.Contains("log_limit_reached", File.ReadLines(today).Last());
        Assert.StartsWith("2026-12-03T08:00:00.000Z state Connected", File.ReadLines(today).First());
    }
}
