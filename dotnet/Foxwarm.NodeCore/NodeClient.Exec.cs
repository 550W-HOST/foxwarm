using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.CliNode;

internal sealed partial class NodeClient
{
    private readonly ConcurrentDictionary<string, NodeExecManager> execManagers = new(
        StringComparer.Ordinal
    );
    private readonly ConcurrentDictionary<
        string,
        (Connection Connection, CancellationTokenSource Stop)
    > foreground = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<long, (Task Task, bool Drain)> dispatches = new();
    private long dispatchSequence;
    private Connection? registeredConnection;
    private Task? recovery;

    private NodeExecManager Manager(string agent)
    {
        var registry = Path.Combine(
            paths.AgentDirectory(agent),
            ".temp",
            "exec",
            "running-exec.json"
        );
        return execManagers.GetOrAdd(registry, path => NewManager(path, SendCompletion));
    }

    private NodeExecManager NewManager(
        string registry,
        Func<JsonObject, JsonObject, string, Task> deliver
    ) =>
        new(paths, registry, deliver)
        {
            Server = options.Host,
            CurrentNode = () => nodeId,
            BaseEnvironment = options.BaseEnvironment,
            Changed = ActivityChanged,
            Launch = ExecLaunch ?? ExecNative.Start,
        };

    // Test hook: how exec managers start the detached wrapper. Null is the native launcher.
    internal Func<System.Diagnostics.ProcessStartInfo, int>? ExecLaunch { get; init; }

    private async Task Recover()
    {
        foreach (var directory in paths.RecoveryDirectories())
        {
            var registry = Path.Combine(directory, ".temp", "exec", "running-exec.json");
            if (!File.Exists(registry))
                continue;
            // The registry owns each record's original Session, Agent, Node, paths and grant.
            var manager = execManagers.GetOrAdd(
                registry,
                path => NewManager(path, SendCompletion)
            );
            await manager.Initialize();
        }
    }

    private async Task SendCompletion(JsonObject entry, JsonObject status, string message)
    {
        var session = NodeExecManager.Text(entry, "sessionId");
        if (string.IsNullOrEmpty(session))
            return;
        var connection =
            registeredConnection ?? throw new IOException("Remote node is not connected to master");
        var frame = new JsonObject
        {
            ["type"] = "session_event",
            ["sessionId"] = session,
            ["eventType"] = "background",
            ["message"] = message,
        };
        if (NodeExecManager.Text(entry, "completionCapability") is { Length: > 0 } capability)
        {
            frame["eventId"] = "remote-exec-completion:" + NodeExecManager.Text(entry, "id");
            frame["execId"] = NodeExecManager.Text(entry, "id");
            frame["completionCapability"] = capability;
            frame["eventTimestamp"] = DateTimeOffset.TryParse(
                NodeExecManager.Text(status, "finishedAt"),
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal,
                out var finished
            )
                ? finished.ToUnixTimeMilliseconds()
                : NodeExecManager.Number(entry["startedAt"]);
        }
        await connection.Request(frame);
    }

    // Main's request to stop a tracked Session command (negotiated as features.execControl).
    // The reply goes back on the originating connection; a lost reply is not retried by Main.
    private void ScheduleExecControl(Connection connection, JsonObject frame)
    {
        var sequence = Interlocked.Increment(ref dispatchSequence);
        var task = Task.Run(() => ExecControl(connection, frame));
        dispatches[sequence] = (task, true);
        _ = task.ContinueWith(
            _ =>
            {
                dispatches.TryRemove(sequence, out var removed);
            },
            TaskScheduler.Default
        );
    }

