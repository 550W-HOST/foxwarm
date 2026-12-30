using System.Diagnostics;
using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.CliNode;

internal sealed record NodeClientOptions(
    string Host,
    string? NodeId,
    string? PairingToken,
    string? AuthToken,
    string? CredentialsFile,
    bool LocalTrigger = true,
    double LocalTriggerPort = 0,
    Func<NodeToolCall, CancellationToken, Task<ToolApproval>>? ToolCallInterceptor = null,
    Action<string, string>? OnStatus = null
)
{
    // Where the approved credential is loaded and saved. Null uses CredentialsFile, if any,
    // through the CLI's JSON file format.
    internal INodeCredentialStore? CredentialStore { get; init; }

    // Launch facts for registration. Null reads the FOXWARM_NODE_LAUNCH_* variables.
    internal NodeLaunchFacts? LaunchFacts { get; init; }

    // Typed connection-state changes, in addition to the OnStatus/console lines.
    internal Action<NodeConnectionEvent>? OnConnectionState { get; init; }

    // Delay before the next connection attempt. Timeout.InfiniteTimeSpan waits for Kick().
    // Null keeps the CLI's fixed five seconds. Pairing approval always reconnects after 250 ms.
    internal Func<NodeReconnectContext, TimeSpan>? ReconnectDelay { get; init; }

    // The environment exec commands and terminals start from, read at each launch.
    // Null uses this process's environment.
    internal Func<IReadOnlyDictionary<string, string>>? BaseEnvironment { get; init; }

    // Called after the activity snapshot may have changed; read it with NodeClient.Activity().
    internal Action? OnActivityChanged { get; init; }

    // Tools the host adds to this Node (the desktop app's desktop_* tools). Null adds none.
    internal INodeHostTools? HostTools { get; init; }
}

internal sealed partial class NodeClient
{
    // The Node protocol range this client offers in registration.
    internal const int ProtocolMin = 1;
    internal const int ProtocolMax = 3;

    private readonly NodePaths paths;
    private readonly NodeClientOptions options;
    private readonly NodeFileTools tools;
    private readonly NodeBrowserTools browserTools = new();
    private readonly NodeFileTransfer transfers;
    private readonly string requestedName;
    private readonly NodePtyService? pty;
    private readonly string stateDirectory;
    private readonly INodeCredentialStore? credentials;
    private string? nodeId;
    private string? authToken;
    private bool initialCredentialsPending;
    private bool pairingRejected;
    private bool incompatible;
    private bool immediateReconnect;

    internal NodeClient(NodeClientOptions options, NodePaths paths)
    {
        this.options = options;
        this.paths = paths;
        tools = new NodeFileTools(paths);
        transfers = new NodeFileTransfer(paths);
        stateDirectory = paths.State(options.CredentialsFile);
        credentials =
            options.CredentialStore
            ?? (
                options.CredentialsFile is { } file ? new NodeCredentialFile(file) : null
            );
        if (NodePtyService.IsSupported)
            pty = new NodePtyService(stateDirectory, options.BaseEnvironment)
            {
                Changed = ActivityChanged,
            };
        requestedName = string.IsNullOrEmpty(options.NodeId)
            ? "node_" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            : options.NodeId;
        initialCredentialsPending =
            !string.IsNullOrEmpty(options.NodeId) && !string.IsNullOrEmpty(options.AuthToken);
        nodeId = initialCredentialsPending ? options.NodeId : null;
        authToken = options.AuthToken;
    }

    private JsonObject? LaunchInfo()
    {
        if (options.LaunchFacts is { } facts)
            return facts.ToJson();
        var method = Environment.GetEnvironmentVariable("FOXWARM_NODE_LAUNCH_METHOD");
        if (string.IsNullOrEmpty(method))
            return null;
        var result = new JsonObject
        {
            ["method"] = method,
            ["platform"] = NodeLaunchFacts.CurrentPlatform,
        };
        foreach (var (key, name) in new[]
        {
            ("installDir", "DIR"), ("stateDir", "STATE_DIR"), ("sourceDir", "SOURCE_DIR"),
            ("composeFile", "COMPOSE_FILE"), ("envFile", "ENV_FILE"),
            ("mode", "MODE"), ("serviceScope", "SERVICE_SCOPE"),
        })
            if (Environment.GetEnvironmentVariable("FOXWARM_NODE_LAUNCH_" + name) is { Length: > 0 } value)
                result[key] = value;
        return result;
    }

    private bool Authenticated => !string.IsNullOrEmpty(nodeId) && !string.IsNullOrEmpty(authToken);

