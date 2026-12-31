using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Telemetry;
using Foxwarm.ToolScript;

namespace Foxwarm.Tools;

internal sealed partial class SessionToolExecutor(
    ITurnToolExecutor workspace,
    SessionOwner hosted,
    SessionManager sessions,
    ToolRegistry registry,
    bool unattended = false,
    // What started an unattended dispatcher, as approval requests name it: timer or webhook.
    string unattendedOrigin = "timer",
    // The timer or webhook ID, for the activity record of an unattended run.
    string? unattendedOriginId = null,
    GrantedToolScript? grantExecution = null,
    // A one-time timer, which is deleted once it has fired.
    bool unattendedOnce = false
) : ITurnToolExecutor, ITurnToolControl
{
    // What the WebUI names as the source of a message this script sends to its own Session.
    private JsonObject? Automation()
    {
        if (!unattended || unattendedOriginId is null || unattendedOrigin is not ("timer" or "webhook"))
            return null;
        var automation = new JsonObject { ["kind"] = unattendedOrigin, ["id"] = unattendedOriginId };
        if (unattendedOnce)
            automation["once"] = true;
        return automation;
    }

    private int finishPending;
    private long? foregroundBatch;
    private bool InTurnBatch => foregroundBatch is not null && ExternalRun is null;
    private ChatResult? traceBatch;
    private JsonArray? wireParts;
    private IReadOnlyDictionary<string, string>? wireArgumentValues;
    internal bool BatchCompacted { get; private set; }
    private int policyUnavailable;
    private readonly System.Collections.Concurrent.ConcurrentQueue<TurnToolReceipt> turnReceipts = [];
    public bool PolicyUnavailable => Volatile.Read(ref policyUnavailable) != 0;
    internal WorkspaceTools? Files =>
        invocation.Value?.Files
        ?? (workspace is WorkspaceTools ? CallWorkspace(ExecutionCwd, ExecutionNode) : null);

    internal ExternalRuntimeRun? ExternalRun { get; set; }
    private FastThreadRun? FastRun { get; init; }

    internal SessionToolExecutor ForFastThread(FastThreadRun run) =>
        new(workspace, hosted, sessions, registry) { FastRun = run };

    private async Task<JsonObject> ExecuteFastAsync(JsonObject args)
    {
        if (FastRun is { } run && SessionWait.Text(args["action"]) == "stop")
        {
            run.Finished = true;
            return new JsonObject { ["stopped"] = true };
        }
        if (Programmatic || hosted.Entry.FastThread is not { } control || unattended || ExternalRun is not null)
            throw new InvalidOperationException("Use ctl fast directly in the ordinary model turn.");
        var result = await control.CommandAsync(args);
        if (SessionWait.Text(args["action"]) == "start"
            && hosted.Compactor.PrewarmSettings(sessions.Models.Capture(), hosted.Metadata())
                is { FastDefault: true, Background: false })
            result["warning"] = SessionModelSettings.BusyPrewarmWarning;
        return result;
    }

    // A dispatch gate for detached read-only work (proposal reviews): calls whose resolved
    // capability it doesn't admit, and calls that would ask for approval, get its fixed
    // refusal without dispatch. Admitted calls keep the Session's ordinary authorization.
    internal ToolDispatchGate? DispatchGate { get; init; }

    internal async Task AuthorizeAsync(
        ResolvedTool resolved,
        CancellationToken token,
        JsonObject? target = null
    )
    {
        // The call's last assessment, for the Overview denial's rule.
        AuthorizationAssessment? observed = null;
        void RequireRuntime()
        {
            if (
                ExternalRuntimeState.IsExternal(hosted.Entry.Snapshot().AuthorityEnvelope)
                && !unattended
            )
            {
                (
                    ExternalRun
                    ?? throw new InvalidOperationException("No current external runtime run.")
                ).Require();
                ExternalRuntimeToolSupport.Require(hosted, sessions, resolved);
            }
        }
        RequireRuntime();
        if (IsCtlFrontEnd(resolved))
            return;
        var files =
            resolved.Name is "run_script" or "start_toolscript_run"
                ? invocation.Value?.ScriptSource?.Files ?? ScriptSource(resolved)?.Files ?? Files
            : resolved.Name == "artifact" && ToolRegistry.ArtifactFileSource(resolved.Args)
                ? ArtifactFiles(resolved.ExecutionNode)
            : resolved.Name == "exec" ? ExecFiles
            : resolved.AgentFolder ? AgentFolderFiles
            : Files;
        // This is the dispatch gate of the invocation's own call: only here may an ask outcome
        // become an approval request, for the call's inputs (stage A) and then for its whole
        // plan (stage B). Every later check inside the invocation passes an ask only for a
        // request a grant lists, and otherwise fails closed.
        var gate =
            DispatchGate is null
            && ToolApprovalScope.Current is { } scope
            && ReferenceEquals(scope.Owner, hosted)
                ? scope
                : null;
        if (gate is not null)
            gate.Primary = resolved;
        while (true)
            try
            {
                await sessions.AuthorizeCallAsync(
                    hosted,
                    resolved,
                    files,
                    ExecutionNode,
                    token,
                    resolved.Args.ContainsKey("connection") ? ApprovalWorkingDirectory(resolved) : null,
                    useApprovalRules: DispatchGate is null && grantExecution is null,
                    observe: assessment =>
                    {
                        observed = assessment;
                        if (target is not null)
                            target["rules"] = RuleRecord(assessment);
                    }
                );
                break;
            }
            // Approvals reach Overview when they are requested and settled.
            catch (ToolAuthorizationDeniedException error)
                when (error is not (ToolApprovalOutcomeException or ToolApprovalRequiredException))
            {
                sessions.Overview.ToolDenied(hosted.Id, resolved, observed);
                throw;
            }
            // Each stage is requested once, inputs before the call. An ask the re-check after an
            // approval finds in that stage or an earlier one is a changed request, which fails
            // closed rather than asking again.
            catch (ToolApprovalRequiredException required)
                when (gate is not null && !gate.Grants.Any(grant => grant.Stage >= required.Stage))
            {
                var pending = await sessions.BeginToolApprovalAsync(
                    hosted,
                    required,
                    ApprovalOrigin(),
                    unattended,
                    ApprovalWorkingDirectory(resolved)
                );
                var record = await AwaitApprovalAsync(pending, token);
                // The effect follows a wait of unbounded length: discover its Node again.
                NodeProviderRegistry.ForgetToolCallResolution();
                if (invocation.Value is { } current)
                    current.Approval = SessionManager.ApprovalMeta(record);
                gate.Add(SessionManager.ApprovalOutcome(pending, record));
            }
            catch (ToolApprovalRequiredException required) when (gate is not null)
            {
                throw required.ChangedAfterApproval();
            }
        RequireRuntime();
    }

    // Audit evidence of what a call resolved to. Display data, never routing or policy authority.
    // The action and argument summary let the activity index read a tool row on its own.
    internal JsonObject TargetRecord(ResolvedTool resolved)
    {
        var target = TargetRecord(
            resolved,
            ActivitySummary(sessions, resolved.Name, resolved.Args, hosted.Id)
        );
        if (MemoryTarget(resolved, hosted.Agent) is { } memory)
            target["memory"] = memory;
        return target;
    }

    // The Agent memory files a memory-changing call names, for the Session panel's Memory group.
    // Read from the call's own arguments (relative to that Agent's memory directory), so a
    // ToolScript subcall records them the same way as a direct call.
    internal static JsonObject? MemoryTarget(ResolvedTool resolved, string agent)
    {
        if (
            resolved.Source != "builtin"
            || resolved.Name
                is not ("write_memory" or "edit_memory" or "delete_memory" or "apply_patch_memory")
        )
            return null;
        // Each file once, under the name the memory tools resolve it to; for a patch, whether the
        // file's last operation deleted it.
        var files = new Dictionary<string, bool>(StringComparer.Ordinal);
        var order = new List<string>();
        void Note(string? name, bool deleted)
        {
            if (name is not { Length: <= 500 })
                return;
            if (!files.ContainsKey(name))
                order.Add(name);
            files[name] = deleted;
        }
        if (resolved.Name == "apply_patch_memory")
        {
            try
            {
                foreach (
                    var operation in WorkspacePatch.Parse(
                        SessionWait.Text(resolved.Args["input"]) ?? ""
                    )
                )
                    Note(
                        MemoryTools.RelativeName(operation.Path, patch: true),
                        operation.Action == "delete"
                    );
            }
            catch (Exception)
            {
                return null;
            }
        }
        else if (SessionWait.Text(resolved.Args["filePath"]) is { } path)
            Note(MemoryTools.RelativeName(path), resolved.Name == "delete_memory");
        var names = order.Take(20).ToArray();
        if (names.Length == 0)
            return null;
        var memory = new JsonObject
        {
            ["agent"] = SessionWait.Text(resolved.Args["agentName"]) ?? agent,
            ["paths"] = new JsonArray(names.Select(name => (JsonNode?)name).ToArray()),
        };
        var deletedNames = names.Where(name => files[name]).ToArray();
        if (deletedNames.Length > 0)
            memory["deletedPaths"] = new JsonArray(
                deletedNames.Select(name => (JsonNode?)name).ToArray()
            );
        return memory;
    }

    internal static JsonObject TargetRecord(ResolvedTool resolved, string? summary)
    {
        var target = new JsonObject
        {
            ["source"] = resolved.Source,
            ["name"] = resolved.Name,
            ["node"] = resolved.ExecutionNode,
        };
        if (resolved.Server is not null)
            target["server"] = resolved.Server;
        if (resolved.InvocationName != resolved.Name)
            target["invocationName"] = resolved.InvocationName;
        if (
            SessionWait.Text(resolved.Args["action"]) is { Length: > 0 and <= 40 } action
            && !action.Contains('\n')
        )
            target["action"] = action;
        if (summary is not null)
            target["summary"] = summary;
        return target;
    }

    /// <summary>Argument preview for activity records, masked before it is shortened.</summary>
    internal static string ActivitySummary(
        SessionManager sessions,
        string name,
        JsonObject args,
        string? sessionId
    ) => ToolArgsPreview(name, sessions.RedactActivity(args, sessionId));

    // The deciding rule of each generic policy layer, named as approval records name them.
    internal static JsonArray RuleRecord(AuthorizationAssessment assessment)
    {
        var result = new JsonArray(
            assessment
                .Layers.Select(layer =>
                    (JsonNode?)
                        new JsonObject
                        {
                            ["layer"] = OperatorCeiling.Label(layer.Layer),
                            ["id"] =
                                SessionWait.Text(layer.Decision.Rule?["id"]) ?? "defaultAction",
                            ["effect"] = AuthorizationDecision.Name(layer.Decision.Effect),
                        }
                )
                .ToArray()
        );

        if (assessment.ApprovalRuleId is { } id)
            result.Add(new JsonObject { ["layer"] = "approval", ["id"] = id, ["effect"] = "allow" });
        return result;
    }

    // Where an exec command runs, so an approver can judge relative commands. Master resolves
    // the directory as the launch will; another Node receives the declared or Session cwd, and
    // null leaves its own default.
    private string? ApprovalWorkingDirectory(ResolvedTool resolved)
    {
        if (resolved is not { Source: "node", Name: "exec" })
            return null;
        var declared = SessionWait.Text(resolved.Args["cwd"]);
        if (resolved.ExecutionNode == "master")
            try
            {
                return ExecFiles.Paths.ExecCwd(declared);
            }
            catch (ArgumentException)
            {
                return declared;
            }
        return declared ?? resolved.Project?.Binding.Cwd ?? (ExecutionNode == resolved.ExecutionNode ? ExecutionCwd : null);
    }

    private ToolApprovalOrigin ApprovalOrigin() =>
        new(
            unattended ? unattendedOrigin
                : Programmatic ? "script"
                : ExternalRuntimeState.IsExternal(hosted.Entry.Snapshot().AuthorityEnvelope)
                    ? "runtime"
                : "turn",
            invocation.Value?.CallId,
            scriptScope.Value?.RunId,
            grantExecution?.Grant.Id ?? invocation.Value?.SkillGrant?.Id,
            grantExecution?.Requester
                ?? (
                    invocation.Value?.SkillGrant is not null ? SkillRunRequester.For(hosted) : null
                ),
            grantExecution?.Grant.RunAs ?? invocation.Value?.SkillGrant?.RunAs
        );

    // While a foreground call waits, the Session's runtime state names the pending approval.
    // Approval wait time does not count toward a ToolScript slice limit.
    private async Task<JsonObject> AwaitApprovalAsync(
        PendingToolApproval pending,
        CancellationToken token
    )
    {
        object? lease = null;
        JsonObject? scriptMarker = null;
        if (!Programmatic && !unattended && FastRun is null)
        {
            var details = ToolRuntime(pending.Resolved);
            details["approval"] = new JsonObject { ["id"] = pending.Id, ["status"] = "pending", ["since"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
            lease = hosted.BeginTool(details, callActivity: false);
            hosted.Entry.Foreground.Progress(null);
        }
        // A nested call of the turn's foreground script: the script's call names the approval.
        else if (!unattended && scriptScope.Value?.RootCallId is { } scriptCallId)
            scriptMarker = hosted.MarkScriptApproval(scriptCallId, pending.Id);
        var started = ToolApprovalWaitMeter.Start();
        try
        {
            if (pending.Resolved.Project is not { } project)
                return await sessions.AwaitToolApprovalAsync(hosted, pending, token);
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, project.Token);
            try { return await sessions.AwaitToolApprovalAsync(hosted, pending, linked.Token); }
            catch (OperationCanceledException) when (project.Token.IsCancellationRequested && !token.IsCancellationRequested)
            {
                throw new InvalidDataException("Editor disconnected during approval. The call was not started.");
            }
        }
        finally
        {
            ToolApprovalWaitMeter.Stop(started);
            if (lease is not null)
                hosted.EndTool(lease, settlingBatch: InTurnBatch);
            if (scriptMarker is not null)
                hosted.ClearScriptApproval(scriptMarker);
        }
    }

    /// <summary>
    /// Waits for every approval requested while preparing a parallel group, so no member
    /// starts before all decisions. Approved members carry their grant into execution.
    /// </summary>
    internal async Task SettleApprovalsAsync(
        TurnToolPreparation?[] preparations,
        CancellationToken token
    )
    {
        async Task<TurnToolPreparation?> Settle(TurnToolPreparation? prepared)
        {
            if (prepared?.Pending is not { } pending)
                return prepared;
            try
            {
                var record = await AwaitApprovalAsync(pending, token);
                var meta = SessionManager.ApprovalMeta(record);
                try
                {
                    return new(
                        null,
                        Grant: SessionManager.ApprovalOutcome(pending, record),
                        Approval: meta
                    );
                }
                catch (ToolAuthorizationDeniedException error)
                {
                    return new(error.ToolError(), Approval: meta);
                }
            }
            catch (OperationCanceledException)
            {
                return new(
                    ToolFailure.Result("Tool call canceled before execution.", "tool_call_cancelled")
                );
            }
            catch (Exception error)
                when (error is InvalidOperationException or IOException or InvalidDataException)
            {
                return new(ToolFailure.Result(error.Message));
            }
        }
        // Every member of the group waits for its approvals, so none starts with the Node
        // descriptor it resolved before that wait.
        var waited = preparations.Any(prepared => prepared?.Pending is not null);
        var settled = await Task.WhenAll(preparations.Select(Settle));
        for (var index = 0; index < settled.Length; index++)
            preparations[index] = settled[index] is { } value
                ? value with
                {
                    Target = preparations[index]?.Target,
                    Project = preparations[index]?.Project,
                    Resolution = waited ? new ToolCallResolution(fresh: true) : value.Resolution,
                    PreparationTime = preparations[index]?.PreparationTime ?? TimeSpan.Zero,
                }
                : null;
    }

    private readonly System.Collections.Concurrent.ConcurrentQueue<string> explicitWaitIds = [];
    private readonly System.Collections.Concurrent.ConcurrentQueue<string> handoffTargets = [];
    internal SessionOwner Hosted => hosted;

    // A call whose result the model reads in a turn: not a timer or webhook run, and not a
    // ToolScript run that detached from its turn.
    internal bool Attended => !unattended && !ScriptDetached;
    // An attended script can issue a terminal subcall that was not visible in the model batch.
    internal bool EndingRequested => Volatile.Read(ref finishPending) != 0
        || explicitWaitIds.Count > 0 || handoffTargets.Count > 0;
    internal MainBrowserTools Browser => sessions.Browser;
    internal SessionManager Manager => sessions;
    private readonly AsyncLocal<TurnToolInvocation?> invocation = new();

    internal sealed record BatchPlacement(string Node, string? Cwd, ParallelScriptPlacement? Script = null);

    private (string Node, string? Cwd) Placement => FastRun?.Placement ?? sessions.ExecutionPlacement(hosted);

    private WorkspaceTools CallWorkspace(string? cwd, string node) =>
        sessions.IdentityWorkspace(hosted, cwd, node, useLiveCwd: FastRun is null && (batchPlacement.Value is null || ScriptDetached));

    internal string ExecutionNode =>
        invocation.Value?.Node ?? batchPlacement.Value?.Node ?? sessions.CurrentNode(hosted);
    internal string? ExecutionCwd =>
        invocation.Value is { } active ? active.Cwd
        : batchPlacement.Value is { } captured ? captured.Cwd
        : Placement.Cwd;

    private readonly AsyncLocal<BatchPlacement?> batchPlacement = new();

    internal Action<JsonNode?>? RemoteResultMetadata(ResolvedTool resolved)
    {
        var active = invocation.Value;
        if (active is null)
            return null;
        var nodeId = resolved.ExecutionNode;
        if (resolved.Name == "exec")
            return raw =>
                active.ExecPlacement = RemoteExecPlacement(
                    resolved,
                    ExecPlacement.Parse((raw as JsonObject)?[ExecPlacement.Field])
                );
        if (resolved.Name is not ("read" or "write" or "edit"))
            return null;
        return raw =>
        {
            if (
                raw is not JsonObject value
                || value["__foxwarmResolvedToolPaths"] is not JsonArray paths
                || paths.Count is < 1 or > 100
            )
                return;
            var captured = new JsonArray();
            foreach (var item in paths)
            {
                if (
                    item is not JsonObject path
                    || SessionWait.Text(path["raw"]) is not string original
                    || SessionWait.Text(path["resolved"]) is not string remotePath
                    || !NodePathText.IsAbsolute(remotePath)
                    || remotePath.Contains('\0')
                    || remotePath.Length > 4096
                )
                    return;
                captured.Add(
                    new JsonObject
                    {
                        ["raw"] = original,
                        ["resolved"] = remotePath,
                        ["nodeId"] = nodeId,
                    }
                );
            }
            // Display-only evidence in the captured remote namespace, never Main path/control authority.
            active.ResolvedPaths = captured;
        };
    }

    // Main records the Node and the Session cwd it forwarded; only a peer report proves the rest.
    private JsonObject RemoteExecPlacement(ResolvedTool resolved, JsonObject? reported)
    {
        var placement = reported ?? new JsonObject { ["cwdSource"] = "unknown" };
        placement["nodeId"] = resolved.ExecutionNode;
        if (ExecutionNode == resolved.ExecutionNode && ExecutionCwd is string forwarded)
            placement["sessionCwd"] = forwarded;
        return placement;
    }

    // Transports without a result-metadata callback (Shell HTTP) still record their Node.
    internal void SettleRemoteExec(ResolvedTool resolved)
    {
        if (invocation.Value is { ExecPlacement: null } current)
            current.ExecPlacement = RemoteExecPlacement(resolved, null);
    }

    /// <summary>
    /// The Session's current Node and cwd as later calls will use them, as presented: a
    /// runtime without a master Node reports its unset default as no Node (null).
    /// </summary>
    internal (string? Node, string? Cwd) SessionPlacement
    {
        get
        {
            var (node, cwd) = Placement;
            return (SessionManager.PresentedNode(node, sessions.Capabilities.MasterNode), cwd);
        }
    }

    internal bool ToolScriptExecution => invocation.Value?.ToolScriptSubCalls is not null;
    internal string CurrentCallId => invocation.Value?.CallId ?? "";
    private WorkspaceTools ExecFiles =>
        invocation.Value?.ExecFiles ?? CallWorkspace(ExecutionCwd, ExecutionNode);

    internal BatchPlacement CapturePlacement()
    {
        var placement = Placement;
        return new(placement.Node, placement.Cwd);
    }

    internal IDisposable UseBatchPlacement(BatchPlacement placement)
    {
        var previous = batchPlacement.Value;
        batchPlacement.Value = placement;
        return new BatchPlacementScope(() => batchPlacement.Value = previous);
    }

    private sealed class BatchPlacementScope(Action restore) : IDisposable
    {
        public void Dispose() => restore();
    }

    private ToolScriptSourcePlacement? ScriptSource(ResolvedTool resolved)
    {
        if (ToolRegistry.ToolScriptSourceNode(resolved.Args, ExecutionNode) is not { } source)
            return null;
        var cwd = source == "master" || source == ExecutionNode ? ExecutionCwd : null;
        return new(source, cwd, sessions.IdentityWorkspace(hosted, cwd, "master", useLiveCwd: false));
    }

    internal async Task<TurnToolPreparation?> PrepareBatchCallAsync(
        JsonObject call,
        CancellationToken token
    )
    {
        JsonObject? target = null;
        // Preparation starts the call: its Node discovery is the one the execution reuses, unless
        // the call waits first (see SettleApprovalsAsync and the turn host).
        var resolution = new ToolCallResolution();
        using var calling = NodeProviderRegistry.EnterToolCall(resolution);
        var preparing = System.Diagnostics.Stopwatch.GetTimestamp();
        TimeSpan Preparation() => System.Diagnostics.Stopwatch.GetElapsedTime(preparing);
        try
        {
            var args =
                call["args"] as JsonObject
                ?? throw new InvalidDataException("Tool arguments must be an object.");
            var name = SessionWait.Text(call["name"]) ?? "";
            if (name == "call_tool")
                throw new InvalidDataException(ToolRegistry.UnknownTool(name));
            var resolved = await registry.ResolveAsync(
                name,
                args,
                ExecutionNode,
                token,
                hosted
            );
            FastRun?.RequireAllowed(resolved);
            target = TargetRecord(resolved);
            try
            {
                await AuthorizeAsync(resolved, token, target);
                return new(null, Resolution: resolution, PreparationTime: Preparation(), Project: resolved.Project);
            }
            catch (ToolApprovalRequiredException required)
            {
                // Requested now, decided together before any member of the group starts.
                return new(
                    null,
                    Pending: await sessions.BeginToolApprovalAsync(
                        hosted,
                        required,
                        new("turn", SessionWait.Text(call["id"]), null),
                        unattended,
                        ApprovalWorkingDirectory(resolved)
                    ),
                    Target: target,
                    Project: resolved.Project,
                    PreparationTime: Preparation()
                );
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            return new(
                ToolFailure.Result("Tool call canceled before execution.", "tool_call_cancelled")
            );
        }
        catch (ToolAuthorizationUnavailableException error)
        {
            Interlocked.Exchange(ref policyUnavailable, 1);
            return new(
                ToolFailure.Result(error.Message, ToolAuthorizationUnavailableException.Code),
                true
            );
        }
        catch (ToolAuthorizationDeniedException error)
        {
            return new(error.ToolError(), Target: target);
        }
        catch (Exception error)
            when (error
                    is InvalidDataException
                        or InvalidOperationException
                        or IOException
                        or ArgumentException
                        or NotSupportedException
                        or UnauthorizedAccessException
                        or System.Text.Json.JsonException
                        or TimeoutException
                        or System.ComponentModel.Win32Exception
            )
        {
            return new(
                ToolFailure.Result(error.Message),
                Target: target
            );
        }
    }

    // An approved call that ends without dispatch did not run: its record must not stay approved.
    private Task<JsonObject?> AbandonApprovalAsync(
        ToolApprovalGrant grant,
        CancellationToken token
    ) =>
        sessions.AbandonApprovedToolAsync(
            hosted,
            grant.ApprovalId,
            !token.IsCancellationRequested ? "notStarted"
                : hosted.Registry.Runner.Closing && !hosted.Entry.WithState(state => state.Stopping)
                    ? "shutdown"
                : "stop"
        );

    /// <summary>Settles a prepared approval whose group member is skipped before start.</summary>
    internal async Task<TurnToolExecution> SkippedPrepared(
        TurnToolExecution skipped,
        TurnToolPreparation? prepared,
        CancellationToken token
    ) =>
        prepared?.Grant is { } grant
            ? skipped with
            {
                Approval = await AbandonApprovalAsync(grant, token) ?? prepared.Approval,
                Target = prepared.Target,
            }
            : skipped;

    internal TurnToolExecution PreparedFailure(TurnToolPreparation prepared)
    {
        if (prepared.PolicyUnavailable)
            Interlocked.Exchange(ref policyUnavailable, 1);
        return new(
            (JsonObject)prepared.Response!.DeepClone(),
            Approval: (JsonObject?)prepared.Approval?.DeepClone(),
            Target: (JsonObject?)prepared.Target?.DeepClone()
        );
    }

    internal async Task<TurnToolExecution> ExecuteAttributedAsync(
        JsonObject call,
        CancellationToken token,
        int? index = null,
        int? total = null,
        string? scriptDelivery = null,
        TurnToolPreparation? approved = null,
        string? command = null,
        ToolCallResolution? resolution = null
    )
    {
        var started = System.Diagnostics.Stopwatch.GetTimestamp();
        var traces = hosted.Registry.Traces;
        var batch = ScriptDetached ? null : traceBatch;
        using var span = traces?.StartTool(hosted.Id, call);
        FoxwarmTraces.SetJournal(span, batch?.JournalRequestId, batch?.JournalAttempt);
        try
        {
            // Nested calls and prepared calls reuse the provider descriptors resolved for this call.
            using var calling = NodeProviderRegistry.EnterToolCall(
                resolution ?? approved?.Resolution ?? new()
            );
            await sessions.WaitForIdentityMutationAsync(hosted.Id, token);
            hosted.Entry.RequireIdentityAuthority();
            var previous = invocation.Value;
            var script = Programmatic ? batchPlacement.Value?.Script : null;
            var placement = script?.Current ?? Placement;
            var captured =
                (!Programmatic ? batchPlacement.Value : null)
                ?? new BatchPlacement(placement.Node, placement.Cwd);
            var current = new TurnToolInvocation(SessionWait.Text(call["id"]) ?? "")
            {
                Files = workspace is WorkspaceTools ? CallWorkspace(captured.Cwd, captured.Node) : null,
                Node = captured.Node,
                Cwd = captured.Cwd,
                Index = index,
                Total = total,
                // Only a model batch call has a committed anchor; a script subcall inherits its parent's ID.
                AnchorSeq = index is null ? null : foregroundBatch,
                InheritedDelivery = scriptDelivery,
                Approval = (JsonObject?)approved?.Approval?.DeepClone(),
                Command = command,
                Started = started,
                Prepared = approved?.PreparationTime ?? TimeSpan.Zero,
                PreparedProject = approved?.Project,
            };
            invocation.Value = current;
            using var approvalWait = ToolApprovalWaitMeter.Enter(current.ApprovalWait);
            // Each invocation gets its own approval scope; nested calls never inherit a grant.
            var scope = new ToolApprovalScope(hosted) { Placement = (captured.Node, captured.Cwd), ScriptPlacement = script };
            if (approved?.Grant is { } prepared)
                scope.Add(prepared);
            using var approvalScope = ToolApprovalScope.Enter(scope);
            try
            {
                JsonNode? response;
                try
                {
                    response = await ExecuteCoreAsync(call, token, span, scope);
                }
                catch when (scope is { Grant: not null, Dispatched: false })
                {
                    foreach (var grant in scope.Grants)
                        await AbandonApprovalAsync(grant, token);
                    throw;
                }
                if (scope is { Grant: not null, Dispatched: false })
                    foreach (var grant in scope.Grants)
                        current.Approval = await AbandonApprovalAsync(grant, token) ?? current.Approval;
                if (!unattended && !Programmatic && current.Receipt is not null)
                    turnReceipts.Enqueue(current.Receipt);
                // The target survives both direct and nested calls. Keep the runner identity
                // in administrator-only audit metadata, separate from the returned value.
                if (
                    current.SkillGrant is { } skillGrant
                    && current.Target is { } target
                    && response is JsonObject outcome
                    && SessionWait.Text(outcome["runId"]) is { } runId
                )
                    target["__meta"] = new JsonObject
                    {
                        ["skillRunGrant"] = new JsonObject
                        {
                            ["grantId"] = skillGrant.Id,
                            ["requester"] = SkillRunRequester.For(hosted).ToJson(),
                            ["runAs"] = skillGrant.RunAs,
                            ["runId"] = runId,
                        },
                    };
                var result = new TurnToolExecution(
                    response,
                    current.Timing,
                    (response as JsonObject)?["error"] is null ? current.ResolvedPaths : null,
                    current.DeferredCwd,
                    current.ToolScriptSubCalls,
                    current.Receipt,
                    current.SessionMessages,
                    current.DeferredCwdNode,
                    current.ExecPlacement,
                    current.Approval,
                    current.Target,
                    current.InitializesCwd,
                    current.Resolved is { Project: null } resolved ? resolved.ExecutionNode : "master",
                    current.SavedOutput
                );
                if (current.Resolved is { Source: "node", Name: "write" or "edit" }
                    && result.ResolvedPaths is { Count: > 0 } written)
                    await sessions.BriefFilesChangedAsync(hosted.Agent, written);
                traces?.CompleteTool(
                    span,
                    result,
                    current.Timing is not null,
                    captureResult: grantExecution is null
                        && current.SkillGrant is null
                        && !ScriptDetached
                        && batch?.UsedTextRedaction != true
                );
                return result;
            }
            finally
            {
                invocation.Value = previous;
            }
        }
        catch (Exception error)
        {
            FoxwarmTraces.End(
                span,
                error is OperationCanceledException or SessionTurnShutdownException
                    ? "cancelled"
                    : "failed",
                error.GetType().Name
            );
            throw;
        }
    }

    internal void RecordAuthorizedArguments(Activity? span, ResolvedTool resolved)
    {
        var traces = hosted.Registry.Traces;
        if (
            span is null
            || traces?.CaptureArguments != true
            // The runner has restored inputs but no access to the requester's wire batch.
            || grantExecution is not null
            || ScriptDetached
            || IsCtlFrontEnd(resolved)
        )
            return;
        // A script can embed unapproved calls and credentials in either source or input data.
        if (
            resolved.Source == "builtin"
            && resolved.Name
                is "run_script"
                    or "start_toolscript_run"
                    or "continue_script"
                    or "run_skill"
        )
            return;
        var args = resolved.Args;
        if (traceBatch?.UsedTextRedaction == true)
        {
            // Resolved wrapper/dynamic arguments may have been restored. Only the direct
            // provider proposal can supply a safe representation of a redacting leaf's call.
            if (
                Programmatic
                || resolved.InvocationName != resolved.Name
                || traceBatch.TraceWireResult?.AssistantMessage?["parts"] is not JsonArray parts
                || parts.Count > 256
            )
                return;
            var id = invocation.Value?.CallId;
            var calls = parts
                .OfType<JsonObject>()
                .Select(part => part["functionCall"] as JsonObject)
                .Where(call =>
                    call is not null
                    && SessionWait.Text(call["id"]) == id
                    && SessionWait.Text(call["name"]) == resolved.Name
                )
                .Take(2)
                .ToArray();
            if (calls.Length != 1 || calls[0]!["args"] is not JsonObject wire)
                return;
            args = wire;
        }
        traces.RecordArguments(
            span,
            args,
            resolved.Source == "builtin" && resolved.Name == "add_secret",
            sessions.Secrets
        );
    }

    private string? AuthorizedCaption(ResolvedTool resolved)
    {
        if (wireParts is null)
            return ToolActivity.CaptionSummary(resolved.Name, resolved.Args);
        // A wrapper can resolve to a different tool, and its arguments may already
        // contain restored values. Read only the original call's stated summary.
        foreach (var part in wireParts.OfType<JsonObject>())
            if (part["functionCall"] is JsonObject call && SessionWait.Text(call["id"]) == CurrentCallId
                && call["args"] is JsonObject args)
                return ToolActivity.CaptionSummary(SessionWait.Text(call["name"]), args);
        return null;
    }

    internal void TraceUnstarted(JsonObject call, TurnToolExecution result)
    {
        var traces = hosted.Registry.Traces;
        using var span = traces?.StartTool(hosted.Id, call);
        FoxwarmTraces.SetJournal(span, traceBatch?.JournalRequestId, traceBatch?.JournalAttempt);
        traces?.CompleteTool(span, result, started: false);
    }

    internal void BeginBatch(JsonObject canonicalAssistant, ChatResult? result = null)
    {
        foregroundBatch = CompactCandidateBuilder.Number(canonicalAssistant["__meta"]?["seq"]);
        traceBatch = hosted.Registry.Traces is null ? null : result;
        wireParts = result?.UsedTextRedaction == true ? result.WireAssistant?["parts"] as JsonArray ?? [] : null;
        wireArgumentValues = result?.WireArgumentValues;
        BatchCompacted = false;
    }

    internal void RememberCall(JsonObject call, JsonObject? response)
    {
        if (call.ContainsKey("argsParseError") || SessionWait.Text(call["id"]) is not { } id
            || SessionWait.Text(call["name"]) is not { } name)
            return;
        var proposal = call;
        if (wireParts is not null)
        {
            var matches = wireParts.OfType<JsonObject>()
                .Select(part => part["functionCall"] as JsonObject)
                .Where(c => SessionWait.Text(c?["id"]) == id && SessionWait.Text(c?["name"]) == name)
                .Take(2).ToArray();
            if (matches.Length != 1)
                return;
            proposal = matches[0]!;
        }
        if (proposal["args"] is JsonObject args)
        {
            var safe = sessions.RedactActivity(args, hosted.Id);
            safe.Remove("__confirm");
            hosted.PreviousCalls.Remember(id, name, safe, response, wireArgumentValues);
        }
    }

    internal async Task EndBatchAsync()
    {
        var sequence = foregroundBatch;
        foregroundBatch = null;
        traceBatch = null;
        wireParts = null;
        wireArgumentValues = null;
        if (sequence is long seq)
            await hosted.Compactor.DiscardUnpairedInContextAsync(seq);
    }

    public void BeginTurn()
    {
        hosted.BeginLogicalTurn();
        Volatile.Write(ref policyUnavailable, 0);
        Interlocked.Exchange(ref finishPending, 0);
        explicitWaitIds.Clear();
        handoffTargets.Clear();
        turnReceipts.Clear();
    }

    internal IReadOnlyList<TurnToolReceipt> ConsumeReceipts()
    {
        var receipts = turnReceipts.ToArray();
        turnReceipts.Clear();
        return receipts;
    }

    public bool ConsumeFinishAfterBatch() => Interlocked.Exchange(ref finishPending, 0) == 1;

    public async Task<TurnBatchEnding> CompleteBatchAsync(JsonObject toolMessage, bool stopping)
    {
        var errors = toolMessage["parts"]!
            .AsArray()
            .Any(part =>
                (part?["functionResponse"]?["response"] as JsonObject)?["error"] is not null
            );
        var explicitStop = explicitWaitIds.Count > 0;
        if (errors || stopping)
            foreach (var id in explicitWaitIds)
                await hosted.Entry.SaveLane.ClearWaitAsync(id);
        explicitWaitIds.Clear();
        var finish = ConsumeFinishAfterBatch();
        var handoff = handoffTargets.Count > 0;
        if (PolicyUnavailable)
        {
            handoffTargets.Clear();
            throw new ToolAuthorizationUnavailableException();
        }
        if (!errors && !stopping && handoff && hosted.WaitSnapshot() is null)
            await sessions.StartHandoffWaitAsync(hosted, handoffTargets.ToArray());
        handoffTargets.Clear();
        var ending =
            errors ? TurnBatchEnding.Continue
            : finish ? TurnBatchEnding.Finished
            : !stopping && (handoff || explicitStop) ? TurnBatchEnding.Suspended
            : TurnBatchEnding.Continue;
        if (
            foregroundBatch is not null
            && hosted.Compactor.PairInContextSubmission(toolMessage)
            && ending != TurnBatchEnding.Continue
            && !stopping
        )
            BatchCompacted = await hosted.Compactor.SafePointAsync() == true;
        return ending;
    }

    public async Task<JsonNode?> ExecuteAsync(
        JsonObject functionCall,
        CancellationToken cancellationToken
    ) => (await ExecuteAttributedAsync(functionCall, cancellationToken)).Response;

    private JsonObject ToolRuntime(ResolvedTool resolved)
    {
        var current = invocation.Value;
        var result = new JsonObject
        {
            ["id"] = current?.CallId,
            // Shown in statuses. The target may not exist, so its name is the model's text.
            ["name"] = sessions.RedactActivity(resolved.Name, hosted.Id),
            ["source"] = resolved.Source,
            ["index"] = current?.Index,
            ["total"] = current?.Total,
            ["executionNode"] = resolved.ExecutionNode,
            ["argsPreview"] = ToolArgsPreview(resolved.Name, resolved.Args),
            ["startedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        };
        if (resolved.Name != resolved.InvocationName)
            result["invocationName"] = resolved.InvocationName;
        // The ctl command models know this builtin by, for a status that names the running tool.
        if (
            resolved is { InvocationName: "ctl", Source: "builtin" }
            && CtlParser.CommandFor(resolved.Name, resolved.Args)?.Path is { } command
        )
            result["command"] = command;
        if (resolved.Server is not null)
            result["server"] = resolved.Server;
        if (
            resolved.Source == "builtin"
            && resolved.Name == "node"
            && SessionWait.Text(resolved.Args["action"]) is { } action
        )
            result["action"] = SessionOwner.Bound(action, 64);
        if (
            resolved.Source == "node"
            && resolved.Name == "read"
            && SessionWait.Text(resolved.Args["filePath"]) is { } file
        )
            result["target"] = SessionOwner.Bound(file.Split(['/', '\\']).Last(), 160);
        return result;
    }

    internal void BroadcastVerboseToolStart(JsonObject call)
    {
        if (
            Programmatic
            || unattended
            || !hosted.Entry.WithState(state =>
                SessionCatalog.Flag(state.AuthorityEnvelope["verbose"])
            )
        )
            return;
        var name = SessionWait.Text(call["name"]) ?? "";
        var raw = SessionWait.Text(call["argsParseError"]) is { Length: > 0 }
            ? SessionWait.Text(call["rawArgsText"])
            : null;
        var args = call["args"] as JsonObject ?? new JsonObject();
        // ctl and call_tool calls are named like their timeline tag (a ctl command's path) and
        // previewed with the arguments of the capability they resolve to.
        var label = raw is null ? ToolActivity.ProgressName(name, args) : name;
        if (raw is null)
            (name, args) = ToolActivity.Target(name, args);
        sessions.BroadcastTransientText(hosted, $"🛠 *[{label}]*: `{ToolArgsPreview(name, args, raw)}`");
    }

    internal static string ToolArgsPreview(string name, JsonObject args, string? rawArgsText = null)
    {
        static string Text(JsonNode? value) =>
            SessionWait.Text(value) ?? (value is null ? "null" : EcmaJson.Stringify(value));
        var preview =
            rawArgsText
            ?? (
                name switch
                {
                    "exec" or "run_script" or "call_tool" or "ctl" => ToolActivity.Summary(
                        name,
                        args
                    ),
                    "edit" when args.ContainsKey("apply_patch") => Text(args["apply_patch"]),
                    "edit" or "write" or "edit_memory" or "write_memory" or "delete_memory" => Text(
                        args["filePath"]
                    ),
                    "apply_patch" or "apply_patch_memory" => SessionWait.Text(args["input"]) ?? "",
                    // Never the value: it is not a known secret until the call has stored it.
                    "add_secret" => Text(args["name"]),
                    "read" or "read_memory" => (SessionWait.Text(args["filePath"]) ?? "")
                        + (
                            SessionWait.Number(args["startLine"]) is > 0
                                ? $" (lines {Text(args["startLine"])}-{Text(args["endLine"])})"
                                : ""
                        ),
                    _ => ToolResponseFormatting.FormatArguments(args, singleLine: true),
                }
            );
        return preview.Length > 200 ? preview[..197] + "..." : preview;
    }

    private async Task<JsonNode?> ExecuteCoreAsync(
        JsonObject functionCall,
        CancellationToken cancellationToken,
        Activity? span,
        ToolApprovalScope scope
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            if (!unattended)
                hosted.Registry.Runner.AssertCanContinue();
            var name = SessionWait.Text(functionCall["name"]) ?? "";
            var args =
                functionCall["args"] as JsonObject
                ?? throw new InvalidDataException("Tool arguments must be an object.");
            // call_tool is ToolScript's host function, not a model tool.
            if (name == "call_tool" && !Programmatic)
                throw new InvalidDataException(ToolRegistry.UnknownTool("call_tool"));
            var compactCall = CompactSubmissionCall(functionCall);
            if (invocation.Value is { } compactInvocation)
                compactInvocation.CompactCall = compactCall;
            var resolved = await registry.ResolveAsync(
                name,
                args,
                ExecutionNode,
                cancellationToken,
                hosted
            );
            if (invocation.Value?.PreparedProject is { } project && !ReferenceEquals(project, resolved.Project))
                throw new InvalidDataException("Editor workspace changed. The command was not started.");
            // A ToolScript ctl command runs as its concrete capability; it keeps the command
            // it came from for display and denial attribution.
            if (
                name == "call_tool"
                && resolved.Command is null
                && invocation.Value?.Command is { } command
            )
                resolved = resolved with { Command = command };
            if (DispatchGate is { } dispatchGate && !dispatchGate.Admits(resolved))
                return ToolFailure.Result(dispatchGate.Refusal, dispatchGate.Code);
            FastRun?.RequireAllowed(resolved);
            if (resolved is { Source: "builtin", Name: "create_child_session" }
                && resolved.Args.ContainsKey("newAgent") && scope.CreatedChildAgent is null)
                return await CreateChildWithAgentAsync(functionCall, resolved, cancellationToken, span, scope);
            if (invocation.Value is { } targeted)
                targeted.Target = TargetRecord(resolved);
            FoxwarmTraces.SetToolTarget(
                span,
                resolved.Source,
                resolved.Name,
                resolved.ExecutionNode
            );
            if (
                resolved.Name is "run_script" or "start_toolscript_run"
                && invocation.Value is { } scriptCall
            )
            {
                scriptCall.ScriptSource = ScriptSource(resolved);
            }
            while (true)
            {
                await sessions.WaitForIdentityMutationAsync(hosted.Id, cancellationToken);
                hosted.Entry.RequireIdentityAuthority();
                var identity = hosted.Id;
                if (invocation.Value is { } current && workspace is WorkspaceTools)
                {
                    current.Files = CallWorkspace(current.Cwd, current.Node);
                    current.ExecFiles = CallWorkspace(current.Cwd, current.Node);
                    current.AgentFolderFiles = sessions.AgentFolderWorkspace(hosted);
                }
                // The invocation's file tools, the Agent folder's included, carry its controls.
                foreach (var files in new[] { invocation.Value?.Files, invocation.Value?.AgentFolderFiles })
                {
                    if (files is null)
                        continue;
                    files.Programmatic = Programmatic;
                    files.ScriptBudget = ScriptBudget;
                    files.ResolvedPaths = paths =>
                        invocation.Value!.ResolvedPaths = (JsonArray)paths.DeepClone();
                }
                if (invocation.Value is { } authorized)
                    authorized.Resolved = resolved;
                if (
                    resolved is { Source: "builtin", Name: "run_skill" }
                    && resolved.Args.ContainsKey("grant")
                )
                {
                    var grant = await sessions.RequireSkillRunGrantAsync(
                        hosted,
                        resolved.Args,
                        cancellationToken
                    );
                    if (invocation.Value is { } grantCall)
                        grantCall.SkillGrant = grant;
                }
                await AuthorizeAsync(resolved, cancellationToken, invocation.Value?.Target);
                if (identity == hosted.Id)
                    break;
            }
            cancellationToken.ThrowIfCancellationRequested();
            if (!unattended)
                hosted.Registry.Runner.AssertCanContinue();
            if (grantExecution is not null)
                await grantExecution.RequireAsync(cancellationToken);
            // A user correction may have arrived while resolving the Node or awaiting approval.
            FastRun?.RequireAllowed(resolved);
            BroadcastVerboseToolStart(functionCall);
            // Connection exec may still wait for a credential. Its dispatch point is the
            // Provider handoff, after renewal and the final cancellation checks.
            scope.Dispatched = scope.Connection is null;
            span?.SetTag("foxwarm.tool.started", true);
            var caption = AuthorizedCaption(resolved);
            var runtimeLease =
                Programmatic || unattended || FastRun is not null
                    ? null
                    : hosted.BeginTool(ToolRuntime(resolved), summarized: caption is not null);
            if (runtimeLease is not null && caption is { } summary)
                hosted.Entry.Foreground.Progress(summary, fromWire: wireParts is not null);
            var overviewTool = sessions.Overview.ToolStarted(hosted, resolved, Programmatic);
            JsonNode? overviewResult = null;
            // A dispatch that throws ends in an error result too.
            var failed = true;
            try
            {
                var result = await registry.ExecuteAsync(resolved, this, cancellationToken, span);
                overviewResult = result;
                failed = (result as JsonObject)?["error"] is not null;
                // The approver's note reaches the model beside the result; native ToolScript
                // values are never altered.
                if (
                    !Programmatic
                    && invocation.Value?.SkillGrant is null
                    && ToolApprovalScope.Current?.Grants is { } grants
                    && string.Join(
                        "\n",
                        grants.Select(grant => grant.Note).OfType<string>()
                    ) is { Length: > 0 } note
                    && result is JsonObject value
                )
                    value["approvalNote"] = note;
                return result;
            }
            finally
            {
                if (invocation.Value is { } current)
                    current.Timing = current.RecordTiming();
                if (runtimeLease is not null)
                    hosted.EndTool(
                        runtimeLease,
                        settlingBatch: InTurnBatch,
                        SessionOwner.ToolCallOutcome(
                            failed,
                            invocation.Value?.Timing,
                            invocation.Value?.ExecPlacement
                        )
                    );
                sessions.Overview.ToolEnded(overviewTool, overviewResult);
            }
        }
        catch (TaskError error)
        {
            return ToolFailure.Result(error.Message, error.Code);
        }
        catch (ToolAuthorizationUnavailableException error)
        {
            Interlocked.Exchange(ref policyUnavailable, 1);
            return ToolFailure.Result(error.Message, ToolAuthorizationUnavailableException.Code);
        }
        catch (ToolApprovalRequiredException) when (DispatchGate is { } dispatchGate)
        {
            // Background work never asks a person; an asking call fails closed.
            return ToolFailure.Result(dispatchGate.Refusal, dispatchGate.Code);
        }
        catch (ToolAuthorizationDeniedException error)
        {
            if (Programmatic)
                throw;
            return error.ToolError();
        }
        catch (ArgumentException error)
        {
            if (Programmatic)
                throw;
            return ToolFailure.Result(error.Message);
        }
        catch (UnauthorizedAccessException error)
        {
            if (Programmatic)
                throw;
            return ToolFailure.Result(error.Message);
        }
        catch (OperationCanceledException error)
            when (cancellationToken.IsCancellationRequested || error is SessionTurnShutdownException
            )
        {
            var source =
                hosted.Registry.Runner.Closing && !hosted.Entry.WithState(state => state.Stopping)
                    ? "process shutdown"
                    : hosted.Entry.ToolCancellationSource;
            return ToolFailure.Result(
                scope.Dispatched
                    ? $"Tool request canceled by {source} after dispatch. Started effects may have occurred and were not reversed."
                    : $"Tool call was not started because {source} cancelled it; it was not executed.",
                "tool_call_cancelled"
            );
        }
        catch (Exception error)
            when (error
                    is InvalidDataException
                        or InvalidOperationException
                        or IOException
                        or System.Text.Json.JsonException
                        or NotSupportedException
                        or TimeoutException
                        or System.ComponentModel.Win32Exception
            )
        {
            if (Programmatic)
                throw;
            return ToolFailure.Result(error.Message);
        }
    }

    private async Task<JsonObject> ExecuteTaskAsync(JsonObject args, CancellationToken token)
    {
        // Turn control for the caller, like send_to_session's; the Task store never sees it.
        var endTurn = false;
        if (args.ContainsKey("currentSessionTurnAction"))
        {
            endTurn = SessionWait.Text(args["currentSessionTurnAction"]) switch
            {
                "continue" => false,
                "end_turn" => true,
                _ => throw new InvalidDataException(
                    "currentSessionTurnAction must be continue or end_turn."
                ),
            };
            args = (JsonObject)args.DeepClone();
            args.Remove("currentSessionTurnAction");
        }
        sessions.SetDeliverySeq(hosted, invocation.Value?.DeliverySeq(script: false));
        var (response, completionTarget) = await Manager
            .Tasks.ExecuteForToolWithReceiptAsync(Hosted, args, RecordDelivery)
            .ConfigureAwait(false);
        var action = SessionWait.Text(args["action"]);
        var visible =
            action is "create" or "claim" or "assign" or "update" or "complete" or "cancel"
            && response["task"] is JsonObject taskResult
                ? new JsonObject
                {
                    ["taskId"] = SessionWait.Text(taskResult["id"]),
                    ["status"] = SessionWait.Text(taskResult["status"]),
                    ["ownerSessionId"] = taskResult["ownerSessionId"]?.DeepClone(),
                }
                : response;
        if (response["sentNotifications"] is JsonNode sent)
            visible["sentNotifications"] = sent.DeepClone();
        if (response["warning"] is JsonNode warning)
            visible["warning"] = warning.DeepClone();
        if (
            SessionWait.Text(args["action"]) == "complete"
            && response["task"] is JsonObject task
            && SessionWait.Text(task["attachedSessionId"]) == Hosted.Id
        )
        {
            invocation.Value!.Receipt = new TurnToolReceipt(
                null,
                SessionWait.Text(task["id"]),
                Hosted.Id
            );
        }
        else if (completionTarget is not null)
            invocation.Value!.Receipt = new TurnToolReceipt(completionTarget, null, null);
        if (endTurn && !unattended && !ScriptDetached)
            Interlocked.Exchange(ref finishPending, 1);
        return visible;
    }

    private async Task<JsonObject> ExecuteExecAsync(JsonObject args, CancellationToken token)
    {
        await hosted.Entry.SaveLane.SaveStrictAsync();
        string? initial = null;
        string? observed = null;
        var response = await hosted.Executor.ExecuteAsync(
            hosted.Id,
            args,
            token,
            paths: ExecFiles.Paths,
            observeCwd: (start, end) =>
            {
                initial = start;
                observed = end;
            },
            programmatic: ScriptBudget,
            cancellationSource: () => hosted.Entry.ToolCancellationSource,
            observePlacement: ObservePlacement,
            beforeLaunch: () =>
            {
                hosted.Entry.RequireIdentityAuthority();
                if (!unattended)
                    hosted.Registry.Runner.AssertCanContinue();
            }
        );
        if (observed is null)
            return response;
        if (!Programmatic && batchPlacement.Value is not null)
        {
            // Explicit cwd can move the Session even when the shell itself never cd'd.
            var before = args.ContainsKey("cwd") ? ExecFiles.Paths.ExecCwd(null) : initial;
            DeferCwd(observed, before);
            return response;
        }
        return observed == initial ? response : await ApplyCwdAsync(response, observed);
    }

    internal async Task<JsonObject> ExecuteProviderExecAsync(
        ResolvedTool resolved,
        CancellationToken token
    )
    {
        var backend = await registry.Providers!.AdmitExecAsync(
            resolved.ExecutionNode,
            token,
            environment: resolved.Args.ContainsKey("secretEnv") || resolved.Args.ContainsKey("connection")
        );
        var sessionCwd = ExecutionNode == resolved.ExecutionNode ? ExecutionCwd : null;
        string? initial = null;
        string? observed = null;
        var response = await hosted.Executor.ExecuteAsync(
            hosted.Id,
            resolved.Args,
            token,
            observeCwd: (start, end) => (initial, observed) = (start, end),
            programmatic: ScriptBudget,
            cancellationSource: () => hosted.Entry.ToolCancellationSource,
            observePlacement: ObservePlacement,
            backend: backend,
            connectionEnvironment: resolved.Args.ContainsKey("connection")
                ? (cwd, ct) => ConnectionTools.EnvironmentAsync(sessions, hosted, resolved, cwd, ct)
                : null,
            providerCwd: sessionCwd,
            beforeLaunch: () =>
            {
                hosted.Entry.RequireIdentityAuthority();
                if (!unattended)
                    hosted.Registry.Runner.AssertCanContinue();
            },
            hardCancellation: hosted.Entry.IdentityLossToken
        );
        if (observed is null)
            return response;
        if (!Programmatic && batchPlacement.Value is not null)
        {
            var before = resolved.Args.ContainsKey("cwd")
                ? sessionCwd ?? registry.Providers.DefaultCwd(resolved.ExecutionNode) : initial;
            DeferCwd(observed, before, resolved.ExecutionNode);
            return response;
        }
        return await ApplyCwdAsync(response, observed, resolved.ExecutionNode);
    }

    private void DeferCwd(string observed, string? before, string? providerNode = null)
    {
        if (invocation.Value is not { } current || observed == before && current.Cwd is not null)
            return;
        current.DeferredCwd = observed;
        current.DeferredCwdNode = providerNode;
        current.InitializesCwd = observed == before;
    }

    private void ObservePlacement(JsonObject placement)
    {
        if (invocation.Value is { } current)
            current.ExecPlacement = placement;
    }

    internal Task PublishScriptPlacementAsync(ParallelScriptPlacement script) => script.PublishAsync(sessions, FastRun);

    internal async Task<TurnToolExecution> ReplayCwdAsync(TurnToolExecution execution)
    {
        // The first command can establish the Node default, but an unchanged
        // directory must never undo a directory selected by an earlier sibling.
        if (execution.DeferredCwd is not string cwd || execution.InitializesCwd && Placement.Cwd is not null)
            return execution;
        try
        {
            return execution with
            {
                Response = await ApplyCwdAsync(
                    execution.Response!.AsObject(),
                    cwd,
                    execution.DeferredCwdNode
                ),
                DeferredCwd = null,
                DeferredCwdNode = null,
            };
        }
        catch (Exception error)
            when (error is IOException or InvalidOperationException or ArgumentException)
        {
            return execution with
            {
                Response = ToolFailure.Result(error.Message),
                DeferredCwd = null,
                DeferredCwdNode = null,
                ResolvedPaths = null,
            };
        }
    }

    private async Task<JsonObject> ApplyCwdAsync(
        JsonObject response,
        string cwd,
        string? providerNode = null
    )
    {
        string? previous;
        if (ParallelScriptPlacement.For(hosted) is { } script
            && await script.ChangeDirectoryAsync(providerNode ?? "master", cwd) is { Local: true } local)
        {
            previous = local.Previous;
            if (previous == cwd)
                return response;
        }
        else if (FastRun is { } fast)
        {
            previous = fast.ChangeDirectory(providerNode ?? "master", cwd);
            if (previous == cwd)
                return response;
        }
        else
        {
            var change = providerNode is null
                ? await hosted.UpdateCwdAsync(cwd, condition: () => sessions.CurrentNode(hosted) == "master", own: Attended)
                : await sessions.UpdateProviderExecCwdAsync(hosted, providerNode, cwd, Attended);
            if (change["changed"]?.GetValue<bool>() != true)
                return response;
            previous = SessionWait.Text(change["previous"]);
        }
        var copy = (JsonObject)response.DeepClone();
        var scope = FastRun is null ? "SESSION" : "FAST THREAD";
        var notice = previous is null
            ? $"{scope} CWD CHANGED: `{cwd}`."
            : $"{scope} CWD CHANGED: `{previous}` → `{cwd}`.";
        copy["output"] =
            (SessionWait.Text(copy["output"]) ?? "(No output)")
            + "\n\n"
            + notice
            + " This cwd will be used as the default cwd for subsequent exec/read/edit/write tool calls.";
        return copy;
    }

    private async Task<JsonObject> ExecuteWorkspaceAsync(
        string name,
        JsonObject args,
        CancellationToken token
    ) =>
        (
            await (Files as ITurnToolExecutor ?? workspace).ExecuteAsync(
                new JsonObject { ["name"] = name, ["args"] = args.DeepClone() },
                token
            )
        )!.AsObject();

    // This Session's Agent-folder file tools (`node:@agent/<tool>`).
    private WorkspaceTools AgentFolderFiles =>
        invocation.Value?.AgentFolderFiles ?? sessions.AgentFolderWorkspace(hosted);

    // Where a configuration candidate is read: the Session's files on master, the Agent's folder
    // where there is no master.
    internal WorkspaceTools? CandidateFiles => sessions.Capabilities.MasterNode ? Files : AgentFolderFiles;

    internal async Task<JsonObject> ExecuteAgentFolderAsync(
        string name,
        JsonObject args,
        CancellationToken token
    ) =>
        (
            await AgentFolderFiles.ExecuteAsync(
                new JsonObject { ["name"] = name, ["args"] = args.DeepClone() },
                token
            )
        ).AsObject();

    // Keeps one committed delivery of the current call as UI-only evidence, in delivery order.
    // A call can cause several: an assignment notifies the new and previous owner.
    private void RecordDelivery(SessionDelivery delivery)
    {
        if (invocation.Value is not { } current)
            return;
        var deliveries = current.SessionMessages ??= new JsonArray();
        var record = new JsonObject
        {
            ["id"] = DeliveryId(current.CallId, deliveries.Count),
            ["targetSessionId"] = delivery.TargetSessionId,
            ["message"] = SessionOwner.Bound(delivery.Message, 32768),
        };
        if (delivery.Message.Length > 32768)
            record["truncated"] = true;
        if (delivery.DeliverySeq is not null)
            record["deliverySeq"] = delivery.DeliverySeq;
        if (delivery.Task is not null)
            record["task"] = delivery.Task.DeepClone();
        deliveries.Add(record);
    }

    /// <summary>The first delivery keeps its call's ID; later ones add their 1-based position.</summary>
    internal static string DeliveryId(string callId, int index) =>
        index == 0
            ? callId
            : callId + "#" + (index + 1).ToString(System.Globalization.CultureInfo.InvariantCulture);

    private async Task<JsonObject> ExecuteAgentAsync(
        string name,
        JsonObject args,
        CancellationToken cancellationToken
    )
    {
        sessions.BeginSuccessfulSendReceipt();
        var deliverySeq = invocation.Value?.DeliverySeq(script: false);
        sessions.SetDeliverySeq(hosted, deliverySeq);
        var (response, finish) = await sessions.ExecuteAgentToolAsync(
            hosted,
            name,
            args,
            cancellationToken,
            RecordDelivery,
            scriptScope.Value?.RunId,
            // Only a direct model call is visible as such in the Session's own history.
            !unattended && !Programmatic
                ? invocation.Value?.CallId
                : null,
            // A call of an attended script that has not detached runs under the model call
            // that started the script, which is still the last row of the history.
            !unattended && !ScriptDetached ? scriptScope.Value?.RootCallId : null,
            scriptScope.Value?.WaitScope.Listener,
            Automation()
        );
        if (
            !unattended
            && !Programmatic
            && sessions.ConsumeSuccessfulSendReceipt() is { } receiptTarget
        )
            invocation.Value!.Receipt = new TurnToolReceipt(receiptTarget, null, null);
        if (
            response.Remove("__waitTarget", out var target) && SessionWait.Text(target) is string id
        )
            if (!unattended && !ScriptDetached)
                handoffTargets.Enqueue(id);
        if (finish && !unattended && !ScriptDetached)
            Interlocked.Exchange(ref finishPending, 1);
        return response;
    }

    private async Task<JsonObject> ExecuteWaitAsync(JsonObject args)
    {
        try
        {
            if (scriptScope.Value is { } script)
            {
                sessions.ValidateWait(hosted, args);
                script.WaitScope.Pending = (JsonObject)args.DeepClone();
                return new JsonObject { ["output"] = "Waiting for new Session activity." };
            }
            var id = await sessions.DeclareWaitAsync(hosted, args);
            if (id is not null)
                explicitWaitIds.Enqueue(id);
            return new JsonObject { ["output"] = "Waiting for new Session activity." };
        }
        catch (Exception error)
            when (error is InvalidDataException or InvalidOperationException or IOException)
        {
            if (error is CommittedWaitDeclarationException committed)
                explicitWaitIds.Enqueue(committed.WaitId);
            return ToolFailure.Result(error.Message);
        }
    }

    private async Task<JsonObject> ExecuteAskUserAsync(JsonObject args, CancellationToken token, bool desktop = false)
    {
        try
        {
            // A direct call's batch message holds its timeline card; a script's ask has none.
            long? seq = Programmatic ? null : foregroundBatch;
            var asked = desktop
                ? await sessions.RequestDesktopAccessAsync(hosted, args, CurrentCallId, seq, token)
                : await sessions.AskUserAsync(hosted, args, CurrentCallId, seq);
            if (asked.WaitQuestionId is not { } questionId)
                return asked.Response;
            // afterAsk "wait" is the same terminal control as wait({ waitQuestionIds: [id] }).
            var wait = new JsonObject { ["waitQuestionIds"] = new JsonArray(questionId) };
            if (scriptScope.Value is { } script)
            {
                sessions.ValidateWait(hosted, wait);
                script.WaitScope.Pending = wait;
                return asked.Response;
            }
            try
            {
                var id = await sessions.DeclareWaitAsync(hosted, wait);
                if (id is not null)
                    explicitWaitIds.Enqueue(id);
            }
            catch (CommittedWaitDeclarationException committed)
            {
                explicitWaitIds.Enqueue(committed.WaitId);
                throw;
            }
            return asked.Response;
        }
        catch (Code.CodeServiceException error) when (desktop)
        {
            return ToolFailure.Result(error.Message, error.Code);
        }
        catch (Exception error)
            when (error is InvalidDataException or InvalidOperationException or IOException)
        {
            return ToolFailure.Result(error.Message);
        }
    }

    // One caller snapshot for every server of a single broad search.
    private static Func<string, bool> BroadMcpServerVisible(
        SessionManager manager,
        SessionOwner owner
    )
    {
        SessionManager.ToolVisibilityContext? context = null;
        return server => manager.McpServerVisible(context ??= manager.VisibilityFor(owner), server);
    }

    // The default model declarations: frequent tools stay native, everything else is reached
    // through ctl. generate_image is added per request by its own policy.
    internal static readonly IReadOnlySet<string> DefaultBuiltins = new HashSet<string>(
        StringComparer.Ordinal
    )
    {
        "read",
        "write",
        "edit",
        "exec",
        "run_script",
        "continue_script",
        "wait",
        "ask_user",
        "send_to_session",
        "create_child_session",
        "task",
        "submit_compact_plan",
        "ctl",
    };

    internal static ToolRegistry CreateRegistry(
        JsonArray definitions,
        Foxwarm.McpClient mcp,
        Func<SessionOwner, string> path,
        Foxwarm.Nodes.NodeConnectionHub? nodes = null,
        Foxwarm.Nodes.NodeProviderRegistry? providers = null,
        RuntimeCapabilities? capabilities = null
    )
    {
        capabilities ??= RuntimeCapabilities.File;
        var registry = new ToolRegistry(mcp, path, nodes, providers)
        {
            MasterNode = capabilities.MasterNode,
            Services = capabilities.Connections?.Services ?? ConnectionServices.None,
        };
        var handlers = new Dictionary<
            string,
            Func<SessionToolExecutor, JsonObject, CancellationToken, Task<JsonObject>>
        >(StringComparer.Ordinal);
        foreach (var name in new[] { "read", "write", "edit" })
            handlers[name] = (owner, args, token) => owner.ExecuteWorkspaceAsync(name, args, token);
        handlers["exec"] = (owner, args, token) => owner.ExecuteExecAsync(args, token);
        handlers["artifact"] = (owner, args, token) => owner.ExecuteArtifactAsync(args, token);
        handlers["recall"] = (owner, args, token) =>
            ArchiveRecallTool.ExecuteAsync(
                owner.Manager,
                owner.Hosted,
                args,
                token,
                owner.Programmatic
            );
        handlers["get_archived_messages"] = (owner, args, token) =>
            ArchiveControlTools.ReadMessagesAsync(owner.Manager, owner.Hosted, args, token);
        handlers["get_archived_blocks"] = (owner, args, token) =>
            ArchiveControlTools.ReadBlocksAsync(owner.Manager, owner.Hosted, args, token);
        handlers["stop_session"] = (owner, args, token) =>
            ArchiveControlTools.StopAsync(owner.Manager, owner.Hosted, args, token);
        handlers["wait"] = (owner, args, _) => owner.ExecuteWaitAsync(args);
        handlers["fast_thread"] = (owner, args, _) => owner.ExecuteFastAsync(args);
        handlers["ask_user"] = (owner, args, token) => owner.ExecuteAskUserAsync(args, token);
        handlers["desktop_request_access"] = (owner, args, token) => owner.ExecuteAskUserAsync(args, token, desktop: true);
        handlers["submit_compact_plan"] = (owner, args, token) =>
            owner.SubmitCompactPlanAsync(args, token);
        handlers["task"] = (owner, args, token) => owner.ExecuteTaskAsync(args, token);
        handlers[Foxwarm.Proposals.ProposalTools.Name] = (owner, args, token) =>
            Foxwarm.Proposals.ProposalTools.ExecuteAsync(owner.Manager, owner.Hosted, args, token);
        handlers[Foxwarm.Proposals.ProposalTools.ReviewName] = (owner, args, token) =>
            Foxwarm.Proposals.ProposalTools.ReviewAsync(owner.Manager, owner.Hosted, args, token);
        foreach (
            var name in new[]
            {
                "move_session",
                "delete_session",
                "create_agent",
                "create_session",
                "create_child_session",
                "send_to_session",
                "refresh_session_snapshot",
                "set_agent_inherit",
                "set_agent_rules",
                "export_agent",
                "unfreeze_agent",
                "update_agent",
                "session",
                "view_session",
                "set_session_model",
                "set_session_runtime",
                "set_session_child_model",
                "set_session_brief",
                "set_session_compact_threshold",
                "compact_session",
            }
        )
            handlers[name] = (owner, args, token) => owner.ExecuteAgentAsync(name, args, token);
        foreach (
            var name in new[]
            {
                "run_script",
                "start_toolscript_run",
                "list_toolscript_runs",
                "get_toolscript_run",
                "cancel_toolscript_run",
            }
        )
            handlers[name] = (owner, args, token) =>
                owner.ExecuteToolScriptAsync(name, args, token);
        handlers["continue_script"] = (owner, args, token) =>
            owner.ExecuteContinueScriptAsync(args, token);
        handlers["run_skill"] = (owner, args, token) => owner.ExecuteRunSkillAsync(args, token);
        handlers["skill"] = (owner, args, token) => owner.ExecuteSkillAsync(args, token);
        foreach (
            var name in new[] { "create_timer", "list_timers", "update_timer", "delete_timer" }
        )
            handlers[name] = (owner, args, token) =>
                owner.Manager.ExecuteTimerToolAsync(owner.Hosted, name, args, token);
        handlers["copy_between_nodes"] = (owner, args, token) =>
            owner.Manager.CopyBetweenNodesAsync(
                owner.Hosted,
                args,
                token,
                owner.ExecutionNode,
                owner.ExecutionCwd,
                owner.invocation.Value?.Resolved?.Command
            );
        handlers["exec_list"] = (owner, args, token) =>
            owner.Manager.ListExecsToolAsync(owner.Hosted, args, token);
        handlers["exec_stop"] = (owner, args, token) =>
            owner.Manager.StopExecToolAsync(owner.Hosted, args, token);
        handlers["cancel_transfer"] = (owner, args, token) =>
            owner.Manager.CancelCopyTransferAsync(owner.Hosted, args, token);
        handlers["send_file"] = (owner, args, token) =>
            owner.Manager.SendFileAsync(
                owner.Hosted,
                owner.Files
                    ?? throw new NotSupportedException("This executor has no file resolver."),
                args,
                token,
                owner.ExecutionNode,
                owner.ExecutionCwd
            );
        handlers["image_write_to_file"] = (owner, args, token) =>
            owner.Manager.ExportImageAsync(
                owner.Hosted,
                owner.Files
                    ?? throw new NotSupportedException("This executor has no file resolver."),
                args,
                token,
                owner.ExecutionNode,
                owner.ExecutionCwd
            );
        handlers["generate_image"] = (owner, args, token) =>
            owner.Manager.GenerateImageAsync(owner.Hosted, args, token);
        handlers["live_frame"] = (owner, args, token) =>
        {
            ToolRegistry.Keys(args, []);
            var call = owner.Hosted.LiveCall ?? throw new InvalidDataException("There is no live call in this Session.");
            return call.FrameAsync(token);
        };
        handlers["image_crop"] = (owner, args, token) =>
            owner.Manager.CropImageAsync(owner.Hosted, args, token);
        foreach (
            var name in new[]
            {
                "read_memory",
                "write_memory",
                "edit_memory",
                "delete_memory",
                "apply_patch_memory",
            }
        )
            handlers[name] = (owner, args, token) =>
                MemoryTools.ExecuteAsync(owner.Hosted, owner.Manager, name, args, token);
        handlers["list_agents"] = (owner, _, _) =>
            Task.FromResult(owner.Manager.ListAgents(owner.Hosted));
        handlers["set_config"] = (owner, args, token) =>
            owner.Manager.InstallConfigAsync(
                owner.Hosted,
                owner.CandidateFiles ?? throw new NotSupportedException("This executor has no file reader."),
                args,
                token
            );
        handlers["add_secret"] = (owner, args, token) =>
            owner.Manager.AddSecretAsync(
                owner.Hosted,
                owner.Files ?? throw new NotSupportedException("This executor has no file reader."),
                owner.ExecutionNode,
                owner.ExecutionCwd,
                args,
                // Deleting the source file is an ordinary edit on that Node.
                async (path, current) =>
                    _ = await registry.ExecuteAsync(
                        new(
                            "edit",
                            "node",
                            "edit",
                            SessionManager.DeletePatch(path),
                            ExecutionNode: owner.ExecutionNode
                        ),
                        owner,
                        current
                    ),
                token
            );
        handlers["list_connections"] = (owner, args, _) =>
            Task.FromResult(ConnectionTools.List(capabilities.Connections!, owner.Hosted.Agent, args));
        handlers["list_secrets"] = (owner, args, token) =>
            owner.Manager.ListSecretsAsync(
                owner.Hosted,
                owner.Files ?? throw new NotSupportedException("This executor has no file reader."),
                owner.ExecutionNode,
                args,
                token
            );
        handlers["explain_tool_authorization"] = (owner, args, token) =>
            owner.Manager.ExplainToolAuthorizationAsync(
                owner.Hosted,
                owner.Files ?? throw new NotSupportedException("This executor has no file reader."),
                args,
                token,
                owner.CandidateFiles
            );
        handlers["node"] = (owner, args, token) =>
            owner.Manager.ExecuteNodeToolAsync(owner.Hosted, args, token, owner.Attended);
        handlers["node_create_auth_token"] = (owner, args, token) =>
            owner.Manager.CreateNodeAuthTokenAsync(owner.Hosted, args, token);
        handlers["node_remove"] = (owner, args, token) =>
            owner.Manager.RemoveNodeAsync(owner.Hosted, args, token);
        handlers["node_bootstrap_info"] = (owner, args, token) =>
            owner.Manager.NodeBootstrapInfoAsync(args, token);
        handlers["node_pair_list"] = (owner, args, _) =>
            Task.FromResult(owner.Manager.NodePairList(args));
        handlers["node_pair_approve"] = (owner, args, _) =>
            owner.Manager.NodePairApproveAsync(args, owner.Hosted);
        handlers["ctl"] = (owner, args, token) => owner.ExecuteCtlAsync(args, token);
        foreach (var name in new[] { Foxwarm.Previews.PreviewTools.List, Foxwarm.Previews.PreviewTools.Preview })
            handlers[name] = (owner, args, token) =>
                Foxwarm.Previews.PreviewTools.ExecuteAsync(owner.Manager, name, "master", args, token);
        handlers["mcp_notifications"] = (owner, args, token) =>
            owner.Manager.ManageMcpNotificationsAsync(owner.Hosted, args, token);
        handlers["send_to_channel"] = (owner, args, token) =>
            owner.Manager.SendToChannelAsync(owner.Hosted, args, token);
        handlers["mcp_config"] = (owner, args, token) =>
            mcp.ConfigureAsync(
                args,
                token,
                (secrets, current) =>
                    owner.Manager.AuthorizeToolAsync(
                        owner.Hosted,
                        new("mcp_config", "builtin", "mcp_config", args),
                        owner.Files,
                        current,
                        secrets: secrets
                    )
            );
        handlers["list_mcp_servers"] = (_, args, token) =>
        {
            ToolRegistry.Keys(args, []);
            return mcp.ListServersAsync(token);
        };
        foreach (var definition in definitions.OfType<JsonObject>())
        {
            var name = SessionWait.Text(definition["name"])!;
            var source = name is "read" or "write" or "edit" or "exec" || Foxwarm.Previews.PreviewTools.Owns(name) ? "node" : "builtin";
            registry.Register(definition, source, DefaultBuiltins.Contains(name), handlers[name]
            );
        }
        registry.RegisterPublishedPorts();
        // Main browser tools are master Node tools; without master there are none.
        if (!capabilities.MasterNode)
            return registry;
        var browser = new BrowserHost(BrowserHost.DefaultBundlePath());
        foreach (var definition in MainBrowserDefinitions.All(browser).OfType<JsonObject>())
            registry.RegisterBrowser(definition, () => browser.Describe().Available);
        return registry;
    }
}

// A failed preparation has a Response. A group member that needed approval carries its pending
// request until the group settles, then its grant into execution.
internal sealed record TurnToolPreparation(
    JsonObject? Response,
    bool PolicyUnavailable = false,
    PendingToolApproval? Pending = null,
    ToolApprovalGrant? Grant = null,
    JsonObject? Approval = null,
    JsonObject? Target = null,
    // The Node descriptors preparation resolved, for an execution that starts without waiting.
    ToolCallResolution? Resolution = null,
    // Working time of the preparation, which counts toward the call's recorded duration.
    TimeSpan PreparationTime = default,
    AcpAttachment? Project = null
);

internal sealed record TurnToolExecution(
    JsonNode? Response,
    JsonObject? Timing = null,
    JsonArray? ResolvedPaths = null,
    string? DeferredCwd = null,
    JsonArray? ToolScriptSubCalls = null,
    TurnToolReceipt? Receipt = null,
    JsonArray? SessionMessages = null,
    string? DeferredCwdNode = null,
    JsonObject? ExecPlacement = null,
    JsonObject? Approval = null,
    JsonObject? Target = null,
    bool InitializesCwd = false,
    string OutputNode = "master",
    ToolOutputGuard.SavedOutput? SavedOutput = null
);

internal sealed record TurnToolReceipt(
    string? SuccessfulSendTarget,
    string? CompletedTaskId,
    string? AttachedSessionId
);

internal sealed record ToolScriptSourcePlacement(string Node, string? Cwd, WorkspaceTools Files);

internal sealed class TurnToolInvocation(string callId)
{
    // The call this invocation runs, as the dispatch gate authorized it. A ToolScript slice's
    // model requests are assessed as this invocation.
    internal ResolvedTool? Resolved { get; set; }

    // The ctl command a ToolScript call names, when it runs as the concrete capability.
    internal string? Command { get; init; }

    internal JsonObject? CompactCall { get; set; }
    internal string CallId { get; } = callId;
    internal int? Index { get; set; }
    internal int? Total { get; set; }
    internal long? AnchorSeq { get; init; }
    internal string? InheritedDelivery { get; init; }
    internal string Node { get; set; } = "master";
    internal string? Cwd { get; set; }
    internal WorkspaceTools? Files { get; set; }
    internal WorkspaceTools? ExecFiles { get; set; }
    internal WorkspaceTools? AgentFolderFiles { get; set; }
    internal SkillRunGrant? SkillGrant { get; set; }
    internal ToolScriptSourcePlacement? ScriptSource { get; set; }
    internal JsonObject? Timing { get; set; }

    // The call's clock: it starts before resolution, Node discovery and authorization. A prepared
    // exec adds the time its preparation took; approval waits inside the call are left out.
    internal long Started { get; init; } = System.Diagnostics.Stopwatch.GetTimestamp();
    internal TimeSpan Prepared { get; init; }
    internal AcpAttachment? PreparedProject { get; init; }
    internal ToolApprovalWaitMeter ApprovalWait { get; } = new();

    // `durationMs` is the call's working time in whole milliseconds and `startedAt` is
    // `completedAt - durationMs`: the call's start, moved later by any approval wait, so the
    // interval readers derive from the two ends never contains that wait.
    internal JsonObject RecordTiming()
    {
        var durationMs = Foxwarm.ToolScript.MainToolScript.WholeMilliseconds(
            System.Diagnostics.Stopwatch.GetElapsedTime(Started) + Prepared - ApprovalWait.Total
        );
        durationMs = Math.Max(0, durationMs);
        var completedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        return new JsonObject
        {
            ["startedAt"] = completedAt - durationMs,
            ["completedAt"] = completedAt,
            ["durationMs"] = durationMs,
        };
    }

    internal JsonArray? ResolvedPaths { get; set; }
    internal string? DeferredCwd { get; set; }
    internal string? DeferredCwdNode { get; set; }
    internal bool InitializesCwd { get; set; }
    internal ToolOutputGuard.SavedOutput? SavedOutput { get; set; }
    internal JsonArray? ToolScriptSubCalls { get; set; }
    internal TurnToolReceipt? Receipt { get; set; }
    internal JsonArray? SessionMessages { get; set; }
    internal JsonObject? ExecPlacement { get; set; }

    // Presentation-only outcome of this call's approval request.
    internal JsonObject? Approval { get; set; }

    // Audit evidence: the resolved capability, its Node and the deciding policy rules.
    internal JsonObject? Target { get; set; }

    internal string? DeliverySeq(bool script) =>
        InheritedDelivery ?? SessionManager.BatchDeliverySeq(AnchorSeq, Index, Total, script);
}

internal sealed record ToolDispatchGate(Func<ResolvedTool, bool> Admits, string Refusal, string Code);
