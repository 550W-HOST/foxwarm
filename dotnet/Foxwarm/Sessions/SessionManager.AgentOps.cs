using System.Runtime.CompilerServices;
using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Limits;
using Foxwarm.Sessions;

namespace Foxwarm.Sessions;

internal sealed class CommittedSessionCreationException(
    string? sessionId,
    string message,
    Exception inner,
    bool? initialDeliveryCommitted = null,
    bool? parentNoticeCommitted = null
) : IOException(message, inner)
{
    public string? SessionId { get; } = sessionId;
    public bool? InitialDeliveryCommitted { get; } = initialDeliveryCommitted;
    public bool? ParentNoticeCommitted { get; } = parentNoticeCommitted;
}

internal sealed partial class SessionManager
{
    internal JsonObject AgentMetadataSnapshot => agents.MetadataSnapshot();

    public string[] Agents() => agents.List();

    public string AgentDirectory(string name) => agents.AgentDirectory(name);

    public async Task<(string AgentName, string? MainSessionId)> CreateAgentAsync(
        string agentName,
        bool createMainSession = true,
        string? initialMemory = null,
        string? inherit = null,
        string? initialSoul = null,
        SessionOwner? sourceSession = null,
        string? initialModel = null,
        string? initialNode = null,
        bool inheritMemory = false,
        string? sourceSessionId = null,
        SessionOwner? creator = null,
        JsonNode? rules = null,
        string? defaultNode = null,
        string? defaultCwd = null,
        string? guestTemplate = null,
        string? displayName = null,
        string? description = null,
        Guid? assistantScope = null,
        string? copyMemoryFrom = null,
        bool temporary = false,
        SkillSnapshot[]? copySkills = null
    )
    {
        await EnsureIdentityStartupAsync();
        if (!accepting)
            throw new HostShuttingDownException();
        if (creator is not null && guestTemplate is not null)
            throw new InvalidOperationException("A guest Agent has no creating Session.");
        var creatorAgent = creator?.Agent ?? guestTemplate;
        using var membership = BeginAgentAdmission(
            creatorAgent is null ? [agentName] : [agentName, creatorAgent]
        );
        RequireAgentCreation(agentName);
        inherit = string.IsNullOrWhiteSpace(inherit) ? null : inherit.Trim();
        using var operation = TrackCreation();
        var mainId = SessionIdentity.Build(agentName, "main");
        if (copyMemoryFrom is not null)
        {
            AgentCatalog.ValidateName(copyMemoryFrom);
            if (!agents.Exists(copyMemoryFrom))
                throw new InvalidDataException($"Memory source Agent '{copyMemoryFrom}' does not exist.");
        }
        var sourceAgent = sourceSession?.Agent;
        if (sourceSession is null && sourceSessionId is not null)
        {
            // Source resolves (and may create) its source only after the target-main preflight.
            // Do not hold the target creation key while entering another lifetime's creation owner.
            if (createMainSession && await IdReservedAsync(mainId))
                throw new InvalidDataException("Agent main Session ID is already reserved.");
            sourceSession = createMainSession
                ? await ResolveAgentCreationSourceAsync(sourceSessionId, creator)
                : await GetExistingAsync(sourceSessionId);
            sourceAgent = SessionCreationDefaults.SourceAgent(sourceSessionId, sourceSession?.Agent);
            if (sourceSession is null)
            {
                if (sourceAgent is null || !agents.Exists(sourceAgent))
                    throw new InvalidDataException("Source Session must name an existing Agent.");
                if (creator is not null)
                    agents.RequireSessionTarget(creator.Agent, sourceAgent);
            }
        }
        if (creator is not null)
            agents.RequireCreationSource(
                creator.Agent,
                sourceAgent ?? "main",
                conversion: false,
                copyMemory: inheritMemory
            );
        var gate = CreationKey(mainId);
        await gate.WaitAsync();
        try
        {
            if (
                createMainSession && await IdReservedAsync(SessionIdentity.Build(agentName, "main"))
            )
                throw new InvalidDataException("Agent main Session ID is already reserved.");
            try
            {
                await agents.CreateAsync(
                    agentName,
                    initialMemory,
                    inherit,
                    initialSoul,
                    creatorAgent,
                    rules,
                    defaultNode,
                    defaultCwd,
                    unlimitedChildren: guestTemplate is not null,
                    displayName: displayName,
                    description: description,
                    assistantScope: assistantScope,
                    temporary: temporary
                );
            }
            catch (AuthorityCommittedException error)
            {
                throw new CommittedSessionCreationException(
                    null,
                    $"Agent '{agentName}' metadata was committed, but creation did not complete; no main Session was created. {error.Message}",
                    error
                );
            }
            try
            {
                if (inheritMemory || copyMemoryFrom is not null)
                    await agents.CopyIdentityMemoryAsync(
                        copyMemoryFrom ?? SessionCreationDefaults.MemorySourceAgent(sourceAgent),
                        agentName
                    );
                await CopyAgentSkillsAsync(agentName, copySkills);
                if (!createMainSession)
                    return (agentName, null);
                var source = sourceSession?.Entry.Snapshot().AuthorityEnvelope;
                var session = await CreateNamedLockedAsync(
                    agentName,
                    "main",
                    null,
                    null,
                    (
                        initialModel ?? SessionWait.Text(source?["model"]),
                        SessionWait.Text(source?["effort"])
                    ),
                    null,
                    initialNode: initialNode,
                    childDefaults: (
                        SessionWait.Text(source?["childModelDefault"]),
                        SessionWait.Text(source?["childEffortDefault"])
                    ),
                    agentMainCreation: true
                );
                return (agentName, session.Id);
            }
            catch (Exception error)
            {
                throw new CommittedSessionCreationException(
                    (error as CommittedSessionCreationException)?.SessionId,
                    $"Agent '{agentName}' was created, but its main Session creation did not complete: {error.Message}",
                    error
                );
            }
        }
        finally
        {
            gate.Release();
        }
    }