    internal async Task Run(CancellationToken stop)
    {
        try
        {
            await StartLocalTriggerServer();
            await RunConnections(stop);
        }
        finally
        {
            await StopLocalTriggerServer();
            await DrainExec();
            await browserTools.DisposeAsync();
            if (pty is not null)
                await pty.DisposeAsync();
        }
    }

    private async Task RunConnections(CancellationToken stop)
    {
        await LoadCredentials();
        if (!Authenticated && string.IsNullOrEmpty(options.PairingToken))
            throw new InvalidDataException(
                "Node client needs either stored/auth credentials or a pairing token"
            );
        while (!stop.IsCancellationRequested)
        {
            if (!await WaitWhilePaused(stop))
                break;
            var reason = NodeConnectionState.ConnectionError;
            var connected = TimeSpan.Zero;
            Connection? attempted = null;
            using var attempt = CancellationTokenSource.CreateLinkedTokenSource(stop);
            try
            {
                await LoadCredentials();
                var host = options.Host.TrimEnd('/');
                if (host.StartsWith("http", StringComparison.Ordinal))
                    host = "ws" + host[4..];
                var address = new Uri(
                    host
                        + "/node_ws"
                        + (
                            Authenticated
                                ? "?id="
                                    + Uri.EscapeDataString(nodeId!)
                                    + "&auth="
                                    + Uri.EscapeDataString(authToken!)
                                : "?token=" + Uri.EscapeDataString(options.PairingToken ?? "")
                        )
                );
                using var connection = new Connection();
                attempted = connection;
                if (!BeginAttempt(connection, attempt))
                    continue;
                if (ExecNative.Supported && options.ToolCallInterceptor is null)
                    connection.Tunnels = new NodePortTunnel(value => connection.Send(value));
                using var closeApprovals = stop.Register(connection.CloseApprovals);
                connection.Socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(30);
                connection.Socket.Options.KeepAliveTimeout = TimeSpan.FromSeconds(10);
                connection.Socket.Options.Proxy = MasterProxy.Create(address);
                // The default validation, recording why a certificate was refused so a host can
                // say "certificate not trusted".
                connection.Socket.Options.RemoteCertificateValidationCallback = (_, _, _, errors) =>
                {
                    connection.CertificateErrors = errors;
                    return errors == System.Net.Security.SslPolicyErrors.None;
                };
                var proxy = MasterProxy.Resolve(address);
                Report(
                    new(NodeConnectionState.Connecting),
                    "connecting",
                    "mode="
                        + (Authenticated ? "authenticated" : "pairing")
                        + (proxy is null ? "" : " proxy=" + MasterProxy.Safe(proxy))
                );
                await connection.Socket.ConnectAsync(address, attempt.Token);
                try
                {
                    if (PauseRequested(connection))
                        await connection.CloseNormally(PausedMessage);
                    var registration = connection.Send(
                        new JsonObject
                        {
                            ["type"] = Authenticated ? "node_register" : "pair_request",
                            ["nodeType"] = "cli-node",
                            ["launchInfo"] = LaunchInfo(),
                            ["capabilities"] = Capabilities(
                                options.ToolCallInterceptor is not null,
                                browserTools.Definitions(),
                                options.HostTools?.Definitions(),
                                options.HostTools is Foxwarm.DesktopControl.DesktopTools
                            ),
                            ["nodeProtocol"] = new JsonObject { ["min"] = ProtocolMin, ["max"] = ProtocolMax },
                            ["requestedName"] = Authenticated ? null : requestedName,
                        }
                    );
                    // Session requests share this send queue; Main rejects application frames
                    // that precede registration, so publish only after registration is queued.
                    currentConnection = connection;
                    await registration;
                    await Receive(connection, stop);
                }
                finally
                {
                    connection.CloseApprovals();
                    if (ReferenceEquals(currentConnection, connection))
                        currentConnection = null;
                    if (ReferenceEquals(registeredConnection, connection))
                        registeredConnection = null;
                    pty?.Disconnect(connection);
                    if (connection.Tunnels is not null)
                        await connection.Tunnels.DisposeAsync();
                    connection.RejectPending();
                    if (connection.RegisteredAt is long registeredAt)
                        connected = Stopwatch.GetElapsedTime(registeredAt);
                }
                reason = connection.LocalClose
                    ? NodeConnectionState.Paused
                    : ClassifyClose(connection);
                if (
                    connection.Socket.CloseStatus == WebSocketCloseStatus.PolicyViolation
                    && connection.Socket.CloseStatusDescription?.Contains(
                        "Invalid node credentials",
                        StringComparison.Ordinal
                    ) == true
                    && !string.IsNullOrEmpty(options.PairingToken)
                )
                {
                    nodeId = null;
                    authToken = null;
                    if (credentials is not null)
                        await credentials.Delete();
                    Log("authentication_failed", "Falling back to pairing token");
                }
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested)
            {
                break;
            }
            catch (Exception error)
                when (error
                        is WebSocketException
                            or HttpRequestException
                            or IOException
                            or ArgumentException
                            or OperationCanceledException
                )
            {
                // Transport exception chains can contain a credential-bearing URL.
                if (attempted?.LocalClose != true)
                    Report(
                        new(NodeConnectionState.ConnectionError)
                        {
                            Detail = error.GetType().Name,
                            Failure =
                                attempted?.CertificateErrors is { } certificate
                                && certificate != System.Net.Security.SslPolicyErrors.None
                                    ? NodeConnectionFailure.CertificateNotTrusted
                                    : NodeConnectionFailures.Classify(error),
                        },
                        "connection_error",
                        error.GetType().Name
                    );
            }
            finally
            {
                EndAttempt(attempted);
            }
            if (stop.IsCancellationRequested || pairingRejected || incompatible)
                break;
            if (IsPaused)
                continue;
            var delay = immediateReconnect
                ? TimeSpan.FromMilliseconds(250)
                : options.ReconnectDelay?.Invoke(new(connected, reason)) ?? NodeReconnect.Fixed;
            immediateReconnect = false;
            if (delay < TimeSpan.Zero && delay != Timeout.InfiniteTimeSpan)
                delay = TimeSpan.Zero;
            Report(
                new(NodeConnectionState.Reconnecting) { Delay = delay },
                "reconnecting",
                "delay="
                    + (
                        delay == Timeout.InfiniteTimeSpan
                            ? "none"
                            : ((long)delay.TotalMilliseconds).ToString(
                                System.Globalization.CultureInfo.InvariantCulture
                            )
                    )
            );
            if (!await WaitToReconnect(delay, stop))
                break;
        }
    }

