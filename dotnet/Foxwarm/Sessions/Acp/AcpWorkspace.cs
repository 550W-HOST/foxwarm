using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Tools;
using static Foxwarm.AcpWire;

namespace Foxwarm.Sessions;

internal sealed partial class AcpEditorConnection
{
    // A receipt is meaningful only under this socket, project generation and call. Marking
    // dispatch in the writer distinguishes an unsent operation from an uncertain effect.
    internal sealed class WorkspaceCall(string project, Func<bool> allowed)
    {
        private int dispatched;
        internal IDisposable? Slot;
        internal void ReleaseSlot() => Interlocked.Exchange(ref Slot, null)?.Dispose();
        internal string Project => project;
        internal readonly TaskCompletionSource Started = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal readonly TaskCompletionSource<JsonObject> Done = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal bool Allowed() => allowed();
        internal bool Dispatch()
        {
            if (Allowed() && Interlocked.CompareExchange(ref dispatched, 1, 0) == 0)
                return true;
            Lost();
            return false;
        }
        internal void CancelUnsent()
        {
            if (Interlocked.CompareExchange(ref dispatched, 2, 0) == 0)
                Done.TrySetCanceled();
        }
        internal void Lost()
        {
            var state = Interlocked.Exchange(ref dispatched, 2);
            if (state == 2)
                return;
            Done.TrySetResult(new JsonObject
            {
                ["error"] = state == 1 ? "Editor workspace disconnected. Outcome unknown; the operation may have taken effect."
                    : "Editor workspace unavailable. The operation was not started.",
            });
        }
    }

    private void Receipt(JsonObject frame)
    {
        var id = Required(frame, "callId");
        if (!pending.TryGetValue(id, out var call) || call.Project != Text(frame["project"]))
            return;
        if (!call.Allowed())
            call.Lost();
        else if (Text(frame["kind"]) == "started")
            call.Started.TrySetResult();
        else
            call.Done.TrySetResult(frame["result"] as JsonObject ?? new JsonObject
            {
                ["error"] = Text(frame["error"]) ?? "Editor workspace operation failed.",
            });
    }

    internal async Task<JsonObject> RequestAsync(WorkspaceCall call, JsonObject frame, CancellationToken generation,
        CancellationToken cancellation = default)
    {
        // Like resident Node calls, background execs return their slot as soon as the
        // foreground call returns. Their completion still owns the pending receipt.
        if (sessions.Nodes.AdmitCall is { } admit)
        {
            using var waiting = CancellationTokenSource.CreateLinkedTokenSource(generation, cancellation);
            try { call.Slot = await admit(waiting.Token); }
            catch (OperationCanceledException) when (generation.IsCancellationRequested)
            {
                if (!token.IsCancellationRequested && Text(frame["kind"]) == "prepare")
                    throw new Limits.TenantLimitException("nodeExecs", "Timed out waiting for a free Node call slot. Try again when fewer calls are running.");
                call.Lost();
                return await call.Done.Task;
            }
        }
        using var registration = generation.Register(call.Lost);
        using var unsent = cancellation.Register(call.CancelUnsent);
        var id = Guid.NewGuid().ToString("N");
        frame["project"] = call.Project;
        frame["callId"] = id;
        pending[id] = call;
        try
        {
            Post(frame, call.Dispatch);
            return await call.Done.Task;
        }
        finally
        {
            pending.TryRemove(id, out _);
            call.ReleaseSlot();
        }
    }

    private async Task<JsonObject> PrepareAsync(string key)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(60));
        var result = await RequestAsync(new(key, () => Current), new JsonObject { ["kind"] = "prepare" }, timeout.Token);
        if (result["tools"] is not JsonObject)
            throw new InvalidDataException();
        return result;
    }
}

internal sealed partial class AcpAttachment
{
    private readonly Dictionary<string, (string Server, JsonObject[] Tools)> servers = new(StringComparer.Ordinal);
    private readonly HashSet<string> unavailable = new(StringComparer.Ordinal);
    internal const string ExecPrefix = "exec_acp_";
    internal static bool Supports(string name) => name is "read" or "write" or "edit" or "get_default_cwd" or "exec";

    private bool Collision(string server) => Sessions.OutboundMcp.Summaries().OfType<JsonObject>().Any(row => Text(row["name"]) == server);

    private void ReadTools(JsonObject capabilities)
    {
        static string Alias(string name) => "editor-" + Uri.EscapeDataString(name);
        if (capabilities["failed"] is JsonArray failed)
            foreach (var name in SessionWait.Strings(failed))
                unavailable.Add(Alias(name));
        foreach (var (server, entries) in capabilities["tools"]!.AsObject())
        {
            var alias = Alias(server);
            if (server.Length is 0 or > 96 || server.Any(char.IsControl) || Collision(alias))
            {
                unavailable.Add(alias);
                (capabilities["failed"] as JsonArray)?.Add((JsonNode?)server);
                continue;
            }
            var tools = entries!.AsArray().OfType<JsonObject>().ToArray();
            servers.Add(alias, (server, tools));
        }
    }

