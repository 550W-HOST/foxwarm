using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.CliNode;

namespace Foxwarm.Tests;

// Host options of the Node core library: credential store, explicit roots, launch facts,
// typed connection states and the reconnect policy. Default CLI behavior is covered by the
// CLI Node tests; these check that each option is honored and the defaults stay.
public sealed class NodeCoreOptionsTests
{
    private sealed class MemoryStore(NodeCredential? initial) : INodeCredentialStore
    {
        internal NodeCredential? Value = initial;
        internal readonly List<NodeCredential> Saved = [];
        internal int Deleted;

        public Task<NodeCredential?> Load() => Task.FromResult(Value);

        public Task Save(NodeCredential credential)
        {
            Saved.Add(credential);
            Value = credential;
            return Task.CompletedTask;
        }

        public Task Delete()
        {
            Deleted++;
            Value = null;
            return Task.CompletedTask;
        }
    }

    [Fact]
    public async Task Credential_file_reads_existing_cli_files_and_writes_the_same_format()
    {
        using var temp = new TempDirectory();
        var path = Path.Combine(temp.Path, "nested", "credentials.json");
        var store = new NodeCredentialFile(path);
        Assert.Null(await store.Load());

        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        await File.WriteAllTextAsync(
            path,
            "{\"nodeId\":\"old-node\",\"authToken\":\"old-token\",\"pairedAt\":1700000000000,\"extra\":true}"
        );
        var existing = await store.Load();
        Assert.Equal(("old-node", "old-token"), (existing!.NodeId, existing.AuthToken));
        Assert.Equal(1700000000000, existing!.PairedAt);
        Assert.Null(existing.BaseUrl);

        await File.WriteAllTextAsync(path, "{\"nodeId\":\"\",\"authToken\":\"token\"}");
        Assert.Null(await store.Load());

        await store.Save(new NodeCredential("new-node", "new-token"));
        var written = JsonNode.Parse(await File.ReadAllTextAsync(path))!.AsObject();
        Assert.Equal(["nodeId", "authToken", "pairedAt"], written.Select(pair => pair.Key));
        Assert.Equal("new-node", written["nodeId"]!.ToString());
        Assert.True(written["pairedAt"]!.GetValue<long>() > 1700000000000);
        if (!OperatingSystem.IsWindows())
            Assert.Equal(
                UnixFileMode.UserRead | UnixFileMode.UserWrite,
                File.GetUnixFileMode(path)
            );

        await store.Save(
            new NodeCredential("app-node", "app-token") { BaseUrl = "https://example.test", PairedAt = 5 }
        );
        var app = await store.Load();
        Assert.Equal("https://example.test", app!.BaseUrl);
        Assert.Equal(5, app.PairedAt);

        await store.Delete();
        Assert.False(File.Exists(path));
    }

    [Fact]
    public async Task Credential_store_supplies_the_connection_and_receives_pairing_approval()
    {
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        var stored = new MemoryStore(new NodeCredential("stored-node", "stored-token"));
        await using (
            var host = new NodeCoreClient(
                peer.Url,
                temp.Path,
                options => options with { CredentialStore = stored },
                authenticated: false
            ).Start()
        )
        {
            var socket = await peer.Accept();
            Assert.Contains("id=stored-node", socket.Query);
            Assert.Contains("auth=stored-token", socket.Query);
            await socket.Register("stored-node");
            await host.State(NodeConnectionState.Registered);
            Assert.Empty(stored.Saved);
        }

        var pairing = new MemoryStore(null);
        await using (
            var host = new NodeCoreClient(
                peer.Url,
                temp.Path,
                options => options with { PairingToken = "synthetic-pairing", CredentialStore = pairing },
                authenticated: false
            ).Start()
        )
        {
            var socket = await peer.Accept();
            Assert.Contains("token=synthetic-pairing", socket.Query);
            Assert.Equal("pair_request", (await socket.Next())["type"]!.ToString());
            await socket.Send(
                new JsonObject
                {
                    ["type"] = "pair_approved",
                    ["nodeId"] = "paired-node",
                    ["authToken"] = "paired-token",
                }
            );
            // The approval is saved before the client reconnects with it.
            var next = await peer.Accept();
            var saved = Assert.Single(pairing.Saved);
            Assert.Equal(("paired-node", "paired-token"), (saved.NodeId, saved.AuthToken));
            Assert.Contains("id=paired-node", next.Query);
            await next.Register("paired-node");
            await host.State(NodeConnectionState.Registered);
        }
    }