    // Names the server's reason for a close it initiated, for hosts and the console.
    private NodeConnectionState ClassifyClose(Connection connection)
    {
        var status = connection.Socket.CloseStatus;
        var reason = connection.Socket.CloseStatusDescription ?? "";
        if (status is null)
            return NodeConnectionState.ConnectionError;
        var (state, line, detail) = (status, reason) switch
        {
            (WebSocketCloseStatus.PolicyViolation, _)
                when reason.Contains("Invalid node credentials", StringComparison.Ordinal)
                    && string.IsNullOrEmpty(options.PairingToken) => (
                NodeConnectionState.CredentialsRejected,
                "credentials_rejected",
                "The server rejected this Node's credentials: the Node was removed or renamed, or its token was reissued"
            ),
            (WebSocketCloseStatus.NormalClosure, "Node connection replaced") => (
                NodeConnectionState.ConnectionReplaced,
                "connection_replaced",
                "Another client connected with this Node's credentials"
            ),
            (WebSocketCloseStatus.NormalClosure, "Node credentials removed") => (
                NodeConnectionState.CredentialsRemoved,
                "credentials_removed",
                "The server removed this Node"
            ),
            (WebSocketCloseStatus.NormalClosure, "Node credentials replaced") => (
                NodeConnectionState.CredentialsReplaced,
                "credentials_replaced",
                "The server issued new credentials for this Node"
            ),
            (WebSocketCloseStatus.NormalClosure, _)
                when reason.StartsWith("Node renamed", StringComparison.Ordinal) => (
                NodeConnectionState.Renamed,
                "renamed",
                "The server renamed this Node; update its credentials"
            ),
            _ => (NodeConnectionState.Disconnected, null, null),
        };
        if (line is not null)
            Report(
                new(state)
                {
                    Detail = detail,
                    CloseCode = (int)status,
                    CloseReason = reason,
                },
                line,
                detail!
            );
        return state;
    }