    // A terminal Task triggers one archive, possibly deferred until processing drains.
    // Old completed Tasks must never re-arm it after a manual unarchive or a new chat.
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> pendingArchives = new();

    private bool IdleForArchive(JsonObject row)
    {
        if (FindCanonical(SessionCatalog.Text(row["id"])!) is { } owner)
            return !owner.Processing && owner.Entry.WithState(state => !state.Busy && !state.Stopping
                && !state.Queue.Any(item => item.Trigger) && SessionRuntimeState.WaitProjection(state.Meta) is null);
        var current = Metadata(row);
        return !current.Busy && !current.Stopping && current.Wait is null
            && (current.QueueLength == 0 || SessionCatalog.Flag(row["passiveQueue"]));
    }

    private bool ArchivedTemporaryAgent(string agent)
    {
        var rows = Catalog.AgentSessions(agent);
        return rows.Length > 0 && rows.All(row => SessionCatalog.Flag(row["archived"]) && IdleForArchive(row))
            && !Tasks.HasOpenOwnedTasks(rows.Select(row => SessionCatalog.Text(row["id"])!).ToArray());
    }

    internal async Task TaskEndedForArchiveAsync(string owner)
    {
        try
        {
            var agent = await Catalog.QueryAsync(() => Find(owner)?.Agent ?? CatalogMetadata(owner)?.Agent);
            if (agent is null || !agents.Temporary(agent))
                return;
            pendingArchives[agent] = 0;
            await ArchiveIdleAgentAsync(agent);
        }
        catch (Exception error)
        {
            LogArchiveFailure(error);
        }
    }

    private async Task ArchiveIdleAgentAsync(string agent)
    {
        if (!pendingArchives.ContainsKey(agent))
            return;
        try
        {
            var rows = await Catalog.QueryAsync(() => Catalog.AgentSessions(agent));
            var ids = rows.Select(row => SessionCatalog.Text(row["id"])!).ToArray();
            if (await Tasks.HasOpenOwnedTasksAsync(ids) || !rows.All(IdleForArchive))
                return;
            if (pendingArchives.TryRemove(agent, out _) && rows.Any(row => !SessionCatalog.Flag(row["archived"])))
                await ChangePresentationAsync(catalog => catalog.ArchiveManyAsync(ids, true));
        }
        catch (Exception error)
        {
            LogArchiveFailure(error);
        }
    }

    private static void LogArchiveFailure(Exception error) =>
        MainLog.Diagnostic("Temporary Agent archival failed: " + MainLog.SafeFailure(error), failure: true);

    internal async Task RestoreRetainedAgentAsync(string name)
    {
        await EnsureIdentityStartupAsync();
        RequireAgentCreation(name);
        using var lifetime = TrackCreation();
        var creator = agents.CreatedBy(name);
        using var membership = BeginAgentAdmission(creator is null ? [name] : [name, creator]);
        var gate = CreationKey(SessionIdentity.Build(name, "main"));
        await gate.WaitAsync();
        try
        {
            try
            {
                await agents.CreateAsync(name, restoreRetained: true);
            }
            catch (AuthorityCommittedException error)
            {
                throw new CommittedSessionCreationException(
                    null,
                    $"Restoration of Agent '{name}' committed metadata but did not complete; no Session was created. {error.Message}",
                    error
                );
            }
            TopologyChanged?.Invoke();
        }
        finally
        {
            gate.Release();
        }
    }

    private async Task<SessionOwner> ResolveAgentCreationSourceAsync(
        string id,
        SessionOwner? creator = null
    )
    {
        var existing = await GetExistingAsync(id);
        // Without conversion or memory copying, an existing selected source supplies only defaults.
        // Content and identity transfers are checked separately through RequireCreationSource.
        if (existing is not null)
            return existing;
        if (creator is not null)
            agents.RequireSessionTarget(creator.Agent, SessionIdentity.Agent(id));
        using var operation = TrackCreation();
        var gate = CreationKey(id);
        await gate.WaitAsync();
        try
        {
            existing = await GetExistingAsync(id);
            return existing
                ?? await CreateNamedLockedAsync(
                    SessionIdentity.Agent(id),
                    id[(id.LastIndexOf('/') + 1)..],
                    null,
                    null,
                    null,
                    null,
                    exactId: id,
                    initialNode: SessionCreationDefaults.PlacedNode(
                        null,
                        agents.EffectiveDefaultNode(SessionIdentity.Agent(id))
                    )
                );
        }
        finally
        {
            gate.Release();
        }
    }

