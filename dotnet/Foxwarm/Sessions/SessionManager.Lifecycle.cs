using System.Globalization;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed record ClearHistoryResult(
    bool Cleared,
    bool RequiresRetry,
    bool AbortedInFlight,
    int DroppedQueueItems = 0
);

/// <summary>`Refused` is "running" or "changed", with nothing deleted.</summary>
internal sealed record SelectedDeletion(string? Refused, int Deleted = 0, int Remaining = 0);

internal sealed partial class SessionManager
{
    /// <summary>
    /// Deletes chosen messages and summaries while no turn runs. A waiting Session is not running.
    /// The history rewrite retires a background compaction's snapshot like any other.
    /// </summary>
    public async Task<SelectedDeletion> DeleteSelectedAsync(
        SessionOwner owner,
        IReadOnlySet<long> messages,
        IReadOnlySet<long> blocks,
        long historyVersion
    )
    {
        if (!Accepting)
            throw new HostShuttingDownException();
        ExternalRuntimeState.RequireFoxwarm(owner, "Deleting selected messages");
        using var mutation = BeginOwnerMutation(owner);
        if (!owner.Entry.TryBeginHistoryMutation(out var busy, out _))
            return new("running");
        try
        {
            if (busy)
                return new("running");
            return await owner.Entry.SaveLane.DeleteSelectedAsync(messages, blocks, historyVersion) is { } result
                ? new(null, result.Deleted, result.Remaining)
                : new("changed");
        }
        finally
        {
            owner.Entry.EndHistoryMutation(!busy);
            ResumeAfterHistoryMutation(owner);
        }
    }

    private void ResumeAfterHistoryMutation(SessionOwner owner)
    {
        if (
            Accepting
            && !owner.Entry.WithState(state => state.Busy || state.Stopping)
            && owner.Registry.HasRunnableWork(owner.Entry)
        )
            _ = owner.StartProcessing();
    }

    public async Task<ClearHistoryResult> ClearAsync(SessionOwner owner)
    {
        if (!Accepting)
            throw new HostShuttingDownException();
        using var mutation = BeginOwnerMutation(owner);
        if (!owner.Entry.TryBeginHistoryMutation(out var busy, out var captured))
            throw new InvalidOperationException("Session history change is already in progress.");
        captured = captured.Where(item => item.ScriptRunId is null).ToArray();
        try
        {
            if (busy)
            {
                await owner.Entry.SaveLane.DropCapturedQueueAsync(captured);
                var stop = await owner.Registry.Control.StopAsync(owner.Id);
                return new(false, true, stop.AbortedInFlight, captured.Length);
            }
            await owner.Compactor.StopAsync();
            await owner.Entry.SaveLane.ClearHistoryAsync(
                captured,
                owner.Archive.EffectiveBlockHighWater
            );
            return new(true, false, false);
        }
        finally
        {
            owner.Entry.EndHistoryMutation(!busy);
            ResumeAfterHistoryMutation(owner);
        }
    }

    public async Task<SessionOwner> ForkAsync(
        SessionOwner parent,
        string? suffix = null,
        bool childMode = false,
        string? displayName = null
    )
    {
        ExternalRuntimeState.RequireFoxwarm(parent, "Fork");
        suffix ??= "fork";
        ValidateForkSuffix(suffix);
        using var operation = TrackCreation();
        using var mutation = BeginOwnerMutation(parent);
        var gate = CreationKey(
            childMode && parent.Id.Split('/').Last() == "main"
                ? SessionIdentity.Build(parent.Agent, suffix)
                : parent.Id + "_" + suffix
        );
        await gate.WaitAsync();
        try
        {
            return (
                await ForkLockedAsync(
                    parent,
                    suffix,
                    childMode,
                    displayName,
                    null,
                    userInitiated: true
                )
            ).Owner;
        }
        finally
        {
            gate.Release();
        }
    }