    private async Task Receive(Connection connection, CancellationToken stop)
    {
        var buffer = new byte[65536];
        while (!stop.IsCancellationRequested && connection.Socket.State == WebSocketState.Open)
        {
            using var message = new MemoryStream();
            ValueWebSocketReceiveResult received;
            do
            {
                received = await connection.Socket.ReceiveAsync(buffer.AsMemory(), stop);
                if (received.MessageType == WebSocketMessageType.Close)
                {
                    Report(
                        new(NodeConnectionState.Disconnected)
                        {
                            CloseCode = (int?)connection.Socket.CloseStatus,
                            CloseReason = connection.Socket.CloseStatusDescription,
                        },
                        "disconnected",
                        "code=" + (int?)connection.Socket.CloseStatus
                    );
                    // A local close already sent its close frame; answer only the peer's.
                    if (
                        !connection.LocalClose
                        || connection.Socket.State == WebSocketState.CloseReceived
                    )
                        await connection.Socket.CloseOutputAsync(
                            WebSocketCloseStatus.NormalClosure,
                            "",
                            stop
                        );
                    return;
                }
                message.Write(buffer, 0, received.Count);
            } while (!received.EndOfMessage);
            try
            {
                if (
                    JsonNode.Parse(message.GetBuffer().AsSpan(0, (int)message.Length))
                    is not JsonObject frame
                )
                    continue;
                switch (Text(frame, "type"))
                {
                    case "registered":
                        try
                        {
                            connection.Protocol = ValidateProtocol(frame);
                        }
                        catch (InvalidDataException error)
                        {
                            incompatible = true;
                            Report(
                                new(NodeConnectionState.Incompatible)
                                {
                                    Detail = error.Message,
                                    MasterProtocol = ProtocolRange(
                                        (frame["nodeProtocol"] as JsonObject)?["master"]
                                    ),
                                },
                                "protocol_incompatible",
                                error.Message
                            );
                            await connection.Socket.CloseOutputAsync(
                                WebSocketCloseStatus.PolicyViolation,
                                "Invalid Node protocol negotiation result",
                                stop
                            );
                            return;
                        }
                        var registeredId = Text(frame, "nodeId");
                        if (
                            initialCredentialsPending
                            && authToken is not null
                            && nodeId == registeredId
                        )
                        {
                            await SaveCredentials(registeredId!, authToken);
                            initialCredentialsPending = false;
                        }
                        nodeId = registeredId;
                        await WriteLocalTriggerArtifacts();
                        Report(
                            new(NodeConnectionState.Registered) { NodeId = nodeId },
                            "registered",
                            "nodeId=" + nodeId
                        );
                        if (Authenticated)
                        {
                            connection.RegisteredAt ??= Stopwatch.GetTimestamp();
                            registeredConnection = connection;
                            pty?.Connect(
                                connection,
                                detail =>
                                    connection.Send(
                                        new JsonObject
                                        {
                                            ["type"] = "node_service_event",
                                            ["service"] = "vscode-pty",
                                            ["event"] = detail,
                                        }
                                    )
                            );
                            recovery ??= Recover();
                        }
                        break;
                    case "node_incompatible":
                        incompatible = true;
                        Report(
                            new(NodeConnectionState.Incompatible)
                            {
                                Detail = Text(frame, "message"),
                                MasterProtocol = ProtocolRange(frame["masterProtocol"]),
                            },
                            "protocol_incompatible",
                            Text(frame, "message") ?? "Update and restart this Node client"
                        );
                        break;
                    case "pair_pending":
                        Report(
                            new(NodeConnectionState.PairPending),
                            "pair_pending",
                            "Node pairing pending approval. Run /node approve "
                                + Text(frame, "pendingId")
                        );
                        break;
                    case "pair_approved":
                        nodeId = Text(frame, "nodeId");
                        authToken = Text(frame, "authToken");
                        if (nodeId is null || authToken is null)
                            throw new InvalidDataException("Invalid pairing approval");
                        await SaveCredentials(nodeId, authToken);
                        await WriteLocalTriggerArtifacts();
                        Report(
                            new(NodeConnectionState.PairApproved) { NodeId = nodeId },
                            "pair_approved",
                            "nodeId=" + nodeId
                        );
                        immediateReconnect = true;
                        await connection.Socket.CloseOutputAsync(
                            WebSocketCloseStatus.NormalClosure,
                            "Reconnect with node credentials",
                            stop
                        );
                        break;
                    case "pair_rejected":
                        pairingRejected = true;
                        Report(
                            new(NodeConnectionState.PairRejected),
                            "pair_rejected",
                            "Pairing was rejected; automatic reconnect is disabled"
                        );
                        break;
                    case "external_exec_release":
                        ReleaseExternal(connection, frame["owner"] as JsonObject);
                        break;
                    case "external_exec_result_request":
                        ScheduleExternalQuery(connection, frame);
                        break;
                    case "exec_control_request":
                        ScheduleExecControl(connection, frame);
                        break;
                    case "node_service_command"
                        when Text(frame, "service") == PortTunnelProtocol.Service:
                        // Stream frames keep their arrival order; handling only queues work.
                        await Dispatch(connection, frame, null);
                        break;
                    case "node_service_request":
                    case "node_service_command":
                    case "tool_call":
                    case "file_read_request":
                    case "file_write_request":
                    case "file_stream_read_request":
                    case "file_stream_write_request":
                        // Effects outlive a lost reply, but can only reply on their originating connection.
                        ScheduleDispatch(connection, frame);
                        break;
                    case "tool_call_cancel":
                        if (
                            Text(frame, "callId") is { } cancelled
                            && foreground.TryGetValue(cancelled, out var call)
                            && ReferenceEquals(call.Connection, connection)
                        )
                            CancelWait(call.Stop);
                        break;
                    case "session_event_accepted":
                    case "cli_response":
                        connection.Accept(frame);
                        break;
                    case "error":
                        if (Text(frame, "requestId") is not null)
                            connection.Accept(frame);
                        else
                            Log("master_error", Text(frame, "error") ?? "Unknown error");
                        break;
                }
            }
            catch (System.Text.Json.JsonException)
            {
                Log("invalid_message", "Invalid JSON from Master");
            }
            catch (Exception error)
            {
                Log("message_error", error.GetType().Name);
            }
        }
    }