    public async Task<SessionOwner> CreateNamedAsync(
        string agentName,
        string? sessionName,
        string? displayName,
        JsonObject? forceModel,
        string? initialNode = null,
        (string? Model, string? Effort)? inherited = null,
        IReadOnlyList<string>? selectedFiles = null,
        string? parentSessionId = null,
        string runtime = "foxwarm",
        AcpBinding? acpBinding = null,
        Action? beforeCreation = null,
        string? initialCwd = null,
        bool userChild = false
    )
    {
        using var operation = TrackCreation();
        // The parent is stored by its canonical ID, as its authorization target names it.
        using var parentUse = parentSessionId is null ? null : await UseRequiredAsync(parentSessionId);
        var parent = parentUse?.Owner;
        parentSessionId = parent?.Id;
        using var parentMutation = parent is null ? null : BeginOwnerMutation(parent);
        while (true)
        {
            var candidate = sessionName ?? GenerateSessionId();
            ValidateNewSessionName(candidate);
            var id = SessionIdentity.Build(agentName, candidate);
            var gate = CreationKey(id);
            await gate.WaitAsync();
            try
            {
                if (sessionName is null && await IdReservedAsync(id))
                    continue;
                return await CreateNamedLockedAsync(
                    agentName,
                    candidate,
                    parentSessionId,
                    displayName,
                    inherited,
                    forceModel,
                    selectedFiles: selectedFiles,
                    initialNode: initialNode,
                    runtime: runtime,
                    acpBinding: acpBinding,
                    beforeCreation: beforeCreation,
                    initialCwd: initialCwd,
                    commitOpening: userChild && parentSessionId is not null
                        ? child => AppendUserChildOpeningAsync(child, parentSessionId)
                        : null
                );
            }
            finally
            {
                gate.Release();
            }
        }
    }

    public async Task<(SessionOwner Child, bool Delivered)> CreateChildAsync(
        SessionOwner parent,
        string suffix,
        string? targetAgent,
        string? displayName,
        string? initialMessage,
        JsonObject? forceModel,
        bool fork = false,
        string? taskId = null,
        string? initialNode = null,
        bool userInitiated = false,
        string runtime = "foxwarm"
    )
    {
        var created = await CreateChildCoreAsync(
            parent,
            suffix,
            targetAgent,
            displayName,
            initialMessage,
            forceModel,
            fork,
            taskId,
            initialNode,
            userInitiated,
            runtime
        );
        return (created.Child, created.Delivered);
    }

    internal readonly record struct ChildCreation(
        SessionOwner Child,
        bool Delivered,
        bool CallVisible
    )
    {
        internal CreationModelPlan? ModelPlan { get; init; }
    }

