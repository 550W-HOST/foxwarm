using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Sessions;
using ModelContextProtocol.Client;
using SdkClient = ModelContextProtocol.Client.McpClient;

namespace Foxwarm.Tests;

// A Main server with one configured ACP runtime whose launcher relays its stdio to this process.
// Tests play the agent through AcpPeerConnection: every run is one accepted connection. With
// `claude`, the launcher is the built-in Claude Code runtime's adapter instead, and the process
// environment points Claude Code's configuration directory into the fixture; tests that use it
// belong to one test class so they never run concurrently.
internal sealed class AcpRuntimeFixture : IAsyncDisposable
{
    internal const string RuntimeName = "peer";
    internal readonly TempDirectory Temp = new();
    internal InboundMcpFixture Main = null!;
    internal SessionOwner Owner = null!;
    private readonly Socket listener = new(
        AddressFamily.Unix,
        SocketType.Stream,
        ProtocolType.Unspecified
    );
    private readonly Channel<AcpPeerConnection> connections =
        Channel.CreateUnbounded<AcpPeerConnection>();
    private readonly CancellationTokenSource stop = new();
    private readonly List<AcpPeerConnection> accepted = [];
    private string socketPath = "";
    private Task? accepting;
    private bool claude;
    private string? previousConfig;
    private string? previousExecutable;

    internal string ClaudeConfig => Path.Combine(Temp.Path, "claude-config");

    internal string Launcher => Path.Combine(Temp.Path, "acp-peer");

    internal static async Task<AcpRuntimeFixture> CreateAsync(
        bool configure = true,
        bool startHttpServer = true,
        bool claude = false,
        JsonObject? claudeCode = null,
        bool secondRuntime = false
    )
    {
        var f = new AcpRuntimeFixture { claude = claude };
        try
        {
            if (claude)
            {
                f.previousConfig = Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR");
                f.previousExecutable = Environment.GetEnvironmentVariable("CLAUDE_CODE_EXECUTABLE");
                Environment.SetEnvironmentVariable("CLAUDE_CONFIG_DIR", f.ClaudeConfig);
                // The runtime must not pass a replacement CLI to the adapter.
                Environment.SetEnvironmentVariable("CLAUDE_CODE_EXECUTABLE", "/nonexistent/claude");
            }
            var root =
                Environment.GetEnvironmentVariable("FOXWARM_REPO_ROOT")
                ?? throw new InvalidOperationException(
                    "FOXWARM_REPO_ROOT is required for the controlled ACP relay."
                );
            if (!OperatingSystem.IsLinux())
                throw new PlatformNotSupportedException();
            f.socketPath = Path.Combine(
                Path.GetTempPath(),
                "acp-" + Guid.NewGuid().ToString("N")[..12] + ".sock"
            );
            f.listener.Bind(new UnixDomainSocketEndPoint(f.socketPath));
            f.listener.Listen();
            f.accepting = f.AcceptAsync();
            await File.WriteAllTextAsync(
                f.Launcher,
                "#!/bin/sh\nexport FOXWARM_ACP_PEER_SOCKET='"
                    + f.socketPath.Replace("'", "'\\''")
                    + "'\nexec node '"
                    + root.Replace("'", "'\\''")
                    + "/dotnet/Foxwarm.Tests/Mcp/Fixtures/acp-peer-relay.mjs' \"$@\"\n"
            );
            File.SetUnixFileMode(
                f.Launcher,
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
            );
            var app = InboundMcpFixture.App();
            if (claude)
                app["claudeCode"] =
                    claudeCode
                    ?? new JsonObject
                    {
                        ["adapter"] = f.Launcher,
                        ["credentialLifetimeSeconds"] = 1,
                    };
            if (configure && !claude)
                app["acpRuntimes"] = new JsonObject
                {
                    [RuntimeName] = new JsonObject
                    {
                        ["profile"] = "antigravity",
                        ["label"] = "Peer agent",
                        ["executable"] = f.Launcher,
                        ["credentialLifetimeSeconds"] = 1,
                    },
                };
            if (secondRuntime)
                app["acpRuntimes"]!["alternate"] = app["acpRuntimes"]![RuntimeName]!.DeepClone();
            f.Main = await InboundMcpFixture.CreateAsync(
                appConfiguration: app,
                startHttpServer: startHttpServer
            );
            var agentMemory = Path.Combine(f.Main.Manager.AgentDirectory("main"), "memory");
            Directory.CreateDirectory(agentMemory);
            await File.WriteAllTextAsync(
                Path.Combine(agentMemory, "RULES.md"),
                "Owned runtime instruction.\n<foxwarm-if runtime=\"peer\">\nPeer-only rule.\n</foxwarm-if>\n<foxwarm-if runtime=\"claude-code\">\nClaude-only rule.\n</foxwarm-if>\n"
            );
            if (configure)
            {
                f.Owner = await f.Main.Manager.CreateNamedAsync(
                    "main",
                    "external",
                    null,
                    null,
                    runtime: claude ? ExternalRuntimeState.ClaudeCode : RuntimeName
                );
                f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            }
            return f;
        }
        catch
        {
            await f.DisposeAsync();
            throw;
        }
    }