    // The admission gate: while paused, tool calls, service requests and transfers get a
    // definite refusal before any effect.
    private async Task Dispatch(
        Connection connection,
        JsonObject frame,
        CancellationTokenSource? cancellation
    )
    {
        var type = Text(frame, "type");
        var admitted = Admit(out var pause);
        if (type is "node_service_request" or "node_service_command")
        {
            await DispatchService(
                connection,
                frame,
                admitted
                    ? null
                    : new Foxwarm.Code.CodeServiceException(
                        "Unavailable",
                        PausedCode + ": " + PausedMessage,
                        503
                    )
            );
            return;
        }
        if (!admitted)
        {
            await connection.Send(PausedReply(frame));
            return;
        }
        var sequence = Interlocked.Increment(ref activitySequence);
        if (type == "tool_call")
            calls[sequence] = new NodeCallActivity(
                Text(frame, "callId") ?? "",
                Text(frame, "tool") ?? "",
                DateTimeOffset.UtcNow
            );
        else
            Interlocked.Increment(ref transferCount);
        ActivityChanged();
        try
        {
            await DispatchAdmitted(connection, frame, cancellation, pause);
        }
        finally
        {
            if (type == "tool_call")
                calls.TryRemove(sequence, out _);
            else
                Interlocked.Decrement(ref transferCount);
            ActivityChanged();
        }
    }

    private async Task DispatchAdmitted(
        Connection connection,
        JsonObject frame,
        CancellationTokenSource? cancellation,
        CancellationToken pause
    )
    {
        var type = Text(frame, "type");
        var execStarted = false;
        try
        {
            var agent =
                Text(frame, "agentName") is { } value && !string.IsNullOrWhiteSpace(value)
                    ? value
                    : "main";
            JsonObject response;
            if (type == "tool_call")
            {
                if (!frame.ContainsKey("owner"))
                    await Approve(connection, frame, cancellation?.Token ?? CancellationToken.None);
                var result =
                    frame.ContainsKey("owner")
                        ? await ExecuteExternal(connection, frame, () => execStarted = true, pause)
                    : Text(frame, "tool") == "exec"
                        ? await ExecuteCommand(
                            connection,
                            frame,
                            agent,
                            cancellation?.Token ?? CancellationToken.None,
                            () => execStarted = true,
                            pause
                        )
                    : Text(frame, "tool")?.StartsWith("browser_", StringComparison.Ordinal) == true
                        ? await ExecuteBrowser(frame, cancellation, pause)
                    : IsHostTool(frame)
                        ? await ExecuteHostTool(connection, frame, cancellation, pause)
                    : await tools.Execute(
                        Text(frame, "tool") ?? "",
                        frame["args"] as JsonObject,
                        agent,
                        Text(frame, "sessionCwd"),
                        NodeFileTools.Flag(frame, "programmatic"),
                        ExpectedPaths.Parse(frame["expectedPaths"])
                    );
                response = new JsonObject
                {
                    ["type"] = "tool_call_response",
                    ["callId"] = frame["callId"]?.DeepClone(),
                    ["result"] = result,
                };
            }
            else if (type is "file_stream_read_request" or "file_stream_write_request")
            {
                if (nodeId is null || authToken is null)
                    throw new InvalidOperationException("Node is not authenticated.");
                var streaming = new NodeFileStream(paths, options.Host, nodeId, authToken);
                var transferId = Text(frame, "transferId") ?? "";
                var path = Text(frame, "filePath") ?? "";
                var restrict = NodeFileTools.Flag(frame, "restrictToAgentDir");
                if (type == "file_stream_read_request")
                {
                    var file = await streaming.Read(
                        transferId,
                        path,
                        agent,
                        restrict,
                        connection.ApprovalStop.Token,
                        Text(frame, "sessionCwd"),
                        Text(frame, "expectedPath")
                    );
                    if (file is null)
                        return;
                    response = new JsonObject
                    {
                        ["type"] = "file_read_response",
                        ["transferId"] = transferId,
                        ["file"] = file,
                    };
                }
                else
                {
                    if (
                        frame["sizeBytes"] is not JsonValue size
                        || !size.TryGetValue<long>(out var length)
                    )
                        throw new InvalidDataException("Invalid file transfer size.");
                    response = new JsonObject
                    {
                        ["type"] = "file_write_response",
                        ["transferId"] = transferId,
                        ["result"] = await streaming.Write(
                            transferId,
                            path,
                            agent,
                            restrict,
                            NodeFileTools.Flag(frame, "overwrite"),
                            length,
                            connection.ApprovalStop.Token,
                            Text(frame, "sessionCwd"),
                            Text(frame, "expectedPath")
                        ),
                    };
                }
            }
            else if (type == "file_read_request")
                response = new JsonObject
                {
                    ["type"] = "file_read_response",
                    ["transferId"] = frame["transferId"]?.DeepClone(),
                    ["file"] = await transfers.Read(
                        Text(frame, "filePath") ?? "",
                        agent,
                        NodeFileTools.Flag(frame, "restrictToAgentDir"),
                        Text(frame, "sessionCwd"),
                        Text(frame, "expectedPath")
                    ),
                };
            else
                response = new JsonObject
                {
                    ["type"] = "file_write_response",
                    ["transferId"] = frame["transferId"]?.DeepClone(),
                    ["result"] = await transfers.Write(
                        Text(frame, "filePath") ?? "",
                        agent,
                        Text(frame, "dataBase64") ?? "",
                        NodeFileTools.Flag(frame, "overwrite"),
                        NodeFileTools.Flag(frame, "restrictToAgentDir"),
                        Text(frame, "sessionCwd"),
                        Text(frame, "expectedPath"),
                        NodeFileTools.Flag(frame, "privateCreate")
                    ),
                };
            await connection.Send(response);
        }
        catch (Exception error)
        {
            var response =
                type == "tool_call"
                    ? ToolCallFailure(frame, error, execStarted)
                    : new JsonObject
                    {
                        ["type"] = "file_transfer_error",
                        ["transferId"] = frame["transferId"]?.DeepClone(),
                        ["error"] = FileError(error)["message"]?.DeepClone(),
                    };
            await connection.Send(response);
        }
    }