    internal IEnumerable<string> Servers => servers.Keys;
    internal bool Claims(string alias) => servers.ContainsKey(alias) || unavailable.Contains(alias);
    internal IReadOnlyList<JsonObject>? Tools(string alias)
    {
        if (unavailable.Contains(alias))
            throw new InvalidDataException("Editor MCP server unavailable or in conflict with a configured server.");
        if (!servers.TryGetValue(alias, out var server))
            return null;
        if (Collision(alias))
            throw new InvalidDataException("Editor MCP server name conflicts with a configured server.");
        return server.Tools;
    }

    internal void Require(SessionOwner caller, ResolvedTool tool)
    {
        if (!Includes(caller) || (tool.Source == "mcp"
            ? Tools(tool.Server!)?.Any(item => Text(item["name"]) == tool.Name) != true
            : tool.Source != "node" || !Supports(tool.Name) || tool.Args.ContainsKey("secretEnv")))
            throw new InvalidDataException("Editor workspace unavailable for this call. The operation was not started.");
    }

    internal async Task<JsonNode?> ExecuteAsync(ResolvedTool tool, SessionToolExecutor executor, CancellationToken token)
    {
        var caller = executor.Hosted;
        Require(caller, tool);
        token.ThrowIfCancellationRequested();
        var frame = new JsonObject { ["kind"] = "call", ["name"] = tool.Name, ["args"] = tool.Args.DeepClone() };
        if (executor.Programmatic)
            frame["programmatic"] = true;
        var mcp = tool.Source == "mcp";
        if (mcp)
            frame["server"] = servers[tool.Server!].Server;
        var call = new AcpEditorConnection.WorkspaceCall(Key, () => Includes(caller) && (!mcp || !Collision(tool.Server!)));
        if (!mcp && tool.Name == "exec")
            return await ExecuteCommandAsync(caller, call, frame, tool.Args, token);
        var receipt = await connection.RequestAsync(call, frame, Token, token);
        if (receipt["error"] is not null)
            return receipt;
        return mcp ? McpClient.NormalizeResult(receipt) : receipt;
    }

    private async Task<JsonObject> ExecuteCommandAsync(SessionOwner caller, AcpEditorConnection.WorkspaceCall call,
        JsonObject frame, JsonObject args, CancellationToken cancellation)
    {
        var (seconds, warning) = ExecOutput.Timeout(args["timeout"]);
        var execId = ExecPrefix + Guid.NewGuid().ToString("N");
        var claims = Sessions.Nodes.ExecClaims;
        var claim = claims.Reserve(Binding.NodeId, caller, execId) ?? throw new InvalidOperationException("Exec ID collision.");
        frame["execId"] = execId;
        var result = connection.RequestAsync(call, frame, Token, cancellation);
        await Task.WhenAny(result, call.Started.Task);
        if (!result.IsCompleted)
            await Task.WhenAny(result, Task.Delay(TimeSpan.FromSeconds(seconds), cancellation));
        if (result.IsCompleted || !claims.Activate(claim.Node, claim.OriginalSessionId, execId, claim.Grant, caller))
        {
            claims.Settle(claim, true);
            return await result;
        }
        call.ReleaseSlot();
        _ = DeliverCompletionAsync(claim, result);
        return new JsonObject
        {
            ["execId"] = execId, ["background"] = true,
            ["output"] = $"[{execId}] Still running in the editor workspace. Completion will be reported in a later message."
                + (warning is null ? "" : "\n" + warning),
        };
    }

    private async Task DeliverCompletionAsync(RemoteExecAuthority.Claim claim, Task<JsonObject> result)
    {
        var receipt = await result;
        var output = Text(receipt["error"]) ?? Text(receipt["output"]) ?? "Command finished.";
        try
        {
            await Sessions.AdmitNodeSessionEventAsync(claim.Node, new JsonObject
            {
                ["sessionId"] = claim.OriginalSessionId, ["execId"] = claim.ExecId,
                ["eventId"] = "remote-exec-completion:" + claim.ExecId, ["completionCapability"] = claim.Grant,
                ["message"] = $"[{claim.ExecId}] {output}",
            });
        }
        catch (Exception error)
        {
            Sessions.Nodes.ExecClaims.Complete(claim);
            claim.Owner.Entry.RecordBestEffortFailure(error);
        }
    }
}

internal sealed partial class SessionManager
{
    internal static bool IsAcpExec(string id) => id.StartsWith(AcpAttachment.ExecPrefix, StringComparison.Ordinal)
        && Guid.TryParseExact(id.AsSpan(AcpAttachment.ExecPrefix.Length), "N", out _);

    private static async Task RecoverBackgroundWaitsAsync(SessionOwner owner)
    {
        var ids = owner.Entry.WithState(state => SessionWait.Strings(SessionWait.Current(state.Meta)?["waitExecIds"]));
        foreach (var id in ids.Where(IsAcpExec))
            await owner.Entry.SaveLane.CommitRemoteExecCompletionAsync(id,
                CompletionEvent($"[{id}] Editor workspace lost during server restart. Command outcome unknown."),
                "remote-exec-completion:" + id);
        await owner.Entry.SaveLane.ClearLostBackgroundWaitsAsync();
    }
}
