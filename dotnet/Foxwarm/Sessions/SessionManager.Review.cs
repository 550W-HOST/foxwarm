using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

// A detached, read-only review loop on a Session's snapshot. It reuses the Session's base
// instructions, memory snapshot, tool declarations and active history exactly as an ordinary
// request renders them, appends one instruction after them, and runs only the read tools the
// gate admits, each under the Session's own authorization. Nothing is written to the Session:
// no history row, busy window, queue item or runtime phase.
internal sealed record ReviewJobRequest(
    string Instruction,
    string JournalPurpose,
    // Keep the model's repair instructions separate from the user-facing reason. The check can
    // read files as the reviewing Session would.
    Func<string, ReviewRead, CancellationToken, Task<ReviewCorrection?>> Check,
    int ReadRounds = 9,
    int MaxRepairs = 2,
    // A round whose input exceeds this multiple of the first round's input gets no more tools.
    double InputBudget = 3,
    // Where file tools run, also when the Session moves during the review; null follows it.
    SessionToolExecutor.BatchPlacement? Placement = null
);

// The Session's own `read` of the first line of a path, where the review runs.
internal delegate Task<TurnToolExecution> ReviewRead(string path, CancellationToken token);

internal sealed record ReviewCorrection(string Prompt, string Failure, string Reason);

internal sealed record ReviewJobResult(
    string? FinalText,
    bool Accepted,
    int Rounds,
    JsonObject? Usage,
    string? Failure,
    string Reason
);

internal static class ReviewGate
{
    internal const string Code = "review_mode";

    // Model-facing: the fixed answer to every call the review loop does not run.
    internal const string Refusal =
        "Review mode: only read, memory read, skill list/load, history recall and task get/list run here. Return your proposals as the final JSON answer.";

    internal const string BudgetRefusal =
        "Review budget reached: tools no longer run. Give your final JSON answer now.";

    internal static string Budget(int remaining) =>
        remaining == 0
            ? BudgetRefusal
            : $"Review: {remaining} read round(s) left. Check only essential evidence, batch independent reads and return the final JSON as soon as ready.";

    // Admission by the resolved capability, so direct and `ctl` forms are treated alike.
    internal static bool Admits(ResolvedTool tool)
    {
        var action = SessionWait.Text(tool.Args["action"]);
        return (tool.Source, tool.Name) switch
        {
            ("node" or "builtin", "read") => true,
            ("builtin", "read_memory") => true,
            ("builtin", "skill") => action is "list" or "load",
            ("builtin", "recall" or "get_archived_messages" or "get_archived_blocks") => true,
            ("builtin", "task") => action is "get" or "list",
            _ => false,
        };
    }

    internal static readonly ToolDispatchGate Gate = new(Admits, Refusal, Code);
}