    internal static JsonObject ToolCallFailure(JsonObject frame, Exception error, bool execStarted)
    {
        var response = new JsonObject
        {
            ["type"] = "tool_call_error",
            ["callId"] = frame["callId"]?.DeepClone(),
            ["error"] = FileError(error),
        };
        // Absence is the existing unknown-outcome representation. Do not claim
        // no effect when the helper may have launched before losing its receipt.
        if (Text(frame, "tool") == "exec" && error is not ExecLaunchUncertainException)
            response["execStarted"] = execStarted;
        return response;
    }

    internal static JsonObject FileError(Exception error)
    {
        string? code = error switch
        {
            NodeFileException native => native.Code,
            HostToolException host => host.Code,
            ExecCollisionException => "PERSISTENT_EXEC_ID_COLLISION",
            FileNotFoundException or DirectoryNotFoundException => "ENOENT",
            UnauthorizedAccessException => "EACCES",
            IOException when error is not InvalidDataException => (error.HResult & 0xffff) switch
            {
                2 or 3 => "ENOENT",
                5 or 13 => "EACCES",
                17 or 80 or 183 => "EEXIST",
                20 => "ENOTDIR",
                21 => "EISDIR",
                39 or 145 => "ENOTEMPTY",
                _ => null,
            },
            _ => null,
        };
        var result = new JsonObject
        {
            ["message"] =
                (
                    code is null
                    || error is ExecCollisionException
                    || error.Message.StartsWith(code + ":", StringComparison.Ordinal)
                        ? ""
                        : code + ": "
                ) + error.Message,
        };
        if (code is not null)
            result["code"] = code;
        return result;
    }

    private async Task LoadCredentials()
    {
        if (initialCredentialsPending || credentials is null)
            return;
        if (await credentials.Load() is { } stored)
        {
            nodeId = stored.NodeId;
            authToken = stored.AuthToken;
        }
    }

    private async Task SaveCredentials(string id, string token)
    {
        if (credentials is not null)
            await credentials.Save(new NodeCredential(id, token));
    }

    private static string? Text(JsonObject value, string key) => NodeFileTools.Text(value[key]);