    private async Task AcceptAsync()
    {
        try
        {
            while (true)
            {
                var socket = await listener.AcceptAsync(stop.Token);
                var connection = await AcpPeerConnection.OpenAsync(socket);
                lock (accepted)
                    accepted.Add(connection);
                await connections.Writer.WriteAsync(connection);
            }
        }
        catch (Exception error) when (error is OperationCanceledException or SocketException) { }
    }

    // The next agent process started by the driver.
    internal async Task<AcpPeerConnection> NextAsync() =>
        await connections.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(20));

    // Runs one queued input while `agents` play the started processes in order: one per turn,
    // when input queued during a turn opens further turns.
    internal async Task RunAsync(string? text, params Func<AcpPeerConnection, Task>[] agents)
    {
        // Without text, this is an explicit Continue.
        if (text is not null)
            await Owner.Registry.Ingress.EnqueueAsync(Owner.Id, QueueItem.UserText(text));
        var played = PlayAsync(agents);
        var running = text is null
            ? Owner.StartProcessing(retry: true)
            : Owner.Registry.Runner.ProcessQueueAsync(Owner.Id);
        try
        {
            await running.WaitAsync(TimeSpan.FromSeconds(30));
        }
        catch (TimeoutException)
        {
            throw new TimeoutException("The run did not settle.");
        }
        try
        {
            await played.WaitAsync(TimeSpan.FromSeconds(10));
        }
        catch (TimeoutException)
        {
            throw new TimeoutException("The agent script did not finish. Run failure: " + Failure);
        }
    }

    // Runs one queued input that fails before starting the agent.
    internal async Task RunUnstartedAsync(string text)
    {
        await Owner.Registry.Ingress.EnqueueAsync(Owner.Id, QueueItem.UserText(text));
        await Owner.Registry.Runner.ProcessQueueAsync(Owner.Id).WaitAsync(TimeSpan.FromSeconds(30));
        Assert.False(connections.Reader.TryRead(out _));
    }

    private async Task PlayAsync(Func<AcpPeerConnection, Task>[] agents)
    {
        foreach (var agent in agents)
        {
            AcpPeerConnection? connection = null;
            try
            {
                connection = await NextAsync();
                await agent(connection);
            }
            catch (Exception error)
                when (error is IOException or ObjectDisposedException or ChannelClosedException)
            {
                // The driver may stop the process as part of the scenario.
            }
            finally
            {
                if (connection is not null)
                    await connection.DisposeAsync();
            }
        }
    }

    internal string? Failure => Owner.Entry.LastBackgroundProcessorFailure?.Message;

    internal JsonObject Checkpoint =>
        Owner.Entry.Snapshot().AuthorityEnvelope["externalRuntime"]!.AsObject();

    public async ValueTask DisposeAsync()
    {
        stop.Cancel();
        listener.Dispose();
        if (accepting is not null)
            await accepting;
        AcpPeerConnection[] open;
        lock (accepted)
            open = [.. accepted];
        foreach (var connection in open)
            await connection.DisposeAsync();
        if (Main is not null)
            await Main.DisposeAsync();
        if (File.Exists(socketPath))
            File.Delete(socketPath);
        if (claude)
        {
            Environment.SetEnvironmentVariable("CLAUDE_CONFIG_DIR", previousConfig);
            Environment.SetEnvironmentVariable("CLAUDE_CODE_EXECUTABLE", previousExecutable);
        }
        Temp.Dispose();
    }
}

