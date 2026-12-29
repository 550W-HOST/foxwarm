using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    private enum IdentityMovePurpose
    {
        MoveSession,
        AgentConversion,
    }

    private sealed class IdentityMoveOperation(
        SessionOwner owner,
        SessionIdentityMoveRecord record,
        string[] claims
    )
    {
        internal readonly SessionOwner Owner = owner;
        internal string? Creator;
        internal JsonNode? InitialRules;
        internal bool Temporary;
        internal SkillSnapshot[]? CopySkills;
        internal string? DefaultNode;
        internal string? DefaultCwd;
        internal SessionIdentityMoveRecord Record = record;
        internal readonly string[] Claims = claims;
        internal readonly TaskCompletionSource Finished = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
    }

    internal event Action<string>? IdentityMoved;

    private readonly SemaphoreSlim identityMoveGate = new(1, 1);
    private readonly SemaphoreSlim identityStartupGate = new(1, 1);
    private readonly Dictionary<string, IdentityMoveOperation> identityMoveClaims = new(
        StringComparer.Ordinal
    );
    private readonly HashSet<string> pendingIdentityReservations = new(StringComparer.Ordinal);
    private readonly AsyncLocal<IdentityMoveOperation?> owningIdentityMove = new();
    private volatile bool identityStartupComplete;
    private SessionIdentityMoveRecord? unresolvedIdentityMove;
    internal Func<string, string, Task>? BeforeIdentityStage { get; set; }
    // The SQLite Archive file: read by the activity index, which still opens it directly, and by tests.
    internal string ArchiveDatabase => ((SqliteArchiveStore)Storage.Archive).DatabasePath;

    internal WorkspaceTools IdentityWorkspace(
        SessionOwner owner,
        string? capturedCwd = null,
        string? capturedNode = null,
        bool useLiveCwd = true
    )
    {
        var live = ExecutionPlacement(owner);
        var node = capturedNode ?? live.Node;
        var cwd =
            node == "master"
                ? capturedCwd ?? (useLiveCwd && live.Node == "master" ? live.Cwd : null)
                : null;
        return AgentWorkspace(owner.Agent, pendingWrites, owner.Id, owner, cwd);
    }

    internal bool SameAdmittedLifetime(string first, string second)
    {
        lock (lifecycle)
            return identities.TryGetValue(first, out var a)
                && identities.TryGetValue(second, out var b)
                && a == b
                && a.Owner.Task.IsCompletedSuccessfully;
    }

    internal async Task WaitForIdentityMutationAsync(string id, CancellationToken token = default)
    {
        IdentityMoveOperation? operation;
        lock (lifecycle)
            identityMoveClaims.TryGetValue(id, out operation);
        if (operation is not null && operation != owningIdentityMove.Value)
            await operation.Finished.Task.WaitAsync(token);
    }

    private void RequireIdentityAction(IEnumerable<string> ids)
    {
        foreach (var id in ids)
        {
            if (pendingIdentityReservations.Contains(id) && owningIdentityMove.Value is null)
                throw new SessionIdentityUnavailableException(
                    "This identity has a pending move. Complete identity recovery before changing it.",
                    new JsonObject { ["sessionId"] = id }
                );
            if (
                identityMoveClaims.TryGetValue(id, out var operation)
                && operation != owningIdentityMove.Value
            )
                throw new InvalidOperationException(
                    "Session identity is changing. Retry after the move finishes."
                );
            if (sessions.TryGetValue(id, out var owner))
                owner.Entry.RequireIdentityAuthority();
        }
    }

    private void RequireAgentCreation(string agent)
    {
        if (
            unresolvedIdentityMove is { OwnsAgent: true, Phase: "rolling-back" } pending
            && pending.OwnedAgent == agent
        )
            throw new InvalidOperationException(
                "This Agent directory belongs to a pending identity move. Complete identity recovery first."
            );
    }

    private async Task IdentityStageAsync(IdentityMoveOperation operation, string stage)
    {
        if (BeforeIdentityStage is { } before)
            await before(operation.Record.OldId, stage);
    }

    private void RebindIdentityOwner(SessionOwner owner, string id, string agent)
    {
        RuntimeCredentials.Revoke(owner);
        var previous = owner.Id;
        owner.AuthorityStore.RebindIdentity(id, agent);
        owner.Archive = owner.AuthorityStore.Archive;
        owner.RebindIdentity(id, agent);
        lock (lifecycle)
        {
            var slot = identities[previous];
            if (identities.TryGetValue(id, out var other) && other != slot)
                throw new InvalidOperationException("Identity target has another lifetime.");
            identities[id] = slot;
            sessions.TryRemove(previous, out _);
            sessions[id] = owner;
        }
        executor.RebindIdentity(previous, id);
        Nodes.ExecClaims.Rebind(owner);
        lock (presentationGate)
        {
            if (localVisible.Remove(previous))
                volatileSequence++;
        }
        // The old ID's Overview row leaves; the new one is marked by the owner's next change.
        Overview.SessionChanged(previous);
        Seen.Rename(previous, id);
    }

    internal Task<JsonObject> MoveIdentityAsync(
        SessionOwner caller,
        JsonObject args,
        CancellationToken token = default,
        bool modelCall = false
    ) =>
        RenameIdentityAsync(
            caller,
            args,
            IdentityMovePurpose.MoveSession,
            token,
            creator: modelCall ? caller : null
        );

    private async Task<JsonObject> RenameIdentityAsync(
        SessionOwner caller,
        JsonObject args,
        IdentityMovePurpose purpose,
        CancellationToken token = default,
        JsonNode? initialRules = null,
        bool temporary = false,
        SkillSnapshot[]? copySkills = null,
        string? defaultNode = null,
        string? defaultCwd = null,
        SessionOwner? creator = null
    )
    {
        ToolRegistry.Keys(
            args,
            [
                "sessionId",
                "newSessionId",
                "createAgent",
                "newAgentName",
                "createAgentInheritMemory",
                "parentSessionId",
            ]
        );
        await EnsureIdentityStartupAsync();
        token.ThrowIfCancellationRequested();
        caller.Entry.RequireIdentityAuthority();
        var input = SessionGoal.Trim(OptionalString(args, "sessionId") ?? caller.Id);
        if (input.Length == 0)
            input = caller.Id;
        using var use = await UseRequiredAsync(input, token);
        var owner = use.Owner;
        var old = owner.Id;
        var name = OptionalString(args, "newSessionId");
        var agentName = OptionalString(args, "newAgentName");
        var create = (OptionalBool(args, "createAgent") ?? false);
        var copy = (OptionalBool(args, "createAgentInheritMemory") ?? false);
        if (name is not null && (name.Length == 0 || name.Contains('/')))
            throw new InvalidDataException("New Session name must be nonempty without '/'.");
        if (agentName is not null)
            AgentCatalog.ValidateName(agentName);
        var targetAgent =
            SessionCreationDefaults.MoveTargetAgent(agentName, create, owner.Agent)
            ?? throw new InvalidDataException("newAgentName is required when creating an Agent.");
        // Before any revocation, stop or intent: the new Agent's name must be one it can have.
        if (create)
            AgentCatalog.ValidateNewName(targetAgent);
        if (purpose == IdentityMovePurpose.MoveSession && creator is not null)
            agents.RequireSessionTarget(creator.Agent, owner.Agent);
        if (
            purpose == IdentityMovePurpose.MoveSession
            && creator is not null
            && agents.CreatedBy(creator.Agent) is not null
            && owner.Agent != targetAgent
        )
            throw new ToolAuthorizationDeniedException(
                "Delegated Agents cannot move Sessions across Agent boundaries."
            );
        if (creator is not null && create)
            agents.RequireCreationSource(
                creator.Agent,
                owner.Agent,
                purpose == IdentityMovePurpose.AgentConversion,
                copy
            );
        using var membership = BeginAgentAdmission(owner.Agent, targetAgent, caller.Agent);
        if (create && string.IsNullOrEmpty(agentName))
            throw new InvalidDataException("newAgentName is required when creating an Agent.");
        if (!create && string.IsNullOrEmpty(name))
            throw new InvalidDataException(
                "newSessionId is required when renaming or moving to an existing Agent."
            );
        var target =
            create ? targetAgent + "/" + (name ?? "main")
            : agentName is not null || owner.Agent != "main" || input.Contains('/')
                ? targetAgent + "/" + name
            : name!;
        SessionIdentityMoveJournal.SafeId(old);
        SessionIdentityMoveJournal.SafeId(input);
        SessionIdentityMoveJournal.SafeId(target);
        if (!create && !agents.Exists(targetAgent))
            throw new InvalidDataException("Destination Agent does not exist.");
        if (
            create
            && (agents.Exists(targetAgent) || agents.DirectoryReserved(targetAgent))
        )
            throw new InvalidDataException(
                "Destination Agent already exists or its directory is reserved."
            );
        ValidateExecutionEnvironment(owner.Entry.Snapshot().AuthorityEnvelope, "", "");
        var app = models.ConfigurationOwner?.AppConfiguration;
        if (
            SessionCatalog.Flag(
                app?["sessionWorkers"] is JsonObject workers
                    ? workers["enabled"]
                    : app?["sessionWorkers"]
            )
        )
            throw new NotSupportedException(
                "Session identity move is unavailable while Session-worker placement is enabled."
            );
        new SessionDeletionWorkerStore(root).Preflight([old]);
        string? parent = null;
        var parentProvided = args.ContainsKey("parentSessionId");
        if (parentProvided)
        {
            var raw = SessionGoal.Trim(OptionalString(args, "parentSessionId") ?? "");
            if (raw.Length == 0)
                throw new InvalidDataException(
                    "parentSessionId must be a nonempty existing Session ID."
                );
            parent = Catalog.ValidateIdentityParent(old, raw);
            if (creator is not null)
                RequireParentChange(creator.Agent, owner.Id, parent);
        }
        var previousParent = owner.Metadata().ParentSessionId;
        using var accepted = TrackCreation();
        await identityMoveGate.WaitAsync(token);
        IdentityMoveOperation? operation = null;
        JsonObject result;
        var targetCreation = CreationKey(target);
        var ownedAgentCreation = create
            ? CreationKey(SessionIdentity.Build(targetAgent, "main"))
            : null;
        var targetHeld = false;
        var agentHeld = false;
        try
        {
            if (
                ownedAgentCreation is not null
                && !ReferenceEquals(ownedAgentCreation, targetCreation)
            )
            {
                await ownedAgentCreation.WaitAsync(token);
                agentHeld = true;
            }
            await targetCreation.WaitAsync(token);
            targetHeld = true;
            if (Storage.Identities.ReadPendingMove() is not null)
                throw new InvalidOperationException(
                    "A pending identity move requires recovery before another move can start."
                );
            token.ThrowIfCancellationRequested();
            if (
                create
                && (
                    agents.Exists(targetAgent)
                    || agents.DirectoryReserved(targetAgent)
                )
            )
                throw new InvalidDataException(
                    "Destination Agent already exists or its directory is reserved."
                );
            owner.Entry.RequireIdentityAuthority();
            if (owner.Id != old || !IsCurrentOwner(owner))
                throw new InvalidOperationException(
                    "Source identity changed. Retry using its current identity."
                );
            if (await IdReservedAsync(target))
                throw new InvalidDataException("Target Session ID is already reserved.");
            Storage.Identities.ValidateRename(old, target);
            deletionChannels.ValidateIdentityAuthority();
            if (ExternalRuntimeState.IsExternal(owner.Entry.Snapshot().AuthorityEnvelope))
            {
                RuntimeCredentials.Revoke(owner);
                if (owner.Processing || owner.Metadata().Busy)
                {
                    await owner.Registry.Control.StopAsync(owner.Id);
                    await owner.DrainForegroundAsync();
                }
            }
            var sourceRow = Catalog.Get(old)!;
            var aliases =
                (sourceRow["aliases"] as JsonArray)
                    ?.Select(SessionCatalog.Text)
                    .OfType<string>()
                    .ToArray()
                ?? [];
            var record = new SessionIdentityMoveRecord(
                "rolling-back",
                old,
                target,
                owner.Agent,
                aliases,
                create,
                create ? targetAgent : null,
                DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                OwnedAgentPreparation: create ? ".create-" + Guid.NewGuid().ToString("N") : null,
                PreviousAgentMetadata: create ? AgentMetadataSnapshot[targetAgent] as JsonObject : null
            );
            var children = Catalog
                .IdentityChildren(old)
                .Select(row => SessionCatalog.Text(row["id"])!)
                .ToArray();
            var claims = children
                .Concat([old, target])
                .Concat(parent is null ? [] : new[] { parent })
                .Distinct(StringComparer.Ordinal)
                .ToArray();
            operation = new(owner, record, claims)
            {
                Creator = creator?.Agent,
                InitialRules = initialRules,
                Temporary = temporary,
                CopySkills = copySkills,
                DefaultNode = defaultNode,
                DefaultCwd = defaultCwd,
            };
            lock (lifecycle)
            {
                RequireIdentityAction(claims);
                if (
                    !IsCurrentOwner(owner)
                    || identities.ContainsKey(target)
                    || claims.Any(id =>
                        deletionClaims.ContainsKey(id) || crossDeletes.ContainsKey(id)
                    )
                )
                    throw new InvalidOperationException(
                        "Identity move conflicts with another lifetime operation. Retry after it finishes."
                    );
                foreach (var id in claims)
                    identityMoveClaims[id] = operation;
            }
            await RemoveSessionApprovalRulesAsync(owner.Id);
            mcp.InvalidateOwner(owner);
            var prior = owningIdentityMove.Value;
            owningIdentityMove.Value = operation;
            try
            {
                result = await ExecuteIdentityMoveAsync(operation, input, copy);
            }
            finally
            {
                owningIdentityMove.Value = prior;
            }
        }
        finally
        {
            if (operation is not null)
                lock (lifecycle)
                {
                    foreach (var id in operation.Claims)
                        if (identityMoveClaims.GetValueOrDefault(id) == operation)
                            identityMoveClaims.Remove(id);
                    operation.Finished.TrySetResult();
                }
            if (targetHeld)
                targetCreation.Release();
            if (agentHeld)
                ownedAgentCreation!.Release();
            identityMoveGate.Release();
        }
        // Run ownership is literal. Release reservations on the moved parent promptly.
        if (owner.Entry.Snapshot().Meta[SessionSaveLane.Listeners] is JsonObject listening)
            foreach (var (id, _) in listening)
                SignalListener(id);
        if (briefFiles.TryRemove(old, out var previousBrief)
            && SessionWait.Text(Catalog.Get(owner.Id)?["briefPath"]) is { } briefPath)
        {
            WatchBrief(owner.Id, owner.Agent, briefPath);
            await RefreshBriefAsync(owner.Id);
            if (previousBrief.Agent != owner.Agent)
                result["brief"] = $"The brief binding {briefPath} now refers to {owner.Agent}'s folder; copy the file there or bind another one.";
        }
        return await FinishMoveParentAsync(owner, result, previousParent, parentProvided, parent);
    }

    private async Task<JsonObject> FinishMoveParentAsync(
        SessionOwner owner,
        JsonObject result,
        string? previousParent,
        bool parentProvided,
        string? parent
    )
    {
        result["previousParentSessionId"] = previousParent;
        result["parentSessionId"] = owner.Metadata().ParentSessionId;
        if (parentProvided)
        {
            result["requestedParentSessionId"] = parent;
            try
            {
                await ChangePresentationAsync(catalog => catalog.SetParentAsync(owner.Id, parent));
            }
            catch (Exception error)
            {
                result["parentUpdateError"] = error.Message;
            }
            result["parentSessionId"] = owner.Metadata().ParentSessionId;
        }
        return result;
    }

    private async Task<JsonObject> ExecuteIdentityMoveAsync(
        IdentityMoveOperation operation,
        string input,
        bool copyMemory
    )
    {
        // Repair resolves canonical Archive locators. Do not move those sources underneath it.
        await Vector.WaitForInitializationAsync();
        var owner = operation.Owner;
        var record = operation.Record;
        var binding = owner.Entry.WithState(state => state.AuthorityEnvelope["acpBinding"]?.DeepClone());
        var recipients = owner.Entry.WithState(state => state.Meta[SessionTurnResult.Recipients]?.DeepClone());
        var aliases = record
            .OldAliases.Concat([record.OldId, input])
            .Where(id => id != record.NewId)
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        var details = new JsonObject
        {
            ["oldSessionId"] = record.OldId,
            ["targetSessionId"] = record.NewId,
            ["targetAgent"] = record.TargetAgent,
            ["createdAgent"] = record.OwnsAgent,
            ["aliases"] = new JsonArray(
                aliases.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
            ),
            ["stage"] = "intent",
            ["identityCommitted"] = false,
        };
        var mutated = false;
        var vectorMoved = false;
        var committed = false;
        string[] children = [];
        unresolvedIdentityMove = record;
        try
        {
            Storage.Identities.WritePendingMove(record);
            if (record.OwnsAgent)
            {
                await IdentityStageAsync(operation, "before-agent-copy");
                await agents.CreateAsync(
                    record.OwnedAgent!,
                    createdBy: operation.Creator,
                    rules: operation.InitialRules,
                    temporary: operation.Temporary,
                    defaultNode: operation.DefaultNode,
                    defaultCwd: operation.DefaultCwd,
                    preparationName: record.OwnedAgentPreparation,
                    publication: published =>
                    {
                        record = record with { AgentDirectoryPublished = published };
                        operation.Record = record;
                    }
                );
                if (copyMemory)
                    await agents.CopyIdentityMemoryAsync(record.OldAgent, record.OwnedAgent!);
                await CopyAgentSkillsAsync(record.OwnedAgent!, operation.CopySkills);
                await IdentityStageAsync(operation, "after-agent-copy");
            }
            await owner.Entry.SaveLane.MutateIdentityAsync(async () =>
            {
                owner.Entry.RequireIdentityAuthority();
                await PrepareLegacyGoalBeforeIdentityAsync(owner);
                await IdentityStageAsync(operation, "before-mutation");
                mutated = true;
                details["stage"] = "paths";
                Storage.Identities.MoveArtifacts(
                    record.OldId,
                    record.NewId,
                    record.Version,
                    Storage.Authority.MoveIdentity
                );
                details["pathsMoved"] = true;
                details["stage"] = "archive";
                Storage.Archive.RenameIdentity(record.OldId, record.NewId);
                details["archiveMoved"] = true;
                vectorMoved = true;
                await Vector.RenameAsync(record.OldId, record.NewId);
                RebindIdentityOwner(owner, record.NewId, record.TargetAgent);
                owner.Entry.WithState(state =>
                {
                    if (record.OldAgent != record.TargetAgent)
                    {
                        state.AuthorityEnvelope.Remove("acpBinding");
                        state.Meta.Remove(SessionTurnResult.Recipients);
                    }
                    state.AuthorityEnvelope["aliases"] = new JsonArray(
                        aliases.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
                    );
                    if (
                        SessionCatalog.Text(state.AuthorityEnvelope["parentSessionId"])
                        == record.OldId
                    )
                        state.AuthorityEnvelope["parentSessionId"] = record.NewId;
                });
                await IdentityStageAsync(operation, "before-target-persistence");
                details["stage"] = "target-authority";
                await owner.AuthorityStore.PersistIdentitySnapshotAsync(owner.Entry.Snapshot());
                details["targetAuthorityWritten"] = true;
                await IdentityStageAsync(operation, "after-target-persistence");
                details["stage"] = "catalog";
                children = Catalog.RewriteIdentity(
                    record.OldId,
                    record.NewId,
                    record.TargetAgent,
                    aliases
                );
                details["catalogMoved"] = true;
                deletionChannels.RewriteIdentity(record.OldId, record.NewId);
                details["channelsMoved"] = true;
                record = record with { Phase = "finishing" };
                operation.Record = record;
                Storage.Identities.WritePendingMove(record);
                unresolvedIdentityMove = record;
                await IdentityStageAsync(operation, "before-alias-commit");
                details["stage"] = "alias";
                try
                {
                    await Storage.Identities.CommitRenameAsync(record.OldId, record.NewId);
                }
                catch (ArchiveIdentityCommittedException)
                {
                    committed = true;
                    throw;
                }
                committed = true;
                details["identityCommitted"] = true;
                await IdentityStageAsync(operation, "after-alias-commit");
                if (record.OwnsAgent)
                    await agents.CompleteIdentityOwnedAsync(
                        record.OwnedAgent!,
                        record.OwnedAgentPreparation
                    );
                Storage.Identities.ClearPendingMove();
                unresolvedIdentityMove = null;
            });
        }
        catch (Exception failure)
        {
            details["identityCommitted"] = committed;
            if (record.OwnsAgent)
                details["agentDirectoryPublished"] = record.AgentDirectoryPublished;
            details["error"] = failure.Message;
            details["failure"] = failure.Message;
            if (failure is AgentIdentityCleanupException manualFailure)
            {
                details["manualInterventionRequired"] = true;
                details["recoveryRequired"] = true;
                details["residualPaths"] = new JsonArray(
                    manualFailure.Paths.Select(path => (JsonNode?)JsonValue.Create(path)).ToArray()
                );
            }
            if (committed)
                throw new SessionIdentityMoveException(
                    "Identity move committed, but a later step failed.",
                    details,
                    failure
                );
            var errors = new List<Exception>();
            try
            {
                record = record with { Phase = "rolling-back" };
                Storage.Identities.WritePendingMove(record);
                unresolvedIdentityMove = record;
            }
            catch (Exception error)
            {
                errors.Add(error);
            }
            if (errors.Count == 0 && mutated)
            {
                await owner.Entry.SaveLane.MutateIdentityAsync(async () =>
                {
                    async Task Attempt(Func<Task> action)
                    {
                        try
                        {
                            await action();
                        }
                        catch (Exception error)
                        {
                            errors.Add(error);
                        }
                    }
                    if (vectorMoved)
                        await Attempt(() => Vector.RenameAsync(record.NewId, record.OldId));
                    await Attempt(async () =>
                    {
                        await IdentityStageAsync(operation, "reverse-archive");
                        Storage.Archive.RenameIdentity(record.NewId, record.OldId);
                    });
                    await Attempt(() =>
                    {
                        Storage.Identities.MoveArtifacts(
                            record.NewId,
                            record.OldId,
                            record.Version,
                            Storage.Authority.MoveIdentity
                        );
                        return Task.CompletedTask;
                    });
                    await Attempt(() =>
                    {
                        RebindIdentityOwner(owner, record.OldId, record.OldAgent);
                        owner.Entry.WithState(state =>
                        {
                            if (binding is not null)
                                state.AuthorityEnvelope["acpBinding"] = binding;
                            if (recipients is not null)
                                state.Meta[SessionTurnResult.Recipients] = recipients;
                            state.AuthorityEnvelope["aliases"] = new JsonArray(
                                record
                                    .OldAliases.Select(id => (JsonNode?)JsonValue.Create(id))
                                    .ToArray()
                            );
                        });
                        return Task.CompletedTask;
                    });
                    await Attempt(() =>
                    {
                        if (Catalog.Get(record.NewId) is not null)
                            Catalog.RewriteIdentity(
                                record.NewId,
                                record.OldId,
                                record.OldAgent,
                                record.OldAliases
                            );
                        return Task.CompletedTask;
                    });
                    await Attempt(() =>
                    {
                        deletionChannels.RewriteIdentity(record.NewId, record.OldId);
                        return Task.CompletedTask;
                    });
                    await Attempt(() =>
                        owner.AuthorityStore.PersistIdentitySnapshotAsync(owner.Entry.Snapshot())
                    );
                    if (errors.Count > 0)
                        MarkIdentityUnavailable(operation, details, new AggregateException(errors));
                });
            }
            else if (mutated)
                MarkIdentityUnavailable(operation, details, new AggregateException(errors));
            if (errors.Count == 0)
            {
                try
                {
                    if (record.OwnsAgent)
                        await RemoveMoveOwnedAgentAsync(record);
                    Storage.Identities.ClearPendingMove();
                    unresolvedIdentityMove = null;
                }
                catch (Exception error)
                {
                    errors.Add(error);
                }
            }
            if (errors.Count > 0)
            {
                lock (lifecycle)
                {
                    pendingIdentityReservations.Add(record.OldId);
                    pendingIdentityReservations.Add(record.NewId);
                }
                details["recoveryRequired"] = true;
                var unverified = errors
                    .OfType<AgentIdentityCleanupException>()
                    .SelectMany(error => error.Paths)
                    .Distinct(StringComparer.Ordinal)
                    .ToArray();
                if (unverified.Length > 0)
                {
                    details["manualInterventionRequired"] = true;
                    details["residualPaths"] = new JsonArray(
                        unverified.Select(path => (JsonNode?)JsonValue.Create(path)).ToArray()
                    );
                }
                if (record.OwnsAgent)
                {
                    details["targetAgentDirectory"] = agents.FolderLocation(record.OwnedAgent!);
                    details["agentMetadataPath"] = Path.Combine(root, "state", "agents.json");
                    if (record.OwnedAgentPreparation is not null && agents.PhysicalFolders)
                        details["agentPreparationDirectory"] = agents.PreparationPath(
                            record.OwnedAgentPreparation
                        );
                }
                details["rollbackErrors"] = new JsonArray(
                    errors.Select(error => (JsonNode?)JsonValue.Create(error.Message)).ToArray()
                );
                if (mutated && !owner.Entry.IdentityAvailable)
                    throw new SessionIdentityMoveException(
                        "Identity move failed; this lifetime requires identity recovery before further writes or effects.",
                        details,
                        failure
                    );
                throw new SessionIdentityMoveException(
                    "Identity move failed; its cleanup remains pending.",
                    details,
                    failure
                );
            }
            lock (lifecycle)
                if (
                    identities.TryGetValue(record.NewId, out var attempted)
                    && attempted.Owner.Task.IsCompletedSuccessfully
                    && ReferenceEquals(attempted.Owner.Task.Result, owner)
                )
                    identities.Remove(record.NewId);
            details["rolledBack"] = true;
            throw new SessionIdentityMoveException(
                "Identity move failed and was rolled back.",
                details,
                failure
            );
        }
        details.Remove("stage");
        details["identityCommitted"] = true;
        details["updatedChildren"] = new JsonArray(
            children.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
        );
        try
        {
            IdentityMoved?.Invoke(record.OldId);
            Catalog.NotifyIdentityChanged();
            await PendingBindingChecks().ConfigureAwait(false);
            owner.PublishStateChanged();
        }
        catch (Exception error)
        {
            throw new SessionIdentityMoveException(
                "Identity move committed, but its notification failed.",
                details,
                error
            );
        }
        return details;
    }

    private void MarkIdentityUnavailable(
        IdentityMoveOperation operation,
        JsonObject details,
        Exception error
    )
    {
        details["recoveryRequired"] = true;
        var unavailable = new SessionIdentityUnavailableException(
            "Session authority is unavailable until pending identity recovery completes.",
            details,
            error
        );
        operation.Owner.AuthorityStore.MarkIdentityUnavailable(unavailable);
        operation.Owner.Entry.MarkIdentityUnavailable(unavailable);
    }
}