    internal static JsonObject Capabilities(
        bool intercepted = false,
        JsonArray? browser = null,
        JsonArray? host = null,
        bool desktopSharing = false
    )
    {
        using var stream = typeof(NodeClient).Assembly.GetManifestResourceStream(
            "Foxwarm.CliNode.Capabilities.json"
        )!;
        var capabilities = (JsonObject)JsonNode.Parse(stream)!;
        // The template owns the Node's path rules; Main and Node share the edit grammar.
        UnifiedEdit.Define(
            capabilities["tools"]!.AsArray().OfType<JsonObject>()
                .Single(tool => Text(tool, "name") == "edit")
        );
        if (intercepted)
            capabilities["features"]!.AsObject().Remove("externalToolOwner");
        if (!ExecNative.Supported)
        {
            var definitions = capabilities["tools"]!.AsArray();
            var exec = definitions.FirstOrDefault(tool =>
                NodeFileTools.Text(tool?["name"]) == "exec"
            );
            if (exec is not null)
                definitions.Remove(exec);
            capabilities["features"]!.AsObject().Remove("execWaitCancellation");
            capabilities["features"]!.AsObject().Remove("remoteExecBackgroundRegistration");
            capabilities["features"]!.AsObject().Remove(ExecPlacement.Feature);
            capabilities["features"]!.AsObject().Remove("secretEnv");
            capabilities["features"]!.AsObject().Remove("execControl");
        }
        if (browser is not null)
            foreach (var definition in browser)
                capabilities["tools"]!.AsArray().Add(definition?.DeepClone());
        if (host is not null)
            foreach (var definition in host)
                capabilities["tools"]!.AsArray().Add(definition?.DeepClone());
        if (
            !OperatingSystem.IsLinux()
            && !OperatingSystem.IsMacOS()
            && !OperatingSystem.IsWindows()
        )
            capabilities.Remove("services");
        if (desktopSharing)
            capabilities["services"]![Foxwarm.DesktopControl.DesktopTools.SharingService] = 1;
        if (NodePtyService.IsSupported && capabilities["services"] is JsonObject services)
            services["vscode-pty"] = 1;
        // A loopback tunnel reaches what exec on this Node reaches, so it is offered only with
        // exec, and never while a local approver decides each tool call.
        if (ExecNative.Supported && !intercepted && capabilities["services"] is JsonObject offered)
            offered[PortTunnelProtocol.Service] = PortTunnelProtocol.Version;
        return capabilities;
    }

    internal static int ValidateProtocol(JsonObject frame)
    {
        if (!frame.ContainsKey("nodeProtocol"))
            return 1;
        var negotiation =
            frame["nodeProtocol"] as JsonObject
            ?? throw new InvalidDataException("Invalid Node protocol negotiation result");
        var min = 1;
        var max = 1;
        if (negotiation.ContainsKey("master"))
        {
            var range =
                negotiation["master"] as JsonObject
                ?? throw new InvalidDataException("Invalid Master Node protocol range");
            if (
                range.Any(pair => pair.Key is not ("min" or "max"))
                || !Integer(range["min"], out min)
                || !Integer(range["max"], out max)
                || min < 1
                || max < min
                || max > 1000000
            )
                throw new InvalidDataException("Invalid Master Node protocol range");
        }
        var selected = Math.Min(ProtocolMax, max);
        if (
            Math.Max(1, min) > selected
            || !Integer(negotiation["negotiated"], out var actual)
            || actual != selected
        )
            throw new InvalidDataException(
                "Master returned an incompatible Node protocol selection; update and restart the Node client"
            );
        return selected;
    }

    private static bool Integer(JsonNode? node, out int result)
    {
        result = 0;
        return node is JsonValue value
            && value.TryGetValue<double>(out var number)
            && double.IsFinite(number)
            && number == Math.Truncate(number)
            && number >= int.MinValue
            && number <= int.MaxValue
            && (result = (int)number) == number;
    }

    private void Report(NodeConnectionEvent change, string state, string detail)
    {
        try
        {
            options.OnConnectionState?.Invoke(change);
        }
        catch (Exception error)
        {
            Log("status_observer", error.GetType().Name);
        }
        Log(state, detail);
    }

    private static NodeProtocolRange? ProtocolRange(JsonNode? value) =>
        value is JsonObject range
        && Integer(range["min"], out var min)
        && Integer(range["max"], out var max)
        && min >= 1
        && max >= min
            ? new NodeProtocolRange(min, max)
            : null;

    private void Log(string state, string detail)
    {
        options.OnStatus?.Invoke(state, detail);
        if (options.OnStatus is not null)
            return;
        if (Environment.GetEnvironmentVariable("FOXWARM_NO_CONSOLE_LOG") != "1")
            Console.Error.WriteLine("[" + state + "] " + detail);
    }