// The agent side of one ACP process, scripted by a test.
internal sealed class AcpPeerConnection : IAsyncDisposable
{
    private readonly Socket socket;
    private readonly StreamReader reader;
    private readonly StreamWriter writer;
    private readonly SemaphoreSlim writing = new(1, 1);
    private readonly Channel<JsonObject> inbox = Channel.CreateUnbounded<JsonObject>();
    private readonly Dictionary<string, TaskCompletionSource<JsonObject>> replies = [];
    private readonly List<SdkClient> clients = [];
    private Task? reading;
    private long nextId;
    private bool disposed;

    private AcpPeerConnection(Socket socket)
    {
        this.socket = socket;
        var stream = new NetworkStream(socket, ownsSocket: false);
        reader = new StreamReader(stream, new UTF8Encoding(false));
        writer = new StreamWriter(stream, new UTF8Encoding(false)) { AutoFlush = true };
    }

    internal JsonObject Header { get; private set; } = new();

    // Every client message, including replies to agent requests, in arrival order.
    internal List<JsonObject> Received { get; } = [];

    internal string[] Arguments =>
        Header["args"]!.AsArray().Select(a => a!.GetValue<string>()).ToArray();

    internal static async Task<AcpPeerConnection> OpenAsync(Socket socket)
    {
        var connection = new AcpPeerConnection(socket);
        var header = await connection.reader.ReadLineAsync();
        connection.Header = JsonNode.Parse(header!)!.AsObject();
        connection.reading = connection.ReadAsync();
        return connection;
    }

    private async Task ReadAsync()
    {
        try
        {
            while (await reader.ReadLineAsync() is { } line)
            {
                if (line.Length == 0)
                    continue;
                var message = JsonNode.Parse(line)!.AsObject();
                lock (Received)
                    Received.Add(message);
                if (message["method"] is null && message["id"] is { } id)
                {
                    TaskCompletionSource<JsonObject>? waiter;
                    lock (replies)
                        replies.Remove(id.ToJsonString(), out waiter);
                    waiter?.TrySetResult(message);
                    continue;
                }
                await inbox.Writer.WriteAsync(message);
            }
        }
        catch (Exception error) when (error is IOException or ObjectDisposedException) { }
        finally
        {
            inbox.Writer.TryComplete();
        }
    }