    [Fact]
    public void Explicit_roots_replace_startup_and_environment_derivation()
    {
        using var temp = new TempDirectory();
        var startup = Path.Combine(temp.Path, "startup");
        var agents = Path.Combine(temp.Path, "files", "agents");
        var state = Path.Combine(temp.Path, "app-state");
        Directory.CreateDirectory(Path.Combine(agents, "main"));
        Directory.CreateDirectory(Path.Combine(agents, "research"));

        var explicitPaths = new NodePaths(startup, agents, state);
        Assert.Equal(Path.Combine(agents, "main"), explicitPaths.AgentDirectory("main"));
        Assert.Equal(state, explicitPaths.State(Path.Combine(temp.Path, "credential.json")));
        Assert.Equal(
            [Path.Combine(agents, "main"), Path.Combine(agents, "research")],
            explicitPaths.RecoveryDirectories().Order(StringComparer.Ordinal)
        );
        Assert.Equal(
            Path.Combine(agents, "main", "notes.txt"),
            explicitPaths.Resolve("$fw_agentdir/notes.txt", "main")
        );
        Assert.Equal(
            Path.Combine(startup, "x.txt"),
            explicitPaths.Resolve("x.txt", null)
        );

        // The CLI derivation is unchanged: startup `state`, or beside the credential file.
        var derived = new NodePaths(startup);
        Assert.Null(derived.AgentsRoot);
        Assert.Equal(Path.Combine(startup, "state"), derived.State(null));
        var credential = Path.Combine(temp.Path, "creds", "node.json");
        Assert.Equal(Path.Combine(temp.Path, "creds"), derived.State(credential));
    }

    [Fact]
    public async Task Explicit_state_directory_holds_the_trigger_artifacts()
    {
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        var state = Path.Combine(temp.Path, "state-root");
        await using var host = new NodeCoreClient(
            peer.Url,
            temp.Path,
            options => options with { LocalTrigger = true },
            new NodePaths(temp.Path, Path.Combine(temp.Path, "agents"), state)
        ).Start();
        var socket = await peer.Accept();
        await socket.Register();
        await host.State(NodeConnectionState.Registered);
        var meta = JsonNode.Parse(
            await File.ReadAllTextAsync(Path.Combine(state, "node_local_trigger.json"))
        )!;
        Assert.Equal("one", meta["nodeId"]!.ToString());
        Assert.Equal(Path.Combine(state, "node_local_trigger_token"), meta["tokenFile"]!.ToString());
        Assert.False(Directory.Exists(Path.Combine(temp.Path, "state")));
    }

    [Fact]
    public async Task Launch_facts_option_is_sent_as_launch_info()
    {
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using var host = new NodeCoreClient(
            peer.Url,
            temp.Path,
            options =>
                options with
                {
                    LaunchFacts = new NodeLaunchFacts("app")
                    {
                        StateDir = "/state/Foxwarm Node",
                        Version = "9.8.7",
                    },
                }
        ).Start();
        var registration = await (await peer.Accept()).Next();
        Assert.True(
            JsonNode.DeepEquals(
                new JsonObject
                {
                    ["method"] = "app",
                    ["platform"] = NodeLaunchFacts.CurrentPlatform,
                    ["stateDir"] = "/state/Foxwarm Node",
                    ["version"] = "9.8.7",
                },
                registration["launchInfo"]
            )
        );
    }

    [Theory]
    [InlineData(1008, "Invalid node credentials or pairing token", "CredentialsRejected", "credentials_rejected")]
    [InlineData(1000, "Node connection replaced", "ConnectionReplaced", "connection_replaced")]
    [InlineData(1000, "Node credentials removed", "CredentialsRemoved", "credentials_removed")]
    [InlineData(1000, "Node credentials replaced", "CredentialsReplaced", "credentials_replaced")]
    [InlineData(1000, "Node renamed; update client credentials", "Renamed", "renamed")]
    [InlineData(1000, "", "Disconnected", null)]
    public async Task Main_close_reasons_become_typed_states_and_reach_the_reconnect_policy(
        int code,
        string reason,
        string expectedName,
        string? line
    )
    {
        var expected = Enum.Parse<NodeConnectionState>(expectedName);
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        var contexts = new List<NodeReconnectContext>();
        await using var host = new NodeCoreClient(
            peer.Url,
            temp.Path,
            options =>
                options with
                {
                    ReconnectDelay = context =>
                    {
                        lock (contexts)
                            contexts.Add(context);
                        return Timeout.InfiniteTimeSpan;
                    },
                }
        ).Start();
        var socket = await peer.Accept();
        if (code == 1000)
        {
            await socket.Register();
            await host.State(NodeConnectionState.Registered);
        }
        await socket.Close((WebSocketCloseStatus)code, reason);
        await host.Line("reconnecting");
        var disconnected = await host.State(NodeConnectionState.Disconnected);
        Assert.Equal(code, disconnected.CloseCode);
        Assert.Equal(reason, disconnected.CloseReason);
        var context = Assert.Single(contexts);
        Assert.Equal(expected, context.Reason);
        Assert.Equal(code == 1000, context.Connected > TimeSpan.Zero);
        if (expected != NodeConnectionState.Disconnected)
            Assert.Equal(code, (await host.State(expected)).CloseCode);
        // The console keeps the disconnected line and adds the reason as its own line.
        var states = host.Lines.Select(entry => entry.State).ToArray();
        var at = Array.IndexOf(states, "disconnected");
        Assert.Equal("code=" + code, host.Lines[at].Detail);
        Assert.Equal(
            line is null ? ["disconnected", "reconnecting"] : ["disconnected", line, "reconnecting"],
            states[at..]
        );
        Assert.Equal("delay=none", host.Lines[^1].Detail);
    }