    private sealed class Connection : IDisposable
    {
        internal ClientWebSocket Socket { get; } = new();
        // Set when this client closes the connection itself (Pause), before the close is sent.
        internal bool LocalClose { get; set; }
        internal long? RegisteredAt { get; set; }
        // Why the server's certificate was refused, when it was.
        internal System.Net.Security.SslPolicyErrors? CertificateErrors { get; set; }
        internal TaskCompletionSource Ended { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal CancellationTokenSource ApprovalStop { get; } = new();

        internal void CloseApprovals() => CancelWait(ApprovalStop);

        internal int Protocol { get; set; } = 1;
        private readonly object sendGate = new();
        private Task sending = Task.CompletedTask;
        internal Task PtyDispatch { get; set; } = Task.CompletedTask;
        internal NodePortTunnel? Tunnels { get; set; }
        private readonly System.Collections.Concurrent.ConcurrentDictionary<
            string,
            TaskCompletionSource<JsonObject>
        > requests = new();

        internal async Task<JsonNode?> Request(JsonObject frame, int timeoutSeconds = 15)
        {
            var id =
                "cli_"
                + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                + "_"
                + Guid.NewGuid().ToString("N")[..8];
            var completion = new TaskCompletionSource<JsonObject>(
                TaskCreationOptions.RunContinuationsAsynchronously
            );
            requests[id] = completion;
            frame["requestId"] = id;
            try
            {
                async Task<JsonObject> TransmitAndWait()
                {
                    await Send(frame, requireOpen: true);
                    return await completion.Task;
                }
                try
                {
                    var response = await TransmitAndWait()
                        .WaitAsync(TimeSpan.FromSeconds(timeoutSeconds));
                    return response["result"]?.DeepClone();
                }
                catch (TimeoutException)
                {
                    throw new IOException("cli-node request " + Text(frame, "type") + " timed out");
                }
            }
            finally
            {
                requests.TryRemove(id, out _);
            }
        }

        internal void Accept(JsonObject frame)
        {
            if (Text(frame, "requestId") is not { } id || !requests.TryRemove(id, out var pending))
                return;
            if (
                Text(frame, "type") == "error"
                || frame["ok"] is JsonValue value && value.TryGetValue<bool>(out var ok) && !ok
            )
                pending.TrySetException(
                    new IOException(
                        Text(frame, "error") is { Length: > 0 } error
                            ? error
                            : "cli-node request failed"
                    )
                );
            else
                pending.TrySetResult(frame);
        }

        internal void RejectPending()
        {
            foreach (var request in requests.ToArray())
                if (requests.TryRemove(request.Key, out var pending))
                    pending.TrySetException(
                        new IOException(
                            "Remote node connection closed before master acknowledged the request ("
                                + (Socket.CloseStatus is { } code ? (int)code : 1006)
                                + (
                                    string.IsNullOrEmpty(Socket.CloseStatusDescription)
                                        ? ""
                                        : ": " + Socket.CloseStatusDescription
                                )
                                + ")"
                        )
                    );
        }

        // Sends a normal close through the send queue, after frames already queued.
        internal Task CloseNormally(string reason)
        {
            lock (sendGate)
                return sending = CloseAfter(sending, reason);
        }

        private async Task CloseAfter(Task previous, string reason)
        {
            try
            {
                await previous;
            }
            catch { }
            try
            {
                if (Socket.State == WebSocketState.Open)
                    await Socket.CloseOutputAsync(
                        WebSocketCloseStatus.NormalClosure,
                        reason,
                        CancellationToken.None
                    );
            }
            catch (Exception error)
                when (error
                        is WebSocketException
                            or ObjectDisposedException
                            or OperationCanceledException
                ) { }
        }

        internal Task Send(JsonObject frame, bool requireOpen = false)
        {
            lock (sendGate)
                return sending = SendAfter(sending, frame, requireOpen);
        }

        private async Task SendAfter(Task previous, JsonObject frame, bool requireOpen)
        {
            try
            {
                await previous;
            }
            catch { }
            try
            {
                if (requireOpen && Socket.State != WebSocketState.Open)
                    throw new IOException("Remote node is not connected to master");
                if (Socket.State == WebSocketState.Open)
                    await Socket.SendAsync(
                        System.Text.Encoding.UTF8.GetBytes(frame.ToJsonText()).AsMemory(),
                        WebSocketMessageType.Text,
                        true,
                        CancellationToken.None
                    );
            }
            catch (Exception error)
                when (error
                        is WebSocketException
                            or ObjectDisposedException
                            or OperationCanceledException
                )
            {
                if (requireOpen)
                    throw new IOException("Remote node is not connected to master");
            }
        }

        public void Dispose()
        {
            CloseApprovals();
            RejectPending();
            Socket.Dispose();
        }
    }
}
