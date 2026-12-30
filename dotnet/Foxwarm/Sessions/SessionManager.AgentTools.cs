using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal async Task<(JsonObject Response, bool Finish)> ExecuteAgentToolAsync(
        SessionOwner source,
        string name,
        JsonObject? args,
        CancellationToken cancellationToken = default,
        Action<SessionDelivery>? sessionMessageDelivered = null,
        string? toolScriptRunId = null,
        string? modelCallId = null,
        string? scriptRootCallId = null,
        string? listener = null,
        JsonObject? automation = null
    )
    {
        var previous = semanticCaller.Value;
        semanticCaller.Value = cancellationToken;
        try
        {
            return await ExecuteAgentToolCoreAsync(
                source,
                name,
                args,
                sessionMessageDelivered,
                toolScriptRunId,
                modelCallId,
                scriptRootCallId,
                listener,
                automation
            );
        }
        finally
        {
            semanticCaller.Value = previous;
        }
    }

    private async Task<(JsonObject Response, bool Finish)> ExecuteAgentToolCoreAsync(
        SessionOwner source,
        string name,
        JsonObject? args,
        Action<SessionDelivery>? sessionMessageDelivered,
        string? toolScriptRunId,
        string? modelCallId,
        string? scriptRootCallId,
        string? listener,
        JsonObject? automation
    )
    {
        try
        {
            if (args is null)
                throw new InvalidDataException("Tool arguments must be an object.");
            JsonObject? copiedRules = null;
            var token = semanticCaller.Value ?? CancellationToken.None;
            SkillSnapshot[]? copies = null;
            if (name == "create_agent" && args.ContainsKey("copySkills"))
            {
                foreach (var skill in SkillNames(args))
                    await AuthorizeToolAsync(source, LoadForCopy(skill), null, token);
                copies = await ModelSkillCopiesAsync(source, args);
            }
            await AuthorizeToolAsync(
                source,
                new(name, "builtin", name, args),
                null,
                token,
                observe: assessment => copiedRules = assessment.Request.CopiedRules,
                paths: copies is null ? null : SkillCopyPaths(args, copies)
            );
            if (
                name is "send_to_session" or "create_child_session"
                && args.ContainsKey("afterSend")
            )
                throw new InvalidDataException(
                    "afterSend was renamed to currentSessionTurnAction. Use continue, end_turn (formerly finish), or wait."
                );
            switch (name)
            {
                case "export_agent":
                {
                    Keys(args, ["agentName", "out", "journal", "wait"], ["agentName", "out"]);
                    var wait = SessionWait.Number(args["wait"]) ?? 0;
                    if (
                        !double.IsFinite(wait)
                        || wait < 0
                        || wait > TimeSpan.MaxValue.TotalSeconds - 1
                    )
                        throw new InvalidDataException("Invalid wait in seconds.");
                    return (
                        await ExportAgentAsync(
                            RequiredString(args, "agentName"),
                            RequiredString(args, "out"),
                            (bool?)args["journal"] ?? false,
                            TimeSpan.FromSeconds(wait),
                            semanticCaller.Value ?? default,
                            source,
                            args
                        ),
                        false
                    );
                }
                case "unfreeze_agent":
                {
                    Keys(args, ["agentName"], ["agentName"]);
                    await UnfreezeAgentAsync(
                        RequiredString(args, "agentName"),
                        semanticCaller.Value ?? default
                    );
                    return (Output("Agent unfrozen."), false);
                }
                case "move_session":
                {
                    var warnings = new List<string>();
                    if (SessionCatalog.Flag(args["createAgent"]))
                        AddGlobalRuleWarning(warnings, source.Agent);
                    var moved = await MoveIdentityAsync(source, args, semanticCaller.Value ?? default, modelCall: true);
                    if (warnings.Count > 0)
                        moved["warnings"] = new JsonArray(warnings.Select(text => (JsonNode?)text).ToArray());
                    return (moved, false);
                }
                case "delete_session":
                {
                    Keys(args, ["sessionId"], ["sessionId"]);
                    if (!IsCurrentOwner(source))
                        throw new SessionDeletionException(
                            "Cannot delete a session without current session context.",
                            "SESSION_DELETE_SOURCE_NOT_FOUND",
                            404
                        );
                    // A Session reference is trimmed as its authorization target is.
                    var requested = SessionGoal.Trim(RequiredString(args, "sessionId"));
                    var result = await DeleteAsync(requested, source: source);
                    return (Output(DeleteToolText(requested, result)), false);
                }
                case "set_agent_rules":
                {
                    Keys(args, ["agentName", "rules"], ["agentName", "rules"]);
                    if (args["rules"] is not (JsonArray or JsonObject))
                        throw new InvalidDataException(
                            "rules must be an array or a { script, data? } object."
                        );
                    await SetAgentRulesAsync(source, args);
                    return (Output("Agent rules replaced."), false);
                }
                case "create_agent":
                {
                    Keys(
                        args,
                        [
                            "agentName",
                            "createMainSession",
                            "inherit",
                            "inheritMemory",
                            "sourceSessionId",
                            "convertSession",
                            "copySkills",
                            "temporary",
                            "rulesFrom",
                            "rules",
                            "defaultNode",
                            "defaultCwd",
                            "displayName",
                            "description",
                        ],
                        ["agentName"]
                    );
                    var nameValue = RequiredString(args, "agentName");
                    var displayName = AgentCatalog.NormalizeDisplayName(
                        OptionalString(args, "displayName")
                    );
                    var description = AgentCatalog.NormalizeDescription(
                        OptionalString(args, "description")
                    );
                    if (args.ContainsKey("rules") && args["rules"] is not (JsonArray or JsonObject))
                        throw new InvalidDataException(
                            "rules must be an array or a { script, data? } object."
                        );
                    var localRules = args["rules"];
                    var warnings = new List<string>();
                    if (args.ContainsKey("rulesFrom"))
                    {
                        if (localRules is not null)
                            throw new InvalidDataException("Supply either rules or rulesFrom.");
                        var origin = RequiredString(args, "rulesFrom").Trim();
                        AgentCatalog.ValidateName(origin);
                        var snapshot = agents.MetadataSnapshot();
                        var creators = agents.CreatorChainIn(source.Agent, snapshot);
                        var ancestors = agents.CreatorChainIn(origin, snapshot)
                            .Where(id => id != origin && !creators.Contains(id)
                                && AgentRulePolicy.HasLocalLayer(snapshot[id]?["rules"]))
                            .ToArray();
                        if (ancestors.Length > 0)
                            warnings.Add($"Local layers of {origin}'s creators were not copied: {string.Join(", ", ancestors)}.");
                        localRules = copiedRules?["rules"]
                            ?? throw new InvalidDataException("Missing authorized rule source.");
                        if (origin != source.Agent)
                            AddGlobalRuleWarning(warnings, origin);
                    }
                    AddGlobalRuleWarning(warnings, source.Agent);
                    _ = await AgentRulePolicy.ParseAsync(localRules ?? new JsonArray());
                    var defaultNode = OptionalString(args, "defaultNode");
                    if (defaultNode is not null)
                        Foxwarm.Nodes.NodeProviderRegistry.ValidateId(defaultNode);
                    var defaultCwd = OptionalString(args, "defaultCwd");
                    AgentCatalog.ValidateDefaultCwd(defaultCwd);
                    var temporary = OptionalBool(args, "temporary") ?? false;
                    var createMain = OptionalBool(args, "createMainSession") ?? true;
                    var convert = OptionalBool(args, "convertSession") ?? false;
                    if (convert && !createMain)
                        throw new InvalidDataException(
                            "convertSession requires createMainSession=true."
                        );
                    var copyMemory = OptionalBool(args, "inheritMemory") ?? false;
                    var sourceSelection = SessionCreationDefaults.CreationSource(
                        OptionalString(args, "sourceSessionId"),
                        source.Id
                    );
                    var sourceId = sourceSelection.Caller ? null : sourceSelection.Id;
                    var inherit = AgentCatalog.InheritName(OptionalString(args, "inherit"));
                    if (inherit is not null && !agents.Exists(inherit))
                        throw new InvalidDataException(
                            $"Inherited Agent '{inherit}' does not exist."
                        );
                    string? mainId;
                    if (convert)
                    {
                        AgentCatalog.ValidateName(nameValue);
                        if (await IdReservedAsync(SessionIdentity.Build(nameValue, "main")))
                            throw new InvalidDataException(
                                "Agent main Session ID is already reserved."
                            );
                        var selectedSource = sourceId is null
                            ? source
                            : await ResolveAgentCreationSourceAsync(sourceId, source);
                        using var sourceUse = TryUseOwner(selectedSource) ?? await UseRequiredAsync(selectedSource.Id);
                        selectedSource = sourceUse.Owner;
                        // Agent conversion is authorized above. Source enters identity rename
                        // directly, not ordinary move_session policy.
                        await RenameIdentityAsync(
                            source,
                            new JsonObject
                            {
                                ["sessionId"] = selectedSource.Id,
                                ["createAgent"] = true,
                                ["newAgentName"] = nameValue,
                                ["createAgentInheritMemory"] = copyMemory,
                            },
                            IdentityMovePurpose.AgentConversion,
                            semanticCaller.Value ?? default,
                            initialRules: localRules,
                            copySkills: copies,
                            temporary: temporary,
                            defaultNode: defaultNode,
                            defaultCwd: defaultCwd,
                            creator: source
                        );
                        mainId = selectedSource.Id;
                        if (displayName is not null || description is not null)
                            await agents.SetDescriptionAsync(
                                nameValue,
                                displayName is not null,
                                displayName,
                                description is not null,
                                description
                            );
                    }
                    else
                    {
                        var created = await CreateAgentAsync(
                            nameValue,
                            createMain,
                            sourceSession: sourceId is null ? source : null,
                            sourceSessionId: sourceId,
                            initialModel: SessionWait.Text(
                                source.Entry.Snapshot().AuthorityEnvelope["model"]
                            ),
                            inheritMemory: copyMemory,
                            creator: source,
                            rules: localRules,
                            copySkills: copies,
                            temporary: temporary,
                            defaultNode: defaultNode,
                            defaultCwd: defaultCwd,
                            displayName: displayName,
                            description: description
                        );
                        mainId = created.MainSessionId;
                    }
                    if (inherit is not null)
                        await SetAgentInheritAsync(nameValue, inherit);
                    if (mainId is not null && inherit is not null)
                    {
                        using var use = await UseRequiredAsync(mainId);
                        await RefreshSnapshotAsync(use.Owner);
                    }
                    var receipt = mainId is null
                        ? $"Created Agent {nameValue} without a main Session."
                        : $"Created Agent {nameValue} with main Session {mainId}.";
                    return (Output(string.Join("\n", new[] { receipt }.Concat(warnings))), false);
                }
                case "set_session_brief":
                    return (await SessionBriefAsync(source, args, semanticCaller.Value ?? default), false);
                case "set_session_model":
                    return (await SessionModelAsync(source, args), false);
                case "set_session_runtime":
                    return (await SessionRuntimeAsync(source, args), false);
                case "set_session_child_model":
                case "set_session_compact_threshold":
                    return (await SessionSettingsAsync(source, name, args), false);
                case "compact_session":
                    return (await CompactSessionAsync(source, args), false);
                case "session":
                case "view_session":
                    return (await ObserveAsync(source, name, args), false);
                case "skill":
                    return (await SkillAsync(source, args), false);
                case "update_agent":
                {
                    Keys(args, ["agentName", "displayName", "description"], ["agentName"]);
                    var agent = RequiredString(args, "agentName");
                    if (!args.ContainsKey("displayName") && !args.ContainsKey("description"))
                        throw new InvalidDataException("Provide displayName or description.");
                    await agents.SetDescriptionAsync(
                        agent,
                        args.ContainsKey("displayName"),
                        OptionalString(args, "displayName"),
                        args.ContainsKey("description"),
                        OptionalString(args, "description")
                    );
                    return (
                        new JsonObject
                        {
                            ["agentName"] = agent,
                            ["displayName"] = agents.DisplayName(agent),
                            ["description"] = agents.Description(agent),
                        },
                        false
                    );
                }
                case "set_agent_inherit":
                {
                    Keys(
                        args,
                        ["agentName", "inheritAgentName", "refreshSnapshots"],
                        ["agentName"]
                    );
                    var agent = RequiredString(args, "agentName");
                    var result = await SetAgentInheritAsync(
                        agent,
                        OptionalString(args, "inheritAgentName"),
                        OptionalBool(args, "refreshSnapshots") ?? false
                    );
                    return ((JsonObject)result, false);
                }
                case "create_session":
                {
                    Keys(
                        args,
                        [
                            "agentName",
                            "sessionName",
                            "displayName",
                            "parentSessionId",
                            "node",
                            "cwd",
                            "runtime",
                            "forceModel",
                            "model",
                            "systemPromptFiles",
                        ],
                        ["agentName", "sessionName"]
                    );
                    var forceModel = OptionalModelRequest(args, "forceModel");
                    var suggestedModel = OptionalModelRequest(args, "model");
                    if (
                        args.ContainsKey("systemPromptFiles")
                        && args["systemPromptFiles"] is not JsonArray
                    )
                        throw new InvalidDataException(
                            "systemPromptFiles must be an array of strings."
                        );
                    var agentName = RequiredString(args, "agentName");
                    agents.RequireSessionTarget(source.Agent, agentName);
                    var selection = AgentMemory.NormalizeSelection(args["systemPromptFiles"]);
                    if (selection is not null)
                        await AuthorizePromptFilesAsync(
                            source,
                            agentName,
                            selection,
                            semanticCaller.Value ?? default
                        );
                    RequireCreationParent(source.Agent, OptionalString(args, "parentSessionId"));
                    var settings = source.Entry.Snapshot().AuthorityEnvelope;
                    var runtime = ExternalRuntimeState.ValidateSelection(
                        args["runtime"],
                        args.ContainsKey("runtime")
                    );
                    var modelPlan = PlanCreationModel(
                        settings,
                        forceModel,
                        suggestedModel,
                        ignoreSuggested: ExternalRuntimeState.IsExternalSelection(runtime)
                    );
                    var created = await CreateNamedAsync(
                        agentName,
                        RequiredString(args, "sessionName"),
                        OptionalString(args, "displayName"),
                        modelPlan.Force,
                        initialNode: CreationNode(args),
                        inherited: modelPlan.Inherited,
                        selectedFiles: selection,
                        parentSessionId: OptionalString(args, "parentSessionId"),
                        runtime: runtime,
                        initialCwd: CreationCwd(args)
                    );
                    var createdText = $"Created Session {created.Id} under Agent {created.Agent}.";
                    if (DescribeCreationModel(modelPlan, created) is { } modelText)
                        createdText += " " + modelText;
                    return (Output(createdText), false);
                }
                case "create_child_session":
                {
                    var (forceModel, suggestedModel, after, taskId, initialMessage, initialNode, initialCwd, fork, runtime) =
                        ChildArguments(args);
                    var targetAgent = args.ContainsKey("newAgent")
                        ? ToolApprovalScope.Current?.CreatedChildAgent
                            ?? throw new InvalidDataException("Missing newly created Agent.")
                        : OptionalString(args, "agentName");
                    CreationModelPlan? modelPlan = null;
                    SessionOwner child;
                    var delivered = false;
                    var callVisible = false;
                    var sentNotifications = 0;
                    string? assignmentWarning = null;
                    async Task<ChildCreation> CreateAsync() =>
                        await CreateChildCoreAsync(
                            source,
                            RequiredString(args, "suffix"),
                            targetAgent,
                            OptionalString(args, "displayName"),
                            initialMessage,
                            forceModel,
                            fork,
                            taskId,
                            initialNode,
                            runtime: runtime,
                            creatorCallId: modelCallId,
                            model: suggestedModel,
                            scriptRootCallId: scriptRootCallId,
                            listener: listener,
                            delivered: sessionMessageDelivered,
                            initialCwd: initialCwd
                        );
                    if (taskId is null)
                    {
                        var created = await CreateAsync();
                        modelPlan = created.ModelPlan;
                        child = created.Child;
                        delivered = created.Delivered;
                        callVisible = created.CallVisible;
                        sentNotifications = delivered ? 1 : 0;
                    }
                    else
                    {
                        var attached = await Tasks.CreateAttachedChildAsync(
                            taskId,
                            source.Id,
                            async () =>
                            {
                                var created = await CreateAsync();
                                modelPlan = created.ModelPlan;
                                callVisible = created.CallVisible;
                                return created.Child;
                            },
                            () => callVisible ? null : initialMessage,
                            sessionMessageDelivered
                        );
                        child = attached.Child;
                        delivered = attached.AssignmentDelivered;
                        assignmentWarning = attached.Warning;
                        sentNotifications = attached.SentNotifications;
                    }
                    var childOutput = fork
                        ? $"Child session created: `{child.Id}` (fork). You are the parent session `{source.Id}`; the child continues from this call separately"
                        : $"Child session created: `{child.Id}` (new session)";
                    if (taskId is not null)
                        childOutput += delivered
                            ? $". Task assignment sent{(assignmentWarning is not null ? " with warning: " + assignmentWarning : "")}."
                            : $", but task assignment delivery failed{(assignmentWarning is not null ? ": " + assignmentWarning : ".")}";
                    else if (callVisible && delivered)
                        childOutput += " and has started on this call's message.";
                    else if (delivered)
                        childOutput += ". Initial message sent.";
                    else if (fork)
                        childOutput += ". It stays idle until it receives a message.";
                    if (
                        modelPlan is not null
                        && DescribeCreationModel(modelPlan, child) is { } childModelText
                    )
                    {
                        if (!childOutput.EndsWith('.'))
                            childOutput += ".";
                        childOutput += " " + childModelText;
                    }
                    var childResult = Output(
                        childOutput,
                        delivered && after == "wait" ? child.Id : null
                    );
                    // The created ID as a native field, so a script needn't parse the receipt text.
                    childResult["sessionId"] = child.Id;
                    childResult["sentNotifications"] = sentNotifications;
                    return (
                        childResult,
                        taskId is null ? after == "end_turn" : delivered && after == "end_turn"
                    );
                }
                case "send_to_session":
                {
                    Keys(
                        args,
                        [
                            "sessionId",
                            "message",
                            "currentSessionTurnAction",
                            "delivery",
                            .. RemovedHandoffFields,
                        ],
                        ["sessionId", "message"]
                    );
                    var after = CurrentSessionTurnAction(args);
                    var delivery = OptionalString(args, "delivery") switch
                    {
                        null or "now" => QueueDelivery.Now,
                        "no_wake" => QueueDelivery.NoWake,
                        "when_idle" => QueueDelivery.WhenIdle,
                        _ => throw new InvalidDataException(
                            "delivery must be now, no_wake or when_idle."
                        ),
                    };
                    if (delivery == QueueDelivery.NoWake && after == "wait")
                        throw new InvalidDataException(
                            "currentSessionTurnAction=wait can't be combined with delivery=no_wake: the message doesn't wake the target, so it may never reply."
                        );
                    var requested = RequiredString(args, "sessionId");
                    var deliveredNow = new System.Runtime.CompilerServices.StrongBox<bool>();
                    var target = await SendAsync(
                        source,
                        requested,
                        RequiredString(args, "message"),
                        toolScriptRunId: toolScriptRunId,
                        automation: automation,
                        delivered: sessionMessageDelivered,
                        delivery: delivery,
                        deliveredNow: deliveredNow
                    );
                    var sent =
                        target == requested
                            ? $"Message sent to session `{target}`"
                            : $"Message sent to session `{target}` (requested `{requested}`)";
                    sent = delivery switch
                    {
                        QueueDelivery.NoWake => $"{sent} without waking it.",
                        QueueDelivery.WhenIdle when deliveredNow.Value =>
                            $"{sent}; `{target}` was idle, so it was delivered now.",
                        QueueDelivery.WhenIdle =>
                            $"{sent}; it will be delivered when `{target}` is idle.",
                        _ => sent,
                    };
                    return (Output(sent, after == "wait" ? target : null), after == "end_turn");
                }
                case "refresh_session_snapshot":
                {
                    Keys(args, ["sessionId"], []);
                    var targetId = OptionalString(args, "sessionId");
                    using var use = string.IsNullOrEmpty(targetId) ? null : await UseRequiredAsync(targetId);
                    var target = use?.Owner ?? source;
                    var model = await RefreshSnapshotAsync(target);
                    return (
                        Output(
                            $"Refreshed Session {target.Id} prompt snapshot"
                                + (model is null ? "." : $" for concrete model {model}.")
                        ),
                        false
                    );
                }
                default:
                    throw new InvalidDataException("Unsupported Agent tool.");
            }
        }
        catch (SessionIdentityMoveException error)
        {
            var detail = (JsonObject)error.Details.DeepClone();
            detail["error"] = error.Message;
            return (detail, false);
        }
        catch (SessionDeletionException error)
        {
            var response = ToolFailure.Result(error.Message, error.Code);
            response["details"] = error.Details.DeepClone();
            return (response, false);
        }
        catch (CommittedSessionCreationException error)
        {
            var response = ToolFailure.Result(error.Message);
            if (error.SessionId is not null)
                response["sessionId"] = error.SessionId;
            if (error.InitialDeliveryCommitted is not null)
                response["initialDeliveryCommitted"] = error.InitialDeliveryCommitted;
            if (error.ParentNoticeCommitted is not null)
                response["parentNoticeCommitted"] = error.ParentNoticeCommitted;
            return (response, false);
        }
        catch (Exception error)
            when (error
                    is InvalidDataException
                        or IOException
                        or InvalidOperationException
                        or System.Text.Json.JsonException
                        or ArgumentException
                        or UnauthorizedAccessException
                        or YamlDotNet.Core.YamlException
            )
        {
            return (
                ToolFailure.Result(error.Message),
                false
            );
        }
    }

    private void AddGlobalRuleWarning(List<string> warnings, string agent)
    {
        var ids = GlobalRulesNaming(authorization.Load(), agent).ToArray();
        if (ids.Length > 0)
            warnings.Add($"Global rules naming {agent} ({string.Join(", ", ids)}) do not follow it to the new Agent. Put subtree restrictions in the creator's local rules.");
    }

    private static JsonObject Output(string value, string? waitTarget = null)
    {
        var output = new JsonObject { ["output"] = value };
        if (waitTarget is not null)
            output["__waitTarget"] = waitTarget;
        return output;
    }

    private static (JsonObject? Force, JsonObject? Suggested, string After, string? TaskId,
        string? Message, string? Node, string? Cwd, bool Fork, string Runtime) ChildArguments(JsonObject args)
    {
        Keys(args, ["agentName", "newAgent", "suffix", "displayName", "message", "currentSessionTurnAction",
            "runtime", "forceModel", "model", "node", "cwd", "fork", "taskId", .. RemovedHandoffFields], ["suffix"]);
        var after = CurrentSessionTurnAction(args);
        var taskId = OptionalString(args, "taskId");
        var message = OptionalString(args, "message");
        if (after == "wait" && taskId is null && string.IsNullOrWhiteSpace(message))
            throw new InvalidDataException(
                "create_child_session with currentSessionTurnAction=wait requires a nonempty initial message."
            );
        var fork = OptionalBool(args, "fork") ?? false;
        if (args.ContainsKey("newAgent") && (args.ContainsKey("agentName") || fork))
            throw new InvalidDataException("newAgent cannot be combined with agentName or fork: true.");
        return (OptionalModelRequest(args, "forceModel"), OptionalModelRequest(args, "model"), after,
            taskId, message, CreationNode(args), CreationCwd(args), fork,
            ExternalRuntimeState.ValidateSelection(args["runtime"], args.ContainsKey("runtime")));
    }

    internal async Task ValidateNewAgentChildAsync(SessionOwner source, JsonObject args)
    {
        var child = ChildArguments(args);
        _ = OptionalString(args, "displayName");
        RequireCreationRuntime(child.Runtime, child.Force);
        var external = ExternalRuntimeState.IsExternalSelection(child.Runtime);
        var plan = PlanCreationModel(source.Entry.Snapshot().AuthorityEnvelope, child.Force, child.Suggested, external);
        if (!external)
            _ = ValidateModelSettings(plan.Inherited, plan.Force);
        if (child.Node is not null)
            _ = StartingNode(child.Node, explicitPlacement: true);
        if (child.TaskId is not null)
            await Tasks.RequireAssignableAsync(child.TaskId, source.Id);
    }

    // Persisted ToolScripts, skills and models with older history still pass the removed handoff
    // review fields; they are accepted and ignored.
    private static readonly string[] RemovedHandoffFields = ["handoffRecall", "handoffConfirmation"];

    private static void Keys(JsonObject args, string[] allowed, string[] required)
    {
        if (
            args.Any(item => !allowed.Contains(item.Key, StringComparer.Ordinal))
            || required.Any(key => !args.ContainsKey(key))
        )
            throw new InvalidDataException("Tool arguments contain unsupported or missing fields.");
    }

    private static string RequiredString(JsonObject args, string key) =>
        args[key] is JsonValue value && value.TryGetValue<string>(out var text)
            ? text
            : throw new InvalidDataException($"{key} must be a string.");

    private static string? OptionalString(JsonObject args, string key) =>
        args.ContainsKey(key) ? RequiredString(args, key) : null;

    private static bool? OptionalBool(JsonObject args, string key) =>
        !args.ContainsKey(key) ? null
        : args[key] is JsonValue value && value.TryGetValue<bool>(out var result) ? result
        : throw new InvalidDataException($"{key} must be a boolean.");

    private static string? CreationNode(JsonObject args)
    {
        var node = OptionalString(args, "node");
        if (
            node is not null
            && (
                string.IsNullOrWhiteSpace(node)
                || System.Text.Encoding.UTF8.GetByteCount(node) > 4096
            )
        )
            throw new InvalidDataException(
                "node must be a bounded non-empty string when provided."
            );
        return SessionCreationDefaults.ExplicitNode(node);
    }

    private static string? CreationCwd(JsonObject args) =>
        SessionCreationDefaults.InitialCwd(OptionalString(args, "cwd"));

    private static string CurrentSessionTurnAction(JsonObject args)
    {
        var value = OptionalString(args, "currentSessionTurnAction") ?? "continue";
        if (value is not ("continue" or "end_turn" or "wait"))
            throw new InvalidDataException(
                "currentSessionTurnAction must be continue, end_turn, or wait."
            );
        return value;
    }

    private static JsonObject? OptionalModelRequest(JsonObject args, string name)
    {
        if (!args.ContainsKey(name))
            return null;
        if (args[name] is not JsonObject force)
            throw new InvalidDataException($"{name} must be an object.");
        Keys(force, ["modelId", "effort"], []);
        if (force.ContainsKey("modelId"))
            _ = RequiredString(force, "modelId");
        if (force.ContainsKey("effort"))
        {
            var effort = RequiredString(force, "effort");
            if (effort is not ("none" or "low" or "medium" or "high" or "xhigh" or "max"))
                throw new InvalidDataException("Unsupported effort override.");
        }
        return force;
    }
}
