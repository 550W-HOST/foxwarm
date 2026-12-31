using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

internal sealed partial class SessionCompactor
{
    private async Task<CompactPlan> PlanAsync(
        SessionSnapshot snapshot,
        CompactCandidates candidates,
        string? guidance,
        CancellationToken cancellationToken,
        string cacheKey,
        ModelRequestScope scope,
        string capturedDefault,
        CompactRun run
    )
    {
        var history = new CompactPlannerHistory(candidates, store.Archive);
        if (run.OmitTail)
            history.OmitTail();
        var detached = history.PlannerMessages;
        var plannerToolCalls = new List<string>();
        JsonObject? plannerUsage = null;
        var taskSource = sessions;
        Func<IReadOnlyList<string>, IReadOnlyDictionary<string, string>>? taskStatuses = null;
        if (taskSource is not null)
            taskStatuses = ids => taskSource.Tasks.Statuses(ids);
        var prompt = CompactPrompt.Build(candidates, guidance, taskStatuses);
        var promptSnapshot =
            snapshot.AuthorityEnvelope["persistentMemorySnapshot"]?.GetValue<string>() ?? "";
        var routeKey = SessionWait.Text(snapshot.AuthorityEnvelope["model"]) ?? capturedDefault;
        var requestedEffort = run.Catalog.Select(snapshot).RequestedEffort;
        var turnId = Guid.NewGuid().ToString();
        CompactPlanRepairFile? repairFile = null;
        var promptProfileCurrent = memory.ProfileCurrent(snapshot.AuthorityEnvelope);
        var promptWebSearch = AgentMemory.RecordedWebSearch(snapshot.AuthorityEnvelope);
        async Task<string> ResolvePrompt(ConcreteHostModel leaf, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            var webSearch = AgentMemory.WebSearch(leaf);
            if (
                !promptProfileCurrent
                || ConditionalMemory.ReadCurrentModelSnapshotId(promptSnapshot) != leaf.Key
                || promptWebSearch is { } built && built != webSearch
            )
            {
                promptProfileCurrent = true;
                promptWebSearch = webSearch;
                promptSnapshot = await memory.BuildAsync(
                    hosted.Agent,
                    hosted.Id,
                    leaf.Key,
                    token,
                    AgentMemory.Selection(snapshot.AuthorityEnvelope),
                    topLevel: AgentMemory.TopLevel(snapshot.AuthorityEnvelope),
                    webSearch: webSearch
                );
            }
            return baseOptions.Instructions.Length == 0
                ? promptSnapshot
                : baseOptions.Instructions + "\n\n" + promptSnapshot;
        }
        // A plan rejected only for over-budget summaries is accepted, and the overrun recorded,
        // after this many budget repair rounds.
        var budgetRejections = 0;
        var continuing = false;
        var requestStep = "waiting-for-model";
        void Progress(int round, string step)
        {
            lock (gate)
            {
                run.Round = round + 1;
                run.PlanningStep = step;
                PublishRuntime(run);
            }
        }
        try
        {
            for (var round = 0; round < 15; round++)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (!continuing)
                    detached.Add(
                        new JsonObject
                        {
                            ["role"] = "user",
                            ["parts"] = new JsonArray(new JsonObject { ["system"] = prompt }),
                        }
                    );
                var catalog = models.Capture();
                ChatResult result;
                try
                {
                    Progress(round, requestStep);
                    requestStep = "waiting-for-model";
                    result = await requests.RequestAsync(
                        new(
                            hosted.Id,
                            requests.Capture(catalog, routeKey, requestedEffort),
                            cacheKey,
                            turnId,
                            history.ForRequest(),
                            ResolvePrompt,
                            scope,
                            "compact-plan"
                        )
                        {
                            Definitions = definitions,
                            Iteration = round,
                            FullActiveHistory = snapshot.History,
                            PlannerHistory = history,
                        },
                        new()
                        {
                            Retry = value =>
                            {
                                lock (gate)
                                {
                                    run.Retry = SessionOwner.RetryProjection(value);
                                    PublishRuntime(run);
                                }
                                return Task.FromResult(false);
                            },
                            BeginAttempt = () =>
                            {
                                lock (gate)
                                {
                                    run.Retry = null;
                                    PublishRuntime(run);
                                }
                            },
                            Warning = hosted.Entry.RecordBestEffortFailure,
                            RetryWake = hosted.RetryWake,
                        },
                        cancellationToken
                    );
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    throw;
                }
                catch (Foxwarm.Tools.ToolAuthorizationUnavailableException)
                {
                    throw;
                }
                catch (ModelRequestException)
                {
                    throw;
                }
                catch (Exception error)
                {
                    throw new ModelPreparationException(
                        ConfiguredModelRequests.SafeError(error, catalog.Resolve(routeKey)),
                        error
                    );
                }
                var assistant = result.AssistantMessage;
                try
                {
                    if (assistant is not null)
                    {
                        var appended = (JsonObject)assistant.DeepClone();
                        detached.Add(appended);
                        result.FinalizeHistory([appended], hosted.Entry.RecordBestEffortFailure);
                    }
                }
                finally
                {
                    result.FinalizeHistory(null, hosted.Entry.RecordBestEffortFailure);
                }
                var calls =
                    (assistant?["parts"] as JsonArray)
                        ?.OfType<JsonObject>()
                        .Select(part => part["functionCall"] as JsonObject)
                        .Where(call => call is not null)
                        .ToArray()
                    ?? [];
                plannerToolCalls.AddRange(calls.Select(call => call!["name"]!.GetValue<string>()));
                var usage = result.Usage ?? assistant?["__meta"]?["usage"] as JsonObject;
                if (usage is not null)
                    plannerUsage = CompactionPlannerDebug.AddUsage(plannerUsage, usage);
                continuing = result.ProviderContinuationPending;
                if (result.ContinueTurn)
                    continue;
                var wrongName = calls
                    .FirstOrDefault(call =>
                        call?["name"]?.GetValue<string>() != "submit_compact_plan"
                    )
                    ?["name"]?.GetValue<string>();
                if (
                    repairFile is not null
                    && calls.Length == 1
                    && calls[0]?["name"]?.GetValue<string>() is "edit"
                )
                {
                    try
                    {
                        Progress(round, "repairing");
                        var controlled = ToolCallControls.Plan([calls[0]!], sessions?.ToolCallConfirmation == true)[0];
                        if (controlled.Preset is not null)
                        {
                            var canceled = controlled.Preset["canceled"]?.GetValue<bool>() == true;
                            var presetMessage =
                                SessionWait.Text(controlled.Preset["message"])
                                ?? ToolFailure.Message(controlled.Preset);
                            AppendToolFeedback(
                                detached,
                                calls[0]!,
                                canceled
                                    ? "Compact repair canceled."
                                    : $"Compact repair failed: {presetMessage}"
                            );
                        }
                        else
                        {
                            await repairFile.ApplyAsync(controlled.Call, cancellationToken);
                            AppendToolFeedback(
                                detached,
                                calls[0]!,
                                "Compact arguments file updated."
                            );
                        }
                        prompt = RepairInstructions(repairFile);
                    }
                    catch (Exception error)
                        when (error
                                is InvalidDataException
                                    or IOException
                                    or UnauthorizedAccessException
                                    or ArgumentException
                                    or NotSupportedException
                                    or ToolAuthorizationDeniedException
                        )
                    {
                        AppendToolFeedback(
                            detached,
                            calls[0]!,
                            $"Compact repair failed: {error.Message}"
                        );
                        prompt = RepairInstructions(repairFile);
                    }
                    continue;
                }
                if (calls.Length != 1 || wrongName is not null)
                {
                    Progress(round, "rejected");
                    requestStep = "waiting-for-revision";
                    prompt =
                        CompactPrompt.InvalidTool(wrongName, calls.Length, repairFile is not null)
                        + (repairFile is null ? "" : " " + RepairInstructions(repairFile));
                    AppendRejectedCalls(detached, calls, prompt);
                    continue;
                }
                var submitted = calls[0]!;
                var controlledPlan = ToolCallControls.Plan([submitted], sessions?.ToolCallConfirmation == true)[0];
                if (controlledPlan.Preset is not null)
                {
                    Progress(round, "rejected");
                    requestStep = "waiting-for-revision";
                    AppendToolFeedback(detached, submitted, controlledPlan.Preset.ToJsonText());
                    continue;
                }
                JsonObject repairInput = controlledPlan.Call;
                var submittedPendingFile = false;
                try
                {
                    Progress(round, "checking");
                    var args = CompactPlanInput.Arguments(controlledPlan.Call);
                    if (CompactPlanInput.FilePath(args) is string path)
                    {
                        string text;
                        if (repairFile is not null && path == repairFile.FilePath)
                        {
                            submittedPendingFile = true;
                            text = await repairFile.ReadAsync(path, cancellationToken);
                        }
                        else
                        {
                            var manager =
                                sessions
                                ?? throw new NotSupportedException(
                                    "Plan file input requires a hosted SessionManager."
                                );
                            var placement = manager.ExecutionPlacement(hosted);
                            var files = new CompactPlanFiles(
                                manager,
                                hosted,
                                placement.Node,
                                placement.Cwd,
                                manager.IdentityWorkspace(hosted)
                            );
                            text = await files.ReadAsync(path, cancellationToken);
                        }
                        repairInput = new JsonObject { ["rawArgsText"] = text };
                        args = CompactPlanInput.ParseFile(text);
                    }
                    var plan = CompactPlanValidator.Validate(
                        args,
                        candidates,
                        acceptOverBudget: budgetRejections >= 2
                    );
                    var messages = new JsonArray();
                    foreach (var message in detached)
                    {
                        messages.Add(message.DeepClone());
                    }
                    return plan with
                    {
                        Planner = new CompactionPlannerDebug(
                            round + 1,
                            plannerToolCalls.ToArray(),
                            plannerUsage,
                            messages,
                            plan.OverBudget
                        ),
                    };
                }
                catch (CompactPlanInvalidException error)
                {
                    Progress(round, "rejected");
                    requestStep = "waiting-for-revision";
                    if (error is CompactPlanBudgetException)
                        budgetRejections++;
                    prompt = PlanRejected(error.Message, repairFile);
                    if (!submittedPendingFile)
                    {
                        try
                        {
                            var replacement = await CompactPlanRepairFile.CreateAsync(
                                repairInput,
                                sessions
                                    ?? throw new NotSupportedException(
                                        "Compact repair requires a hosted SessionManager."
                                    ),
                                hosted,
                                cancellationToken
                            );
                            if (repairFile is not null)
                                await repairFile.DisposeAsync();
                            repairFile = replacement;
                            prompt = PlanRejected(error.Message, repairFile);
                        }
                        catch (Exception saveError)
                            when (saveError
                                    is InvalidDataException
                                        or IOException
                                        or UnauthorizedAccessException
                                        or ArgumentException
                                        or NotSupportedException
                                        or ToolAuthorizationDeniedException
                            )
                        {
                            prompt =
                                PlanRejected(error.Message, null)
                                + " Plan file staging failed: "
                                + saveError.Message;
                        }
                    }
                    AppendRejectedCalls(detached, calls, prompt);
                }
                catch (Exception error)
                    when (error
                            is InvalidDataException
                                or IOException
                                or UnauthorizedAccessException
                                or ArgumentException
                                or NotSupportedException
                                or ToolAuthorizationDeniedException
                    )
                {
                    Progress(round, "rejected");
                    requestStep = "waiting-for-revision";
                    prompt = "Plan file input failed: " + error.Message;
                    AppendRejectedCalls(
                        detached,
                        calls,
                        prompt,
                        error is ToolAuthorizationDeniedException denied ? denied.ErrorType : null
                    );
                }
            }
        }
        finally
        {
            if (repairFile is not null)
                await repairFile.DisposeAsync();
        }
        throw new InvalidDataException(
            "Compaction skipped after 15 compact planning round(s) because no valid plan was produced via submit_compact_plan."
        );
    }

    private static string RepairInstructions(CompactPlanRepairFile? repairFile) =>
        repairFile is null
            ? "Submit corrected direct plan fields with submit_compact_plan."
            : $"{CompactPlanInput.RepairGuidance} Repair the JSON arguments in {JsonData.Serialize(repairFile.FilePath)} (nodeId={JsonData.Serialize(repairFile.Node)}, cwd={JsonData.Serialize(repairFile.Cwd)}) using edit (patches must contain one update only). Then call submit_compact_plan by itself with {{\"argsFilePath\":{JsonData.Serialize(repairFile.FilePath)}}}. Only this exact file is available for repair; ordinary tool permissions still apply. Current file preview (beginning/end):\n{repairFile.Preview()}\n{(repairFile.StructuredFallback ? "This file was saved by serializing the provider's structured arguments." : "This file was saved from the original provider arguments.")}";

    private static string PlanRejected(string reason, CompactPlanRepairFile? repairFile) =>
        repairFile is null
            ? $"Compact plan rejected; submit corrected direct plan fields. {reason}"
            : $"Compact plan rejected. Repair file: {JsonData.Serialize(repairFile.FilePath)}. {reason} {RepairInstructions(repairFile)}";

    private static void AppendToolFeedback(
        List<JsonObject> history,
        JsonObject call,
        string feedback
    )
    {
        var id = call["id"]?.GetValue<string>();
        if (id is null)
            return;
        history.Add(
            new JsonObject
            {
                ["role"] = "tool",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["functionResponse"] = new JsonObject
                        {
                            ["tool_use_id"] = id,
                            ["name"] = call["name"]?.GetValue<string>() ?? "submit_compact_plan",
                            ["response"] = new JsonObject { ["output"] = feedback },
                        },
                    }
                ),
            }
        );
    }

    private static void AppendRejectedCalls(
        List<JsonObject> history,
        IEnumerable<JsonObject?> calls,
        string feedback,
        string? code = null
    )
    {
        var parts = new JsonArray();
        foreach (var call in calls)
        {
            var id = call?["id"]?.GetValue<string>();
            if (id is null)
                continue;
            parts.Add(
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["tool_use_id"] = id,
                        ["name"] = call?["name"]?.GetValue<string>() ?? "submit_compact_plan",
                        ["response"] = code is null
                            ? ToolFailure.Result(feedback)
                            : ToolFailure.Result(feedback, code),
                    },
                }
            );
        }
        if (parts.Count > 0)
            history.Add(new JsonObject { ["role"] = "tool", ["parts"] = parts });
    }
}