internal sealed partial class SessionManager
{
    internal async Task<ReviewJobResult> RunReviewJobAsync(
        SessionOwner owner,
        ReviewJobRequest job,
        CancellationToken cancellationToken
    )
    {
        using var ownerUse =
            TryUseOwner(owner)
            ?? throw new InvalidOperationException("The review Session owner was retired.");
        ExternalRuntimeState.RequireFoxwarm(owner, "Review");
        using var lifetime = TrackCreation();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken,
            admissionStop.Token
        );
        var token = linked.Token;
        SessionSnapshot snapshot;
        string cacheKey;
        using (BeginOwnerMutation(owner))
        {
            cacheKey = await owner.Entry.SaveLane.EnsurePromptCacheKeyAsync();
            snapshot = owner.Entry.Snapshot();
        }
        var visibleTools = CaptureModelTools(owner);
        var dispatcher = new SessionToolExecutor(
            AgentWorkspace(owner.Agent, pendingWrites, owner.Id, owner),
            owner,
            this,
            tools,
            unattended: true,
            unattendedOrigin: "review"
        )
        {
            DispatchGate = ReviewGate.Gate,
        };
        using var placement = job.Placement is { } place
            ? dispatcher.UseBatchPlacement(place)
            : null;
        var request = new ModelRequestOwner(
            http,
            clientOptions,
            modelRouting,
            Capabilities.Egress,
            websockets: websockets,
            images: Images,
            journal: Journal,
            diagnostics: diagnostics,
            retryIntervals: models.GetRetryIntervals,
            secrets: secrets,
            threadAvailability: threadAvailability
        )
        {
            Overview = Overview,
        };
        var persistent =
            SessionWait.Text(snapshot.AuthorityEnvelope["persistentMemorySnapshot"]) ?? "";
        var profileCurrent = memory.ProfileCurrent(snapshot.AuthorityEnvelope);
        var builtWebSearch = AgentMemory.RecordedWebSearch(snapshot.AuthorityEnvelope);
        async Task<string> Prompt(ConcreteHostModel leaf, CancellationToken promptToken)
        {
            var webSearch = AgentMemory.WebSearch(leaf);
            if (
                !profileCurrent
                || ConditionalMemory.ReadCurrentModelSnapshotId(persistent) != leaf.Key
                || builtWebSearch is { } built && built != webSearch
            )
            {
                profileCurrent = true;
                builtWebSearch = webSearch;
                persistent = await memory.BuildAsync(
                    snapshot.AuthorityEnvelope["agent"]?.GetValue<string>() ?? owner.Agent,
                    snapshot.Id,
                    leaf.Key,
                    promptToken,
                    AgentMemory.Selection(snapshot.AuthorityEnvelope),
                    topLevel: AgentMemory.TopLevel(snapshot.AuthorityEnvelope),
                    webSearch: webSearch
                );
            }
            return clientOptions.Instructions.Length == 0
                ? persistent
                : clientOptions.Instructions + "\n\n" + persistent;
        }
        Task<TurnToolExecution> Read(string path, CancellationToken readToken) =>
            dispatcher.ExecuteAttributedAsync(
                new JsonObject
                {
                    ["id"] = "review-check",
                    ["name"] = "read",
                    ["args"] = new JsonObject
                    {
                        ["filePath"] = path,
                        ["startLine"] = 1,
                        ["endLine"] = 1,
                    },
                },
                readToken
            );
        var context = new List<JsonObject>();
        void Instruct(string text) =>
            context.Add(
                new JsonObject
                {
                    ["role"] = "user",
                    ["parts"] = new JsonArray(new JsonObject { ["system"] = text }),
                }
            );
        Instruct(job.Instruction + "\n\n" + ReviewGate.Budget(job.ReadRounds));
        JsonObject? usage = null;
        double? firstInput = null;
        var readsLeft = job.ReadRounds;
        var repairs = 0;
        string? lastText = null;
        var turnId = Guid.NewGuid().ToString();
        // Each pass either spends a read round or produces a final answer (plus bounded repairs).
        for (var round = 0; ; round++)
        {
            token.ThrowIfCancellationRequested();
            var canRead = readsLeft > 0;
            var catalog = models.Capture();
            var selected = catalog.Select(snapshot.AuthorityEnvelope);
            var result = await request.RequestAsync(
                new(
                    snapshot.Id,
                    request.Capture(
                        catalog,
                        selected.RawModel ?? catalog.DefaultKey,
                        selected.RequestedEffort
                    ),
                    cacheKey,
                    turnId,
                    RequestHistory.FromSnapshot(snapshot.History).WithContext(context),
                    Prompt,
                    ModelRequestScope.Review,
                    job.JournalPurpose
                )
                {
                    Definitions = leaf => ModelDefinitions(visibleTools, leaf),
                    DisableToolCalls = !canRead,
                    Iteration = round,
                },
                new()
                {
                    Warning = owner.Entry.RecordBestEffortFailure,
                },
                token
            );
            var assistant = result.AssistantMessage;
            try
            {
                if (assistant is not null)
                {
                    var appended = (JsonObject)assistant.DeepClone();
                    context.Add(appended);
                    result.FinalizeHistory([appended], owner.Entry.RecordBestEffortFailure);
                }
            }
            finally
            {
                result.FinalizeHistory(null, owner.Entry.RecordBestEffortFailure);
            }
            var reported = result.Usage ?? assistant?["__meta"]?["usage"] as JsonObject;
            if (reported is not null)
            {
                usage = CompactionPlannerDebug.AddUsage(usage, reported);
                var input =
                    (CompactCandidateBuilder.Finite(reported["inputTokens"]) ?? 0)
                    + (CompactCandidateBuilder.Finite(reported["cachedTokens"]) ?? 0);
                firstInput ??= input;
                if (firstInput > 0 && input > firstInput * job.InputBudget)
                    readsLeft = 0;
            }
            var calls =
                (assistant?["parts"] as JsonArray)
                    ?.OfType<JsonObject>()
                    .Select(part => part["functionCall"] as JsonObject)
                    .OfType<JsonObject>()
                    .ToArray()
                ?? [];
            if (result.ContinueTurn || calls.Length > 0)
            {
                if (!canRead && repairs >= job.MaxRepairs)
                    return new(
                        lastText,
                        false,
                        round + 1,
                        usage,
                        "No final answer: the model requested another step with tools disabled.",
                        "noAnswer"
                    );
                var responses = new JsonArray();
                foreach (var planned in ToolCallControls.Plan(calls, ToolCallConfirmation))
                {
                    var id = SessionWait.Text(planned.Call["id"]);
                    if (id is null)
                        continue;
                    JsonNode? response =
                        readsLeft == 0
                            ? ToolFailure.Result(ReviewGate.BudgetRefusal, ReviewGate.Code)
                            : planned.Preset
                                ?? (
                                    await dispatcher.ExecuteAttributedAsync(planned.Call, token)
                                ).Response;
                    responses.Add(
                        new JsonObject
                        {
                            ["functionResponse"] = new JsonObject
                            {
                                ["tool_use_id"] = id,
                                ["name"] = SessionWait.Text(planned.Call["name"]) ?? "",
                                ["response"] = response is JsonObject or JsonArray
                                    ? response.DeepClone()
                                    : new JsonObject { ["output"] = response?.DeepClone() },
                            },
                        }
                    );
                }
                if (responses.Count > 0)
                    context.Add(new JsonObject { ["role"] = "tool", ["parts"] = responses });
                if (!canRead)
                    repairs++;
                readsLeft = Math.Max(0, readsLeft - 1);
                Instruct(ReviewGate.Budget(readsLeft));
                continue;
            }
            lastText = assistant is null ? "" : AssistantText(assistant).Trim();
            var repair = await job.Check(lastText, Read, token);
            if (repair is null)
                return new(lastText, true, round + 1, usage, null, "completed");
            if (repairs >= job.MaxRepairs)
                return new(lastText, false, round + 1, usage, repair.Failure, repair.Reason);
            repairs++;
            readsLeft = 0;
            Instruct(repair.Prompt + "\nTools are disabled. Return the corrected JSON now.");
        }
    }
}