    /// <summary>
    /// Creates a child. A Task-linked creation never delivers initialMessage itself; the Task
    /// assignment owns that delivery. When a fork's child can see the creating call
    /// (<paramref name="creatorCallId"/>), its instruction is already in context: the child is
    /// started from its copied history instead of receiving the message again.
    /// </summary>
    internal async Task<ChildCreation> CreateChildCoreAsync(
        SessionOwner parent,
        string suffix,
        string? targetAgent,
        string? displayName,
        string? initialMessage,
        JsonObject? forceModel,
        bool fork = false,
        string? taskId = null,
        string? initialNode = null,
        bool userInitiated = false,
        string runtime = "foxwarm",
        string? creatorCallId = null,
        JsonObject? model = null,
        string? scriptRootCallId = null,
        Action<SessionDelivery>? delivered = null,
        string? listener = null,
        string? initialCwd = null
    )
    {
        var instructed = !string.IsNullOrEmpty(initialMessage);
        var callVisible = false;
        if (
            string.IsNullOrEmpty(suffix)
            || !System.Text.RegularExpressions.Regex.IsMatch(suffix, "^[a-zA-Z0-9_-]+$")
        )
            throw new InvalidDataException(
                "Child suffix must use only letters, numbers, hyphens and underscores."
            );
        runtime = ExternalRuntimeState.ValidateSelection(JsonValue.Create(runtime), present: true);
        RequireRuntimeAvailable(runtime);
        if (
            fork
            && (
                runtime != "foxwarm"
                || ExternalRuntimeState.IsExternal(parent.Entry.Snapshot().AuthorityEnvelope)
            )
        )
            throw new InvalidDataException(
                ExternalRuntimeState.SelectionDisplayName(
                    runtime != "foxwarm"
                        ? runtime
                        : ExternalRuntimeState.ConditionName(
                            parent.Entry.Snapshot().AuthorityEnvelope
                        )
                ) + " Session forks are not supported."
            );
        targetAgent = SessionCreationDefaults.ChildAgent(targetAgent, parent.Agent);
        if (!userInitiated)
            agents.RequireSessionTarget(parent.Agent, targetAgent);
        using var membership = BeginAgentAdmission(parent.Agent, targetAgent);
        AgentCatalog.ValidateName(targetAgent);
        if (!agents.Exists(targetAgent))
            throw new InvalidDataException("Target Agent does not exist.");
        if (fork && targetAgent != parent.Agent)
            throw new InvalidDataException("create_child_session cannot fork across Agents.");
        using var operation = TrackCreation();
        using var parentMutation = BeginOwnerMutation(parent);
        var allocationBase =
            targetAgent != parent.Agent ? SessionIdentity.Build(targetAgent, suffix)
            : parent.Id.Split('/').Last() == "main" ? SessionIdentity.Build(targetAgent, suffix)
            : parent.Id + "_" + suffix;
        var gate = CreationKey(allocationBase);
        await gate.WaitAsync();
        SessionOwner child;
        CreationModelPlan modelPlan;
        try
        {
            if (fork)
                (child, callVisible, modelPlan) = await ForkLockedAsync(
                    parent,
                    suffix,
                    true,
                    displayName,
                    forceModel,
                    taskId,
                    initialNode: initialNode,
                    creatorCallId: creatorCallId,
                    instructed: instructed,
                    suggestedModel: model,
                    scriptRootCallId: scriptRootCallId,
                    initialCwd: initialCwd
                );
            else
            {
                var parentId = parent.Id;
                var baseId =
                    targetAgent != parent.Agent ? SessionIdentity.Build(targetAgent, suffix)
                    : parentId.Split('/').Last() == "main"
                        ? SessionIdentity.Build(targetAgent, suffix)
                    : parentId + "_" + suffix;
                var candidate = baseId;
                for (var serial = 2; await IdReservedAsync(candidate); serial++)
                    candidate = baseId + "_" + serial.ToString(CultureInfo.InvariantCulture);
                var parentEnvelope = parent.Entry.Snapshot().AuthorityEnvelope;
                modelPlan = PlanCreationModel(
                    parentEnvelope,
                    forceModel,
                    model,
                    ignoreSuggested: ExternalRuntimeState.IsExternalSelection(runtime)
                );
                child = await CreateNamedLockedAsync(
                    targetAgent,
                    candidate[(candidate.IndexOf('/') + 1)..],
                    parentId,
                    displayName,
                    modelPlan.Inherited,
                    modelPlan.Force,
                    candidate,
                    targetAgent == parent.Agent ? AgentMemory.Selection(parentEnvelope) : null,
                    // Only a same-Agent parent supplies its Node; the target's defaults follow.
                    initialNode: SessionCreationDefaults.InitialNode(
                        initialNode,
                        targetAgent,
                        parent.Agent,
                        CurrentNode(parent)
                    ),
                    runtime: runtime,
                    initialCwd: initialCwd,
                    commitOpening: owner => AppendChildOpeningAsync(owner, parentId, taskId, runtime)
                );
            }
            if (listener is not null)
                await parent.Entry.SaveLane.BindScriptAsync(listener, child.Id);
        }
        catch (CommittedSessionCreationException error) when (!fork && (instructed || taskId is not null))
        {
            var missed = taskId is null ? "The initial message was not delivered." : "The task was not assigned.";
            throw new CommittedSessionCreationException(
                error.SessionId,
                $"{error.Message} {missed}",
                error.InnerException ?? error,
                initialDeliveryCommitted: false
            );
        }
        finally
        {
            gate.Release();
        }
        if (taskId is not null || !instructed)
            return new(child, false, callVisible) { ModelPlan = modelPlan };
        if (callVisible)
        {
            StartForkedChild(child);
            return new(child, true, true) { ModelPlan = modelPlan };
        }
        try
        {
            await SendAsync(parent, child.Id, initialMessage!, delivered: delivered);
        }
        catch (Exception error)
        {
            var committed = error is AuthorityCommittedException;
            throw new CommittedSessionCreationException(
                child.Id,
                committed
                    ? $"Child Session '{child.Id}' and its initial message were committed, but delivery durability failed: {error.Message}"
                    : $"Child Session '{child.Id}' was committed but its initial message was not delivered: {error.Message}",
                error,
                committed
            );
        }
        return new(child, true, false) { ModelPlan = modelPlan };
    }