    private async Task ExecControl(Connection connection, JsonObject frame)
    {
        var response = new JsonObject
        {
            ["type"] = "exec_control_response",
            ["requestId"] = frame["requestId"]?.DeepClone(),
        };
        try
        {
            if (!ExecNative.Supported || Text(frame, "action") != "stop")
                throw new InvalidDataException("Unsupported exec control request.");
            var agent =
                Text(frame, "agentName") is { } value && !string.IsNullOrWhiteSpace(value)
                    ? value
                    : "main";
            var manager = Manager(agent);
            await manager.Initialize();
            response["result"] = new JsonObject
            {
                ["outcome"] = await manager.Stop(
                    Text(frame, "sessionId") ?? "",
                    Text(frame, "execId") ?? "",
                    Text(frame, "completionCapability") ?? ""
                ),
            };
        }
        catch (Exception error)
        {
            response["error"] = error is InvalidDataException
                ? error.Message
                : "Exec stop failed: " + error.GetType().Name;
        }
        try
        {
            await connection.Send(response);
        }
        catch (Exception error)
        {
            Log("exec_control_reply", error.GetType().Name);
        }
    }

    private void ScheduleDispatch(Connection connection, JsonObject frame)
    {
        var call = Text(frame, "callId") ?? "";
        CancellationTokenSource? cancellation = null;
        if (
            Text(frame, "type") == "tool_call"
            && !frame.ContainsKey("owner")
            && (
                Text(frame, "tool") == "exec"
                || Text(frame, "tool")?.StartsWith("browser_", StringComparison.Ordinal) == true
                || IsHostTool(frame)
            )
        )
        {
            cancellation = new();
            foreground[call] = (connection, cancellation);
        }
        var sequence = Interlocked.Increment(ref dispatchSequence);
        // Register cancellation before queueing so a back-to-back Stop cannot miss prelaunch.
        var ptyFrame =
            Text(frame, "service") == "vscode-pty"
            && Text(frame, "type") is "node_service_request" or "node_service_command";
        var previous = ptyFrame ? connection.PtyDispatch : Task.CompletedTask;
        var task = Task.Run(async () =>
        {
            try
            {
                await previous;
            }
            catch { }
            try
            {
                await Dispatch(connection, frame, cancellation);
            }
            finally
            {
                if (cancellation is not null)
                {
                    foreground.TryRemove(
                        new KeyValuePair<string, (Connection, CancellationTokenSource)>(
                            call,
                            (connection, cancellation)
                        )
                    );
                    cancellation.Dispose();
                }
            }
        });
        if (ptyFrame)
            connection.PtyDispatch = task;
        // Source external shutdown drains manager observers/persistence, not a foreground call's wait.
        dispatches[sequence] = (task, !frame.ContainsKey("owner") || Text(frame, "tool") != "exec");
        _ = task.ContinueWith(
            _ =>
            {
                dispatches.TryRemove(sequence, out var removed);
            },
            TaskScheduler.Default
        );
    }

    private async Task<JsonObject> ExecuteCommand(
        Connection connection,
        JsonObject frame,
        string agent,
        CancellationToken stop,
        Action started,
        CancellationToken pause
    )
    {
        if (!ExecNative.Supported)
            throw new InvalidDataException("exec is unavailable on this platform");
        var args = frame["args"] as JsonObject ?? new JsonObject();
        var timeout = NodeExecManager.Timeout(args["timeout"]);
        var manager = Manager(agent);
        var entry = await manager.Start(frame, agent, nodeId ?? requestedName, stop, started);
        // Pause ends the foreground wait like the timeout does: the same background handshake.
        using var wait = CancellationTokenSource.CreateLinkedTokenSource(stop, pause);
        var status = await manager.Wait(entry, timeout.Seconds, wait.Token);
        var outcome = new JsonObject();
        if (status is not null)
        {
            try
            {
                entry = manager.Current(entry);
                return await WithPlacement(
                    await NodeExecManager.Result(
                        entry,
                        status,
                        await NodeExecManager.Foreground(entry, status, timeout.Warning, outcome),
                        NodeFileTools.Flag(frame, "programmatic")
                    ),
                    entry,
                    frame,
                    completed: true,
                    outcome
                );
            }
            finally
            {
                await manager.Remove(entry);
            }
        }
        if (NodeExecManager.Text(entry, "completionCapability") is { Length: > 0 } capability)
            await connection.Send(
                new JsonObject
                {
                    ["type"] = "remote_exec_background",
                    ["sessionId"] = NodeExecManager.Text(entry, "sessionId"),
                    ["execId"] = NodeExecManager.Text(entry, "id"),
                    ["completionCapability"] = capability,
                }
            );
        await manager.Background(entry);
        var output = await manager.BackgroundOutput(
            entry,
            timeout.Seconds,
            timeout.Warning,
            stop.IsCancellationRequested,
            outcome
        );
        return await WithPlacement(
            await NodeExecManager.Result(
                entry,
                null,
                output,
                NodeFileTools.Flag(frame, "programmatic")
            ),
            entry,
            frame,
            completed: false,
            outcome
        );
    }