    [Fact]
    public async Task Cli_default_keeps_the_fixed_reconnect_delay_after_a_rejection()
    {
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using var host = new NodeCoreClient(peer.Url, temp.Path).Start();
        await (await peer.Accept()).Close(
            WebSocketCloseStatus.PolicyViolation,
            "Invalid node credentials or pairing token"
        );
        Assert.Equal("delay=5000", await host.Line("reconnecting"));
        Assert.Equal(
            TimeSpan.FromSeconds(5),
            (await host.State(NodeConnectionState.Reconnecting)).Delay
        );
        Assert.Contains(host.Lines, entry => entry.State == "credentials_rejected");
    }

    [Fact]
    public async Task Incompatible_results_carry_mains_range_and_stop_reconnecting()
    {
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using (var host = new NodeCoreClient(peer.Url, temp.Path).Start())
        {
            var socket = await peer.Accept();
            await socket.Next();
            await socket.Send(
                new JsonObject
                {
                    ["type"] = "node_incompatible",
                    ["masterProtocol"] = new JsonObject { ["min"] = 4, ["max"] = 6 },
                    ["message"] = "Node protocol incompatible; update and restart the Node client.",
                }
            );
            var incompatible = await host.State(NodeConnectionState.Incompatible);
            Assert.Equal(new NodeProtocolRange(4, 6), incompatible.MasterProtocol);
            await socket.Close(WebSocketCloseStatus.NormalClosure, "");
            await host.Running.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(300)));
        }
        await using (var host = new NodeCoreClient(peer.Url, temp.Path).Start())
        {
            var socket = await peer.Accept();
            await socket.Next();
            await socket.Send(
                new JsonObject
                {
                    ["type"] = "registered",
                    ["nodeId"] = "one",
                    ["nodeProtocol"] = new JsonObject
                    {
                        ["negotiated"] = 4,
                        ["master"] = new JsonObject { ["min"] = 4, ["max"] = 5 },
                    },
                }
            );
            var incompatible = await host.State(NodeConnectionState.Incompatible);
            Assert.Equal(new NodeProtocolRange(4, 5), incompatible.MasterProtocol);
            Assert.Equal(WebSocketCloseStatus.PolicyViolation, (await socket.Closed).Status);
            await host.Running.WaitAsync(TimeSpan.FromSeconds(10));
        }
    }

    [Fact]
    public void Backoff_doubles_with_full_jitter_to_its_cap_and_resets_after_a_stable_connection()
    {
        var unit = NodeReconnect.Backoff(random: () => 1);
        NodeReconnectContext Failed() => new(TimeSpan.Zero, NodeConnectionState.ConnectionError);
        var delays = Enumerable.Range(0, 9).Select(_ => unit(Failed()).TotalSeconds).ToArray();
        Assert.Equal([1, 2, 4, 8, 16, 32, 60, 60, 60], delays);
        // A connection that stayed under 60 s does not reset the sequence.
        Assert.Equal(60, unit(new(TimeSpan.FromSeconds(59), NodeConnectionState.Disconnected)).TotalSeconds);
        Assert.Equal(1, unit(new(TimeSpan.FromSeconds(60), NodeConnectionState.Disconnected)).TotalSeconds);
        Assert.Equal(2, unit(Failed()).TotalSeconds);

        var jittered = NodeReconnect.Backoff(random: () => 0.25);
        Assert.Equal(250, jittered(Failed()).TotalMilliseconds);
        Assert.Equal(500, jittered(Failed()).TotalMilliseconds);
        Assert.Equal(TimeSpan.Zero, NodeReconnect.Backoff(random: () => 0)(Failed()));
    }

    [Fact]
    public async Task Kick_ends_an_indefinite_reconnect_wait()
    {
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using var host = new NodeCoreClient(
            peer.Url,
            temp.Path,
            options => options with { ReconnectDelay = _ => Timeout.InfiniteTimeSpan }
        ).Start();
        var socket = await peer.Accept();
        await socket.Register();
        await host.State(NodeConnectionState.Registered);
        // No effect while connected.
        host.Client.Kick();
        await socket.Close(WebSocketCloseStatus.NormalClosure, "Node connection replaced");
        await host.State(NodeConnectionState.Reconnecting);
        Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
        host.Client.Kick();
        var next = await peer.Accept(5);
        await next.Register();
    }

    [Fact]
    public void Generated_windows_trigger_script_waits_for_a_gui_host_through_out_host()
    {
        var windows = NodeClient.TriggerScript(true, "C:\\state\\meta.json", "C:\\state\\o'k");
        Assert.Contains(
            " --local-trigger-helper 'C:\\state\\meta.json' 'C:\\state\\o''k' $SessionId $Message $EventType | Out-Host\r\nexit $LASTEXITCODE\r\n",
            windows
        );
        var unix = NodeClient.TriggerScript(false, "/state/meta.json", "/state/token");
        Assert.EndsWith(
            " --local-trigger-helper '/state/meta.json' '/state/token' \"$1\" \"$2\" \"${3:-trigger}\"\n",
            unix
        );
        Assert.DoesNotContain("Out-Host", unix);
    }

    [Fact]
    public async Task Connection_errors_carry_their_failure_class()
    {
        static Exception Wrapped(Exception inner) =>
            new WebSocketException("Unable to connect", new HttpRequestException("request", inner));

        Assert.Equal(
            NodeConnectionFailure.Refused,
            NodeConnectionFailures.Classify(Wrapped(new System.Net.Sockets.SocketException((int)System.Net.Sockets.SocketError.ConnectionRefused)))
        );
        Assert.Equal(
            NodeConnectionFailure.AddressNotFound,
            NodeConnectionFailures.Classify(Wrapped(new System.Net.Sockets.SocketException((int)System.Net.Sockets.SocketError.HostNotFound)))
        );
        Assert.Equal(
            NodeConnectionFailure.AddressNotFound,
            NodeConnectionFailures.Classify(new WebSocketException("x", new HttpRequestException(HttpRequestError.NameResolutionError)))
        );
        Assert.Equal(
            NodeConnectionFailure.TimedOut,
            NodeConnectionFailures.Classify(Wrapped(new System.Net.Sockets.SocketException((int)System.Net.Sockets.SocketError.TimedOut)))
        );
        Assert.Equal(
            NodeConnectionFailure.SecureConnectionFailed,
            NodeConnectionFailures.Classify(Wrapped(new System.Security.Authentication.AuthenticationException("handshake failed")))
        );
        Assert.Equal(
            NodeConnectionFailure.HandshakeRejected,
            NodeConnectionFailures.Classify(new WebSocketException(WebSocketError.NotAWebSocket))
        );
        Assert.Equal(NodeConnectionFailure.Other, NodeConnectionFailures.Classify(new IOException("reset")));

        // A real refused connection reports its class with the typed event.
        var listener = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0);
        listener.Start();
        var port = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        using var temp = new TempDirectory();
        await using var host = new NodeCoreClient("http://127.0.0.1:" + port, temp.Path).Start();
        var failed = await host.State(NodeConnectionState.ConnectionError);
        Assert.Equal(NodeConnectionFailure.Refused, failed.Failure);
    }

    [Fact]
    public async Task An_untrusted_certificate_is_reported_from_validation_not_the_message()
    {
        using var key = System.Security.Cryptography.RSA.Create(2048);
        var request = new System.Security.Cryptography.X509Certificates.CertificateRequest(
            "CN=127.0.0.1",
            key,
            System.Security.Cryptography.HashAlgorithmName.SHA256,
            System.Security.Cryptography.RSASignaturePadding.Pkcs1
        );
        using var generated = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1));
        // SslStream on Windows needs a persisted private key.
        using var certificate = System.Security.Cryptography.X509Certificates.X509CertificateLoader.LoadPkcs12(
            generated.Export(System.Security.Cryptography.X509Certificates.X509ContentType.Pfx),
            null
        );
        var listener = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0);
        listener.Start();
        var port = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
        using var stop = new CancellationTokenSource();
        var server = Task.Run(async () =>
        {
            while (!stop.IsCancellationRequested)
            {
                using var client = await listener.AcceptTcpClientAsync(stop.Token);
                await using var tls = new System.Net.Security.SslStream(client.GetStream());
                try
                {
                    await tls.AuthenticateAsServerAsync(certificate);
                }
                catch (Exception error) when (error is IOException or System.Security.Authentication.AuthenticationException) { }
            }
        });
        try
        {
            using var temp = new TempDirectory();
            await using var host = new NodeCoreClient("https://127.0.0.1:" + port, temp.Path).Start();
            var failed = await host.State(NodeConnectionState.ConnectionError);
            Assert.Equal(NodeConnectionFailure.CertificateNotTrusted, failed.Failure);
        }
        finally
        {
            stop.Cancel();
            listener.Stop();
            await server.ContinueWith(_ => { }, TaskScheduler.Default);
        }
    }
}