    private static void ValidateForkSuffix(string suffix)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(suffix, "^[a-zA-Z0-9_-]+$"))
            throw new InvalidDataException(
                "Fork suffix must use only letters, numbers, hyphens and underscores."
            );
    }

    /// <summary>
    /// Creates a fork. For a model-created fork, <paramref name="creatorCallId"/> names the
    /// creating tool call in the copied tail; when that call is present the child receives its
    /// own result for it and can read the call's instruction directly (CallVisible).
    /// </summary>
    private async Task<(
        SessionOwner Owner,
        bool CallVisible,
        CreationModelPlan ModelPlan
    )> ForkLockedAsync(
        SessionOwner parent,
        string suffix,
        bool childMode,
        string? displayName,
        JsonObject? forceModel,
        string? taskId = null,
        bool userInitiated = false,
        string? initialNode = null,
        string? creatorCallId = null,
        bool instructed = false,
        JsonObject? suggestedModel = null,
        // The model call whose script created this fork, when a script did (D-lifecycle-fork-dual-return).
        string? scriptRootCallId = null,
        // As in CreateNamedLockedAsync, a chosen directory replaces the Agent's default.
        string? initialCwd = null
    )
    {
        ExternalRuntimeState.RequireFoxwarm(parent, "Fork");
        using var membership = BeginAgentAdmission(parent.Agent);
        if (!Accepting)
            throw new HostShuttingDownException();
        var original = await parent.Entry.SaveLane.CaptureForkAsync(
            parent.Archive.EffectiveBlockHighWater
        );
        var baseId =
            childMode && parent.Id.Split('/').Last() == "main"
                ? SessionIdentity.Build(parent.Agent, suffix)
                : parent.Id + "_" + suffix;
        ValidateNewSessionName(baseId.Split('/').Last());
        var id = baseId;
        for (var serial = 2; await IdReservedAsync(id); serial++)
            id = baseId + "_" + serial.ToString(CultureInfo.InvariantCulture);
        var tailCalls =
            original.History.LastOrDefault()?.ToJson() is JsonObject tail
            && SessionWait.Text(tail["role"]) == "model"
                ? (tail["parts"] as JsonArray ?? [])
                    .OfType<JsonObject>()
                    .Select(part => part["functionCall"])
                    .OfType<JsonObject>()
                    .ToArray()
                : [];
        var creator =
            childMode && !userInitiated && !string.IsNullOrEmpty(creatorCallId)
                ? Array.FindIndex(tailCalls, call => SessionWait.Text(call["id"]) == creatorCallId)
                : -1;
        var callVisible = creator >= 0;
        // A script's create call is not a model call; the script's own call is closed with a
        // result that says the script created this fork. Its instruction arrives as a message.
        var scriptRoot =
            creator < 0 && childMode && !userInitiated && !string.IsNullOrEmpty(scriptRootCallId)
                ? Array.FindIndex(tailCalls, call => SessionWait.Text(call["id"]) == scriptRootCallId)
                : -1;
        CreationModelPlan? modelPlan = null;
        var created = await WithCreationIdentityAsync(
            id,
            async () =>
            {
                modelPlan = PlanCreationModel(
                    original.AuthorityEnvelope,
                    forceModel,
                    suggestedModel
                );
                var settings = ValidateModelSettings(modelPlan.Inherited, modelPlan.Force);
                var envelope = new JsonObject
                {
                    ["agent"] = parent.Agent,
                    ["parentSessionId"] = parent.Id,
                    ["promptCacheKey"] = original.AuthorityEnvelope["promptCacheKey"]?.DeepClone(),
                    ["persistentMemorySnapshot"] = original
                        .AuthorityEnvelope["persistentMemorySnapshot"]
                        ?.DeepClone(),
                    ["nextBlockId"] = original.AuthorityEnvelope["nextBlockId"]?.DeepClone(),
                };
                foreach (
                    var field in new[]
                    {
                        "systemPromptFiles",
                        "pruningEstimate",
                        "verbose",
                        "currentNode",
                        AgentMemory.ProfileKey,
                        AgentMemory.WebSearchKey,
                    }
                )
                    if (original.AuthorityEnvelope.ContainsKey(field))
                        envelope[field] = original.AuthorityEnvelope[field]?.DeepClone();
                DeletedHistory.Read(original.AuthorityEnvelope).Write(envelope);
                // A fork stays in its Agent, so it follows the parent's current Node.
                envelope["currentNode"] = initialNode ?? CurrentNode(parent);
                if (
                    agents.DefaultCwdFor(parent.Agent, SessionWait.Text(envelope["currentNode"])) is
                    { } defaultCwd
                )
                    envelope["cwd"] = defaultCwd;
                if (initialCwd is not null)
                    envelope["cwd"] = initialCwd;
                if (displayName is not null)
                    envelope["displayName"] = displayName;
                // The child reads its instruction from the copied call instead of a delivered
                // parent message, so record the report boundary that delivery would have set.
                if (callVisible && instructed && taskId is null)
                    envelope["childHandoffState"] = new JsonObject
                    {
                        ["boundary"] = "report-required",
                        ["resolved"] = false,
                    };
                if (settings.Model is not null)
                    envelope["model"] = models.Canonical(settings.Model);
                if (settings.Effort is not null)
                    envelope["effort"] = settings.Effort;
                var meta = new JsonObject
                {
                    ["lastMessageTime"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                    ["messageCount"] = original.History.Count,
                };
                var copied = new SessionSnapshot(
                    id,
                    original.History,
                    [],
                    false,
                    null,
                    false,
                    meta,
                    original.NextMessageSeq,
                    0,
                    envelope
                );
                var store = MakeStore(id, parent.Agent);
                var owner = MakeSession(id, parent.Agent, store);
                owner.Registry.Add(id, copied);
                BindMutations(owner);
                var branch = store.Archive.EnsureBranch(
                    parent.Id,
                    Math.Max(0, original.NextMessageSeq - 1),
                    Math.Max(0, (CompactCandidateBuilder.Number(envelope["nextBlockId"]) ?? 1) - 1)
                );
                var committed = false;
                try
                {
                    try
                    {
                        await Vector.ForkAsync(id);
                    }
                    catch
                    {
                        VectorDiagnostic("VECTOR_FORK_BASELINE_FAILED", id);
                    }
                    var suffixRows = new List<JsonObject>();
                    if (tailCalls.Length > 0)
                        suffixRows.Add(
                            new JsonObject
                            {
                                ["role"] = "tool",
                                ["parts"] = new JsonArray(
                                    tailCalls
                                        .Select(
                                            (call, index) =>
                                                (JsonNode)
                                                    new JsonObject
                                                    {
                                                        ["functionResponse"] = new JsonObject
                                                        {
                                                            ["tool_use_id"] = call["id"]
                                                                ?.DeepClone(),
                                                            ["name"] = call["name"]?.DeepClone(),
                                                            ["response"] = new JsonObject
                                                            {
                                                                ["output"] =
                                                                    index == creator
                                                                        ? SessionBoundary.ForkChildResult(
                                                                            parent.Id,
                                                                            id,
                                                                            taskId,
                                                                            instructed
                                                                        )
                                                                    : index == scriptRoot
                                                                        ? SessionBoundary.ForkScriptCall(
                                                                            parent.Id,
                                                                            id
                                                                        )
                                                                        : SessionBoundary.ForkSkippedCall(
                                                                            parent.Id
                                                                        ),
                                                            },
                                                        },
                                                    }
                                        )
                                        .ToArray()
                                ),
                            }
                        );
                    suffixRows.Add(
                        SystemRow(
                            SessionBoundary.Identity(
                                parent.Id,
                                id,
                                inherited: true,
                                SessionBoundary.Placement(envelope, Capabilities.MasterNode),
                                Clock.Zone
                            )
                        )
                    );
                    suffixRows.Add(
                        SystemRow(
                            userInitiated || !childMode
                                ? $"This session was manually forked by the user from session `{parent.Id}`. Your current session ID is `{id}`. The parent relationship records the source of the inherited context; it does not itself assign work or require a completion report. Follow the user's instructions in this session."
                                : $"You are a child session forked from parent session `{parent.Id}`. Your current session ID is `{id}`. "
                                    + SessionBoundary.Completion(parent.Id, taskId)
                        )
                    );
                    await AppendOwnedRowsAsync(owner, suffixRows);
                    committed = true;
                    await PublishCreatedAsync(owner);
                    return owner;
                }
                catch (AuthorityCommittedException error)
                {
                    committed = true;
                    await PublishCreatedAsync(owner);
                    throw new CommittedSessionCreationException(
                        id,
                        $"Forked Session '{id}' was committed but a later durability step failed.",
                        error
                    );
                }
                catch (Exception error)
                {
                    if (committed || ReferenceEquals(Find(id), owner))
                        throw new CommittedSessionCreationException(
                            id,
                            $"Forked Session '{id}' was committed but publication failed.",
                            error
                        );
                    try
                    {
                        await CompensateCreatedBranchAsync(store, branch);
                    }
                    catch (Exception cleanup)
                    {
                        throw new AggregateException(
                            "Fork creation failed and owned branch compensation also failed.",
                            error,
                            cleanup
                        );
                    }
                    throw;
                }
            }
        );
        return (created, callVisible, modelPlan!);
    }

    private async Task CompensateCreatedBranchAsync(
        ISessionAuthority store,
        ArchiveBranch? branch
    )
    {
        try
        {
            await Vector.ResetAsync(store.SessionId);
        }
        catch
        {
            VectorDiagnostic("VECTOR_DERIVED_RESET_FAILED", store.SessionId);
        }
        store.Archive.RollbackInsertedBranch(branch);
    }

    /// <summary>
    /// Creates a fresh Session under an existing canonical parent for a direct user request.
    /// It copies no history, starts no turn and records only its opening boundary.
    /// </summary>
    public async Task<SessionOwner> CreateUserChildAsync(
        string agentName,
        string? sessionName,
        string parentSessionId,
        string runtime = "foxwarm",
        Action? beforeCreation = null,
        string? initialCwd = null
    )
    {
        using var parentUse = await UseRequiredAsync(parentSessionId);
        var parent = parentUse.Owner;
        return await CreateNamedAsync(
            agentName,
            sessionName,
            null,
            null,
            initialNode: SessionCreationDefaults.InitialNode(
                null,
                agentName,
                parent.Agent,
                CurrentNode(parent)
            ),
            parentSessionId: parentSessionId,
            runtime: runtime,
            beforeCreation: beforeCreation,
            initialCwd: initialCwd,
            userChild: true
        );
    }

    // Commit the opening as the first save, before publication can retire a cold child.
    private Task AppendUserChildOpeningAsync(SessionOwner child, string parentId) =>
        AppendOwnedRowsAsync(
            child,
            [
                SystemRow(
                    SessionBoundary.UserChildCreated(
                        parentId,
                        child.Id,
                        child.Entry.WithState(SessionBoundary.Placement),
                        Clock.Zone
                    )
                ),
                SystemRow(SessionBoundary.UserChildNotice(parentId)),
            ]
        );

    private static JsonObject SystemRow(string text) =>
        new()
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject { ["system"] = text }),
        };

    private static async Task AppendOwnedRowsAsync(
        SessionOwner owner,
        IReadOnlyList<JsonObject> supplied
    )
    {
        await owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
        {
            var next = state.NextMessageSeq;
            var rows = supplied
                .Select(row =>
                {
                    var copy = (JsonObject)row.DeepClone();
                    var meta = copy["__meta"] as JsonObject ?? new JsonObject();
                    meta["seq"] = next++;
                    meta["timestamp"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    copy["__meta"] = meta;
                    InputWrapperMetadata.StampSequence(copy);
                    return copy;
                })
                .ToArray();
            var snapshot = state.Snapshot();
            var meta = (JsonObject)snapshot.Meta.DeepClone();
            meta["messageCount"] = snapshot.History.Count + rows.Length;
            return new CanonicalAppendPreparation(
                snapshot with
                {
                    History = snapshot.History.AppendJson(rows),
                    Meta = meta,
                    NextMessageSeq = next,
                },
                rows,
                live =>
                {
                    live.History.AddRange(rows.Select(row => (JsonObject)row.DeepClone()));
                    live.NextMessageSeq = next;
                    live.Meta["messageCount"] = live.History.Count;
                }
            );
        });
        owner.Entry.InvokeCommitted(owner.Entry.Snapshot());
    }

    public async Task NotifyManualForkAsync(
        SessionOwner parent,
        SessionOwner child,
        string? initialMessage
    )
    {
        var text = SessionBoundary.ManualForkNotice(parent.Id, child.Id, initialMessage, Clock.Zone);
        if (parent.Entry.Snapshot().Busy)
            await parent.Registry.Ingress.EnqueueAsync(
                parent.Id,
                new QueueItem(QueueItemType.User, [new JsonObject { ["system"] = text }])
            );
        else
            await AppendOwnedRowsAsync(parent, [SystemRow(text)]);
    }
}