    // The next client request or notification.
    internal async Task<JsonObject> NextAsync(string method)
    {
        var message = await inbox.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(20));
        Assert.Equal(method, message["method"]!.GetValue<string>());
        return message;
    }

    // Whether the client closed its input (the relay ends the socket's write side).
    internal async Task<bool> ClosedAsync() =>
        !await inbox.Reader.WaitToReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(20));

    internal Task SendAsync(JsonObject message) => WriteAsync(message.ToJsonString());

    internal async Task WriteAsync(string line)
    {
        await writing.WaitAsync();
        try
        {
            await writer.WriteLineAsync(line);
        }
        finally
        {
            writing.Release();
        }
    }

    internal Task RespondAsync(JsonObject request, JsonNode result) =>
        SendAsync(
            new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = request["id"]!.DeepClone(),
                ["result"] = result,
            }
        );

    internal Task ErrorAsync(JsonObject request, long code, string message) =>
        SendAsync(
            new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = request["id"]!.DeepClone(),
                ["error"] = new JsonObject { ["code"] = code, ["message"] = message },
            }
        );

    internal Task UpdateAsync(string sessionId, JsonObject update) =>
        SendAsync(
            new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["method"] = "session/update",
                ["params"] = new JsonObject { ["sessionId"] = sessionId, ["update"] = update },
            }
        );

    internal Task ChunkAsync(string sessionId, string text, bool thought = false) =>
        UpdateAsync(
            sessionId,
            new JsonObject
            {
                ["sessionUpdate"] = thought ? "agent_thought_chunk" : "agent_message_chunk",
                ["content"] = new JsonObject { ["type"] = "text", ["text"] = text },
            }
        );

    internal Task ToolCallAsync(
        string sessionId,
        string id,
        string name,
        string status,
        bool update = false,
        JsonObject? args = null
    ) =>
        UpdateAsync(
            sessionId,
            new JsonObject
            {
                ["sessionUpdate"] = update ? "tool_call_update" : "tool_call",
                ["toolCallId"] = id,
                ["name"] = name,
                ["args"] = args?.DeepClone(),
                ["title"] = "Run " + name,
                ["kind"] = "other",
                ["status"] = status,
            }
        );

    // An agent-to-client request; returns the client's reply.
    internal async Task<JsonObject> RequestAsync(string method, JsonObject parameters)
    {
        var id = "peer-" + Interlocked.Increment(ref nextId);
        var waiter = new TaskCompletionSource<JsonObject>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        lock (replies)
            replies[JsonValue.Create(id).ToJsonString()] = waiter;
        await SendAsync(
            new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = id,
                ["method"] = method,
                ["params"] = parameters,
            }
        );
        return await waiter.Task.WaitAsync(TimeSpan.FromSeconds(20));
    }

    internal async Task<string?> PermissionAsync(
        string sessionId,
        string id,
        string name,
        JsonObject? args = null
    )
    {
        var reply = await RequestAsync(
            "session/request_permission",
            new JsonObject
            {
                ["sessionId"] = sessionId,
                ["toolCall"] = new JsonObject
                {
                    ["toolCallId"] = id,
                    ["name"] = name,
                    ["args"] = args?.DeepClone(),
                    ["title"] = "Run " + name,
                    ["status"] = "pending",
                },
                ["options"] = new JsonArray(
                    new JsonObject { ["optionId"] = "allow", ["kind"] = "allow_once" },
                    new JsonObject { ["optionId"] = "deny", ["kind"] = "reject_once" }
                ),
            }
        );
        return reply["result"]?["outcome"]?["optionId"]?.GetValue<string>();
    }

    // Connects to the Foxwarm MCP server named in a session/new or session/resume request.
    internal async Task<SdkClient> ConnectAsync(JsonObject session)
    {
        var server = session["params"]!["mcpServers"]![0]!.AsObject();
        var headers = server["headers"]!
            .AsArray()
            .ToDictionary(
                h => h!["name"]!.GetValue<string>(),
                h => h!["value"]!.GetValue<string>()
            );
        var transport = new HttpClientTransport(
            new HttpClientTransportOptions
            {
                Endpoint = new Uri(server["url"]!.GetValue<string>()),
                TransportMode = HttpTransportMode.StreamableHttp,
                AdditionalHeaders = headers,
                EnableStandaloneGetStream = false,
            }
        );
        var client = await SdkClient.CreateAsync(transport);
        clients.Add(client);
        return client;
    }

    internal static JsonObject Initialized(string version = "9.9.9") =>
        new()
        {
            ["protocolVersion"] = 1,
            ["agentCapabilities"] = new JsonObject
            {
                ["loadSession"] = true,
                ["sessionCapabilities"] = new JsonObject { ["resume"] = new JsonObject() },
                ["mcpCapabilities"] = new JsonObject { ["http"] = true },
            },
            ["agentInfo"] = new JsonObject { ["name"] = "Peer", ["version"] = version },
        };

    internal static JsonObject Opened(string sessionId) =>
        new()
        {
            ["sessionId"] = sessionId,
            ["models"] = new JsonObject
            {
                ["availableModels"] = new JsonArray(),
                ["currentModelId"] = "peer-model",
            },
            ["configOptions"] = new JsonArray(
                new JsonObject
                {
                    ["id"] = "thought_level",
                    ["category"] = "thought_level",
                    ["type"] = "select",
                    ["currentValue"] = "high",
                }
            ),
        };

    // Plays initialize and session/new or session/resume and loads the tools. Returns the
    // context request and the connected MCP client.
    internal async Task<(JsonObject Session, SdkClient Mcp)> OpenAsync(
        string sessionId = "peer-session-1",
        string version = "9.9.9"
    )
    {
        await RespondAsync(await NextAsync("initialize"), Initialized(version));
        var session = await inbox.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(20));
        Assert.Contains(
            session["method"]!.GetValue<string>(),
            new[] { "session/new", "session/resume" }
        );
        var mcp = await ConnectAsync(session);
        await mcp.ListToolsAsync();
        await RespondAsync(
            session,
            Opened(session["params"]?["sessionId"]?.GetValue<string>() ?? sessionId)
        );
        return (session, mcp);
    }

    // Claude Code's init report, forwarded by the adapter as an extension notification.
    internal Task ClaudeInitAsync(string sessionId, JsonObject? init = null) =>
        SendAsync(
            new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["method"] = "_claude/sdkMessage",
                ["params"] = new JsonObject
                {
                    ["sessionId"] = sessionId,
                    ["message"] = init ?? ClaudeInit(),
                },
            }
        );

    internal static JsonObject ClaudeInit() =>
        new()
        {
            ["type"] = "system",
            ["subtype"] = "init",
            ["tools"] = new JsonArray("mcp__foxwarm__ctl", "mcp__foxwarm__read"),
            ["mcp_servers"] = new JsonArray(
                new JsonObject
                {
                    ["name"] = "foxwarm",
                    ["status"] = "connected",
                    ["source"] = "dynamic",
                }
            ),
            ["model"] = "claude-account-model",
            ["permissionMode"] = "default",
            ["apiKeySource"] = "none",
            ["claude_code_version"] = "2.1.337",
            ["plugins"] = new JsonArray(),
        };

    // A model text chunk as the Claude adapter streams it, keyed by the API message ID.
    internal Task MessageAsync(string sessionId, string text, string messageId) =>
        UpdateAsync(
            sessionId,
            new JsonObject
            {
                ["sessionUpdate"] = "agent_message_chunk",
                ["content"] = new JsonObject { ["type"] = "text", ["text"] = text },
                ["messageId"] = messageId,
            }
        );

    internal static JsonObject EndTurn(bool usage = true)
    {
        var result = new JsonObject { ["stopReason"] = "end_turn" };
        if (usage)
            result["usage"] = new JsonObject
            {
                ["inputTokens"] = 11,
                ["outputTokens"] = 7,
                ["totalTokens"] = 18,
            };
        return result;
    }

    public async ValueTask DisposeAsync()
    {
        if (disposed)
            return;
        disposed = true;
        foreach (var client in clients)
            try
            {
                await client.DisposeAsync();
            }
            catch (Exception) { }
        try
        {
            socket.Shutdown(SocketShutdown.Both);
        }
        catch (SocketException) { }
        socket.Dispose();
        if (reading is not null)
            await reading;
    }
}