    private async Task AppendChildOpeningAsync(
        SessionOwner child,
        string parentId,
        string? taskId,
        string runtime
    )
    {
        var time = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var system =
            SessionBoundary.Identity(
                parentId,
                child.Id,
                inherited: false,
                child.Entry.WithState(SessionBoundary.Placement),
                Clock.Zone
            )
            + "\nYou are a child session (new, empty context). "
            + SessionBoundary.Completion(parentId, taskId, ExternalRuntimeState.IsExternalSelection(runtime));
        var message = SystemRow(system);
        message["__meta"] = new JsonObject { ["timestamp"] = time };
        await child.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
            LocalSessionTurnHost.PrepareCanonicalAppend(
                state,
                [message],
                [],
                updateLastMessageTime: false,
                finalizing: false,
                () => time
            )
        );
    }

    // Continues the child's copied turn: the creating call's result is already in its history.
    private void StartForkedChild(SessionOwner child)
    {
        if (!Accepting || IsDeletionClaimed(child.Id) || child.Entry.Retired)
            return;
        _ = ObserveAsync();

        async Task ObserveAsync()
        {
            try
            {
                await child.StartProcessing(retry: true);
            }
            catch (SessionContinuationUnavailableException error)
            {
                child.Entry.RecordBestEffortFailure(error);
            }
            catch
            {
                // StartProcessing records other processor failures on the child.
            }
        }
    }

    public async Task<string> SendAsync(
        SessionOwner source,
        string requestedTarget,
        string message,
        JsonObject? toolArgs = null,
        bool trigger = true,
        JsonObject? taskNotification = null,
        string? toolScriptRunId = null,
        Action<SessionDelivery>? delivered = null,
        QueueDelivery delivery = QueueDelivery.Now,
        StrongBox<bool>? deliveredNow = null,
        // The timer or webhook whose script sends this, for display only.
        JsonObject? automation = null
    )
    {
        var targetId = ResolveSessionReference(source, requestedTarget);
        using var targetUse = await UseRequiredAsync(targetId);
        var target = targetUse.Owner;
        if (toolArgs is not null)
            await AuthorizeToolAsync(
                source,
                new("send_to_session", "builtin", "send_to_session", toolArgs),
                null,
                semanticCaller.Value ?? CancellationToken.None,
                target
            );
        var selfSend = source.Id == target.Id;
        if (selfSend && string.IsNullOrEmpty(toolScriptRunId))
            throw new InvalidDataException("A Session cannot send to itself.");
        if (!accepting)
            throw new HostShuttingDownException();
        var sourceParent = source.Metadata().ParentSessionId;
        var targetParent = target.Metadata().ParentSessionId;
        var relation =
            taskNotification is not null ? null
            : sourceParent == target.Id ? "direct-child"
            : targetParent == source.Id ? "parent"
            : "other";
        var time = RuntimeTimeZone.Timestamp(Clock.Zone);
        var taskId = taskNotification?["taskId"]?.GetValue<string>() ?? "";
        if (taskId.Length > 128)
            taskId = taskId[..128];
        var taskEvent = taskNotification?["event"]?.GetValue<string>() ?? "";
        var taskRecipient = taskNotification?["recipient"]?.GetValue<string>();
        var taskHint =
            taskRecipient == "new"
                ? "Task assignment from Foxwarm, not direct user input. "
                    + SessionBoundary.TaskCompletionGuidance(
                        ExternalRuntimeState.IsExternal(target.Entry.Snapshot().AuthorityEnvelope)
                    )
                : "task notification from Foxwarm; not direct user input";
        var deliverySeq = selfSend ? null : DeliverySeqFor(source);
        var deliveryAttribute = deliverySeq is null
            ? ""
            : $" deliverySeq=\"{Escape(deliverySeq)}\"";
        var wrapper =
            selfSend
                ? $"<foxwarm-message type=\"toolscript\" sourceSessionId=\"{Escape(source.Id)}\" runId=\"{Escape(toolScriptRunId!)}\" time=\"{Escape(time)}\" hint=\"Message queued by a ToolScript in this Session, not direct user input.\">\n"
                    + message
                    + "\n</foxwarm-message>"
            : taskNotification is null
                ? $"<foxwarm-message type=\"inter-agent\" sourceSessionId=\"{Escape(source.Id)}\"{deliveryAttribute} "
                    + $"replyTargetSessionId=\"{Escape(source.Id)}\" replyVia=\"send_to_session\" time=\"{Escape(time)}\" "
                    + "hint=\"inter-agent message from another session, not direct end-user input\">\n"
                    + message
                    + "\n</foxwarm-message>"
            : $"<foxwarm-message type=\"task\" taskId=\"{Escape(taskId)}\" event=\"{Escape(taskEvent)}\" recipient=\"{Escape(TaskRecipientRole(taskRecipient))}\" sourceSessionId=\"{Escape(source.Id)}\"{deliveryAttribute} time=\"{Escape(time)}\" hint=\"{Escape(taskHint)}\">\n"
                + message
                + "\n</foxwarm-message>";
        var item = SessionIngress.WithDelivery(
            new QueueItem(
                QueueItemType.Intersession,
                [new JsonObject { ["system"] = wrapper }],
                SourceSessionId: source.Id,
                SourceSessionRelation: relation,
                OpenFields: selfSend && automation is not null
                    ? new JsonObject { ["automation"] = automation.DeepClone() }
                    : null
            ),
            delivery,
            trigger
        );
        var candidate = sourceParent == target.Id && HasListeners(target)
            ? ChildEvent(source, taskNotification is null ? "message" : "task", taskEvent, message, taskNotification)
            : null;
        if (candidate is not null)
            item = item with { Candidate = candidate };
        if (targetParent == source.Id && HasListeners(source) && (taskNotification is null || taskRecipient == "new"))
            await source.Entry.SaveLane.ExpectScriptReportAsync(target.Id,
                target.Entry.WithState(s => SessionWait.Strings(s.AuthorityEnvelope["aliases"])));
        deliveredNow ??= new StrongBox<bool>();
        try
        {
            await target.Entry.SaveLane.CommitInterSessionAsync(item, deliveredNow);
        }
        catch (AuthorityCommittedException)
        {
            if (
                candidate?.ReservedFor is null && (item.Trigger || deliveredNow.Value)
                && Accepting
                && !target.Entry.WithState(state => state.Busy || state.Stopping)
                && target.Registry.HasRunnableWork(target.Entry)
            )
                target.Registry.Trigger(target.Id);
            throw;
        }
        finally
        {
            if (candidate?.ReservedFor is { } listener)
                SignalListener(listener);
        }
        if (
            candidate?.ReservedFor is null && (item.Trigger || deliveredNow.Value)
            && Accepting
            && !target.Entry.WithState(state => state.Busy || state.Stopping)
            && target.Registry.HasRunnableWork(target.Entry)
        )
            target.Registry.Trigger(target.Id);
        if (!selfSend)
            Overview.MessageDelivered(
                target.Id,
                source.Id,
                taskId.Length > 0 ? taskId : null,
                taskEvent.Length > 0 ? taskEvent : null
            );
        // Only a send that wakes the parent is the child's report.
        if (
            relation == "direct-child"
            && delivery == QueueDelivery.Now
            && successfulSendReceipt.Value is { } receipt
        )
            receipt.Target = target.Id;
        if (delivered is not null)
        {
            // Presentation evidence only: the delivery is already committed and must not fail.
            try
            {
                delivered(new SessionDelivery(target.Id, message, deliverySeq));
            }
            catch (Exception error)
            {
                source.Entry.RecordBestEffortFailure(error);
            }
        }
        return target.Id;
    }

    /// <summary>The recipient role named on a Task notification envelope and its delivery record.</summary>
    internal static string TaskRecipientRole(string? recipient) =>
        recipient switch
        {
            "new" or "note" => "owner",
            "previous" => "previous-owner",
            "completion" => "creator",
            _ => recipient ?? "",
        };

    public async Task<string?> RefreshSnapshotAsync(SessionOwner session)
    {
        using var admission = BeginOwnerMutation(session);
        var snapshot = session.Entry.Snapshot();
        if (ExternalRuntimeState.IsExternal(snapshot.AuthorityEnvelope))
        {
            var externalModel = SessionWait.Text(
                snapshot.AuthorityEnvelope["externalRuntime"]?["model"]
            );
            var externalMemory = await memory.BuildAsync(
                session.Agent,
                session.Id,
                externalModel ?? "",
                selection: AgentMemory.Selection(snapshot.AuthorityEnvelope),
                externalRuntime: ExternalRuntimeState.ConditionName(snapshot.AuthorityEnvelope),
                topLevel: AgentMemory.TopLevel(snapshot.AuthorityEnvelope)
            );
            await session.Entry.SaveLane.CommitMemorySnapshotAsync(externalMemory, memory.Profile);
            return ExternalRuntimeState.ConditionName(snapshot.AuthorityEnvelope);
        }
        var modelId = ConditionalMemory.ReadCurrentModelSnapshotId(
            snapshot.AuthorityEnvelope["persistentMemorySnapshot"]?.GetValue<string>() ?? ""
        );
        if (modelId is null)
        {
            var model =
                models.All.Count == 0
                    ? null
                    : models.Resolve(SessionWait.Text(snapshot.AuthorityEnvelope["model"]));
            if (model is null || model.IsVirtual)
                return null;
            modelId = model.Key;
        }
        var webSearch = memory.WebSearchFor(modelId);
        var value = await memory.BuildAsync(
            session.Agent,
            session.Id,
            modelId,
            selection: AgentMemory.Selection(snapshot.AuthorityEnvelope),
            topLevel: AgentMemory.TopLevel(snapshot.AuthorityEnvelope),
            webSearch: webSearch
        );
        await session.Entry.SaveLane.CommitMemorySnapshotAsync(value, memory.Profile, webSearch);
        return modelId;
    }

    private void RequireCreationRuntime(string runtime, JsonObject? forceModel)
    {
        RequireRuntimeAvailable(runtime);
        if (ExternalRuntimeState.IsExternalSelection(runtime) && forceModel is not null)
        {
            var name = ExternalRuntimeState.SelectionDisplayName(runtime);
            throw new InvalidDataException(
                $"forceModel is not supported for {name} Sessions; {name} manages its model."
            );
        }
        if (ExternalRuntimeState.SelectionKind(runtime) == ExternalRuntimeState.Acp && !AcpRuntimes.ContainsKey(runtime))
            throw new InvalidDataException(AcpRuntimeConfiguration.UnknownSelection(AcpRuntimes));
    }

    private async Task<SessionOwner> CreateNamedLockedAsync(
        string agentName,
        string sessionName,
        string? parentId,
        string? displayName,
        (string? Model, string? Effort)? inherited,
        JsonObject? forceModel,
        string? exactId = null,
        IReadOnlyList<string>? selectedFiles = null,
        bool timerCreation = false,
        string? timerNode = null,
        string? initialNode = null,
        (string? Model, string? Effort)? childDefaults = null,
        bool agentMainCreation = false,
        string runtime = "foxwarm",
        AcpBinding? acpBinding = null,
        Action? beforeCreation = null,
        // A directory the creator chose; it replaces the Agent's default from the start.
        string? initialCwd = null,
        Func<SessionOwner, Task>? commitOpening = null
    )
    {
        runtime = ExternalRuntimeState.ValidateSelection(JsonValue.Create(runtime), present: true);
        RequireCreationRuntime(runtime, forceModel);
        using var membership = BeginAgentAdmission(agentName);
        if (!accepting)
            throw new HostShuttingDownException();
        if (!agents.Exists(agentName))
            throw new InvalidDataException($"Agent '{agentName}' does not exist.");
        ValidateNewSessionName(sessionName);
        var id = exactId ?? SessionIdentity.Build(agentName, sessionName);
        if (!SessionIdentity.IsValid(id) || SessionIdentity.Agent(id) != agentName)
            throw new InvalidDataException("Invalid Session identity.");
        if (await IdReservedAsync(id))
            throw new InvalidDataException($"Session ID '{id}' is already reserved.");
        if (parentId is not null && Find(parentId) is null)
            throw new InvalidDataException("Parent Session does not exist.");
        // User decision 2026-11-06: explicit or same-Agent parent (supplied by the caller as
        // initialNode; a timer's stored owner Node counts as one), Agent default, installation
        // default, then master. Legacy isolation bindings no longer place Sessions (R2).
        var placedNode = timerCreation ? timerNode : initialNode;
        var selectedNode = StartingNode(
            SessionCreationDefaults.PlacedNode(placedNode, agents.EffectiveDefaultNode(agentName)),
            placedNode is not null
        );
        return await WithCreationIdentityAsync(
            id,
            async () =>
            {
                var (model, effort) =
                    ExternalRuntimeState.IsExternalSelection(runtime)
                        ? (null, null)
                        : ValidateModelSettings(
                            inherited,
                            forceModel,
                            preserveInheritedModel: agentMainCreation
                        );
                if (timerCreation)
                    model = inherited?.Model;
                var selectedModel =
                    ExternalRuntimeState.IsExternalSelection(runtime) || models.All.Count == 0
                        ? null
                        : models.Resolve(model);
                var snapshotModel =
                    selectedModel is null || selectedModel.IsVirtual ? null : selectedModel.Key;
                if (ExternalRuntimeState.IsExternalSelection(runtime))
                    snapshotModel = "";
                bool? snapshotWebSearch = string.IsNullOrEmpty(snapshotModel)
                    ? null
                    : memory.WebSearchFor(snapshotModel);
                var snapshotText = snapshotModel is null
                    ? ""
                    : await memory.BuildAsync(
                        agentName,
                        id,
                        snapshotModel,
                        selection: selectedFiles,
                        externalRuntime: ExternalRuntimeState.IsExternalSelection(runtime)
                            ? runtime
                            : null,
                        topLevel: parentId is null,
                        webSearch: snapshotWebSearch
                    );
                var store = MakeStore(id, agentName);
                var hosted = MakeSession(id, agentName, store);
                var entry = hosted.Registry.Add(id);
                BindMutations(hosted);
                entry.WithState(state =>
                {
                    state.Meta["lastMessageTime"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    state.AuthorityEnvelope["agent"] = agentName;
                    if (ExternalRuntimeState.IsExternalSelection(runtime))
                    {
                        var kind = ExternalRuntimeState.SelectionKind(runtime);
                        state.AuthorityEnvelope["runtime"] = kind;
                        state.AuthorityEnvelope["externalRuntime"] =
                            ExternalRuntimeState.NewCheckpoint(runtime);
                    }
                    if (parentId is not null)
                        state.AuthorityEnvelope["parentSessionId"] = parentId;
                    if (displayName is not null)
                        state.AuthorityEnvelope["displayName"] = displayName;
                    if (selectedNode is not null)
                        state.AuthorityEnvelope["currentNode"] = selectedNode;
                    if (
                        selectedNode is not null
                        && agents.DefaultCwdFor(agentName, selectedNode) is { } defaultCwd
                    )
                        state.AuthorityEnvelope["cwd"] = defaultCwd;
                    if (initialCwd is not null)
                        state.AuthorityEnvelope["cwd"] = initialCwd;
                    if (acpBinding is not null)
                    {
                        state.AuthorityEnvelope["acpBinding"] = acpBinding.ToJson();
                        state.AuthorityEnvelope["cwd"] = acpBinding.Cwd;
                    }
                    if (model is not null)
                        state.AuthorityEnvelope["model"] = models.Canonical(model);
                    if (effort is not null)
                        state.AuthorityEnvelope["effort"] = effort;
                    if (childDefaults?.Model is string childModel)
                        state.AuthorityEnvelope["childModelDefault"] = models.Canonical(
                            childModel
                        );
                    if (childDefaults?.Effort is string childEffort)
                        state.AuthorityEnvelope["childEffortDefault"] = childEffort;
                    state.AuthorityEnvelope["persistentMemorySnapshot"] = snapshotText;
                    if (memory.Profile is { } profile)
                        state.AuthorityEnvelope[AgentMemory.ProfileKey] = profile;
                    AgentMemory.RecordWebSearch(state.AuthorityEnvelope, snapshotWebSearch);
                    if (selectedFiles is not null)
                        state.AuthorityEnvelope["systemPromptFiles"] = new JsonArray(
                            selectedFiles
                                .Select(text => (JsonNode?)JsonValue.Create(text))
                                .ToArray()
                        );
                    state.AuthorityEnvelope["promptCacheKey"] = Guid.NewGuid().ToString();
                });
                beforeCreation?.Invoke();
                var branch = store.Archive.EnsureBranch();
                try
                {
                    if (commitOpening is not null)
                        await commitOpening(hosted);
                    else
                        await entry.SaveLane.SaveStrictAsync();
                }
                catch (AuthorityCommittedException error)
                {
                    await PublishCreatedAsync(hosted);
                    throw new CommittedSessionCreationException(
                        id,
                        $"Session '{id}' was committed but the final durability step failed.",
                        error
                    );
                }
                catch (Exception error)
                {
                    try
                    {
                        await CompensateCreatedBranchAsync(store, branch);
                    }
                    catch (Exception cleanup)
                    {
                        throw new AggregateException(
                            "Creation failed and owned branch compensation also failed.",
                            error,
                            cleanup
                        );
                    }
                    throw;
                }
                await PublishCreatedAsync(hosted);
                return hosted;
            }
        );
    }

    internal Func<string, Task>? BeforeCreationPublication { get; set; }

    private async Task PublishCreatedAsync(SessionOwner session)
    {
        if (BeforeCreationPublication is { } before)
            await before(session.Id);
        IdentitySlot slot;
        lock (lifecycle)
            slot =
                identities.GetValueOrDefault(session.Id)
                ?? throw new InvalidOperationException("Creation identity was not claimed.");
        HotOwnerBudget.Charge? charge = null;
        if (Admission is { } admission)
        {
            try
            {
                using var immediate = HotOwnerBudget.WithoutWaiting();
                charge = await admission.HotOwners.ReserveAsync(HotOwnerBudget.Estimate(
                    HistoryJsonBytes(session.Entry.WithState(state => state.History.Snapshot()))));
            }
            catch (TenantLimitException)
            {
                await session.Entry.SaveLane.RetireAsync(session.AuthorityStore.Retire);
                slot.CreatedCold = true;
                TopologyChanged?.Invoke();
                return;
            }
        }
        try
        {
            PublishOwner(session, slot, charge: charge);
        }
        finally
        {
            // Returned only when the owner didn't become resident.
            if (charge is not null && !OwnsHotCharge(charge))
                charge.Dispose();
        }
    }

    private (string? Model, string? Effort) ValidateModelSettings(
        (string? Model, string? Effort)? inherited,
        JsonObject? forceModel,
        bool preserveInheritedModel = false
    )
    {
        if (
            forceModel is not null
            && (
                forceModel.Count > 2
                || forceModel.Any(pair => pair.Key is not ("modelId" or "effort"))
            )
        )
            throw new InvalidDataException("forceModel accepts only modelId and effort.");
        if (
            forceModel?.ContainsKey("modelId") == true && forceModel["modelId"] is not JsonValue
            || forceModel?.ContainsKey("effort") == true && forceModel["effort"] is not JsonValue
        )
            throw new InvalidDataException(
                "forceModel values must be configured model and effort strings."
            );
        var model = forceModel?["modelId"] is JsonNode modelValue
            ? modelValue is JsonValue m && m.TryGetValue<string>(out var id) && models.Contains(id)
                ? id
                : throw new InvalidDataException("Unknown configured model key.")
            : inherited?.Model;
        // Agent mains copy stored raw selection across configuration removal. Resolution below
        // still uses the current default for effort and snapshot selection when that key is absent.
        if (preserveInheritedModel && model is not null)
            model = SessionGoal.Trim(model) is { Length: > 0 } rawModel ? rawModel : null;
        if (!preserveInheritedModel && model is not null && !models.Contains(model))
            model = null;
        var allowedEfforts =
            models.All.Count == 0 ? HostModels.Efforts : models.Resolve(model).AllowedEfforts;
        var effort = forceModel?["effort"] is JsonNode effortValue
            ? effortValue is JsonValue e
            && e.TryGetValue<string>(out var raw)
            && allowedEfforts.Contains(raw, StringComparer.Ordinal)
                ? raw
                : throw new InvalidDataException("Requested model effort is not allowed.")
            : inherited?.Effort;
        if (effort is not null && !allowedEfforts.Contains(effort, StringComparer.Ordinal))
            effort = null;
        return (model, effort);
    }

    internal string ResolveSessionReference(SessionOwner source, string requested)
    {
        var metadata =
            Catalog.Get(source.Id)
            ?? throw new InvalidDataException($"Session `{source.Id}` not found.");
        return requested switch
        {
            "<parent>" => SessionCatalog.Text(metadata["parentSessionId"]) is { Length: > 0 } parent
                ? parent
                : throw new InvalidDataException(
                    $"Cannot resolve `<parent>`: current Session `{source.Id}` has no parent Session."
                ),
            "<main>" => SessionIdentity.Build(
                SessionCatalog.Text(metadata["agent"]) ?? "main",
                "main"
            ),
            _ => requested,
        };
    }

    private async Task<bool> IdReservedAsync(string id)
    {
        await EnsureIdentityStartupAsync();
        if (Storage.Identities.IsReserved(id))
            return true;
        lock (lifecycle)
            if (
                identityMoveClaims.ContainsKey(id)
                || pendingIdentityReservations.Contains(id)
                || unresolvedIdentityMove is { } pendingMove
                    && (id == pendingMove.OldId || id == pendingMove.NewId)
            )
                return true;
        bool pending;
        lock (lifecycle)
            pending = identities.ContainsKey(id);
        if (
            pending
            || Catalog.Get(id) is not null
            || sessions.ContainsKey(id)
            || Storage.Authority.Exists(id)
        )
            return true;
        return await Storage.Archive.HasLifetimeRowsAsync(id);
    }

    private ISessionAuthority MakeStore(string id, string agent)
    {
        IdentitySlot slot;
        lock (lifecycle)
            slot =
                identities.GetValueOrDefault(id)
                ?? throw new InvalidOperationException("Session identity was not claimed.");

        return Storage.Authority.Open(
            id,
            agent,
            new SessionAuthorityCallbacks(
                PublishProjection: snapshot => PublishCatalogSnapshotAsync(snapshot, slot),
                MainFields: current => Catalog.Get(current),
                CheckLifetime: current =>
                {
                    lock (lifecycle)
                        if (
                            !identities.TryGetValue(current, out var claimed)
                            || claimed != slot
                            || slot.Retired
                        )
                            throw new InvalidOperationException(
                                "Session authority lifetime has retired."
                            );
                },
                ArchiveCommitted: OnArchiveCommitted,
                ImageBlobs: limitedImageBlobs
            )
        );
    }

    private static string Escape(string text) =>
        text.Replace("&", "&amp;", StringComparison.Ordinal)
            .Replace("<", "&lt;", StringComparison.Ordinal)
            .Replace(">", "&gt;", StringComparison.Ordinal)
            .Replace("\"", "&quot;", StringComparison.Ordinal)
            .Replace("'", "&apos;", StringComparison.Ordinal);
}