    // Only a Main that requested it receives the sidecar; older Main would expose it to the model.
    internal static async Task<JsonObject> WithPlacement(
        JsonObject result,
        JsonObject entry,
        JsonObject frame,
        bool completed,
        JsonObject outcome
    )
    {
        if (!NodeFileTools.Flag(frame, ExecPlacement.Feature))
            return result;
        string? finalCwd = null;
        if (completed)
            try
            {
                var text = (
                    await File.ReadAllTextAsync(NodeExecManager.Text(entry, "cwdPath")!)
                ).Trim();
                finalCwd = text.Length > 0 ? text : null;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        result[ExecPlacement.Field] = ExecPlacement.Create(
            NodeExecManager.Text(entry, "initialCwd")!,
            NodeExecManager.Text(entry, "cwdSource")!,
            NodeExecManager.Text(entry, "id")!,
            NodeExecManager.Text(entry, "logPath")!,
            finalCwd,
            outcome
        );
        return result;
    }

    private async Task<JsonNode> ExecuteBrowser(
        JsonObject frame,
        CancellationTokenSource? cancellation,
        CancellationToken pause
    )
    {
        // Pause cancels browser calls through the host's cancellation.
        using var call = CancellationTokenSource.CreateLinkedTokenSource(
            cancellation?.Token ?? CancellationToken.None,
            pause
        );
        return await browserTools.Execute(
            Text(frame, "tool")!,
            frame["args"] as JsonObject,
            call.Token
        );
    }

    // A Session call of a host-added tool; external owners keep their own allowlist.
    private bool IsHostTool(JsonObject frame) =>
        !frame.ContainsKey("owner")
        && options.HostTools is { } host
        && Text(frame, "tool") is { } tool
        && host.Handles(tool);

    private async Task<JsonNode> ExecuteHostTool(
        Connection connection,
        JsonObject frame,
        CancellationTokenSource? cancellation,
        CancellationToken pause
    )
    {
        // Main's Stop, Pause and the connection's close end the call.
        using var call = CancellationTokenSource.CreateLinkedTokenSource(
            cancellation?.Token ?? CancellationToken.None,
            pause,
            connection.ApprovalStop.Token
        );
        return await options.HostTools!.Execute(
            Text(frame, "tool")!,
            frame["args"] as JsonObject,
            call.Token
        );
    }

    private static void CancelWait(CancellationTokenSource cancellation)
    {
        try
        {
            cancellation.Cancel();
        }
        catch (ObjectDisposedException) { } // A completed call may retire concurrently with a late Stop.
    }

    private async Task DrainExec()
    {
        registeredConnection = null;
        foreach (var call in foreground.Values)
            CancelWait(call.Stop);
        await Task.WhenAll(dispatches.Values.Where(call => call.Drain).Select(call => call.Task));
        if (recovery is not null)
            await recovery;
        foreach (var manager in execManagers.Values)
            await manager.DisposeAsync();
        ExternalRuntime[] external;
        lock (externalGate)
            external = externalExecRuntimes.Values.ToArray();
        foreach (var runtime in external)
            await runtime.Manager.DisposeAsync();
        lock (externalGate)
        {
            foreach (var timer in releasedExternalOwners.Values)
                timer.Dispose();
            releasedExternalOwners.Clear();
        }
    }
}
