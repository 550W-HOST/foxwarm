using System.Net.WebSockets;
using Foxwarm.CliNode;
using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

public sealed class NodeAppControllerTests
{
    private sealed class LoginStart : INodeAppLoginStart
    {
        public bool IsEnabled { get; private set; }
        public void SetEnabled(bool value) => IsEnabled = value;
        public void ApplyDefault() => SetEnabled(true);
    }

    private static async Task Connected(NodeAppController app)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (app.State.Status != NodeAppStatus.Connected)
            await Task.Delay(20, deadline.Token);
    }

    [Fact]
    public async Task Pair_pause_restart_resume_and_forget_against_a_WebSocket_peer()
    {
        using var root = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        var paths = NodeAppPaths.Under(root.Path);
        var credentials = new NodeCredentialFile(Path.Combine(paths.State, "credential.json"));
        using var log = new NodeAppLog(paths.Logs);
        var options = new NodeAppOptions(
            paths, credentials, new LoginStart(), NodeAppPlatform.Windows, NodeAppStrings.English, log
        );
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
            await Connected(app);
            Assert.Equal(token, (await credentials.Load())!.AuthToken);
            await app.Pause();
            Assert.Equal(NodeAppStatus.Paused, app.State.Status);
            Assert.Equal(WebSocketCloseStatus.NormalClosure, (await socket.Closed.WaitAsync(TimeSpan.FromSeconds(10))).Item1);
        }
        await using (var reopened = new NodeAppController(options))
        {
            await reopened.Start();
            Assert.Equal(NodeAppStatus.Paused, reopened.State.Status);
            Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
            await reopened.Resume();
            var socket = await peer.Accept();
            await socket.Register();
            await Connected(reopened);
            Directory.CreateDirectory(paths.Agents);
            var agentFile = Path.Combine(paths.Agents, "kept.txt");
            await File.WriteAllTextAsync(agentFile, "kept");
            await reopened.Forget();
            Assert.Equal(NodeAppStatus.NotPaired, reopened.State.Status);
            Assert.Null(await credentials.Load());
            Assert.True(File.Exists(agentFile));
        }
        log.Dispose();
        foreach (var path in Directory.GetFiles(paths.Logs))
            Assert.DoesNotContain(token, await File.ReadAllTextAsync(path));
    }
}
