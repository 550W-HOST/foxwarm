using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

public sealed partial class LocalSessionTurnHost
{
    private readonly SessionEntry entry;
    private readonly ISessionAuthorityStore store;
    private readonly IChatService chat;
    private readonly ITurnToolExecutor tools;
    private FastThreadTurn? Fast => entry.FastThread;
    private readonly int maxToolIterations;
    private readonly Func<long> clock;
    private readonly Func<string?>? parentSessionResolver;
    private readonly Func<string, string, Task>? childReportMissing;
    private readonly Action? assertCanContinue;
    private readonly Func<bool>? closing;
    private bool Closing => closing?.Invoke() == true;

    private void AssertCanContinue() => assertCanContinue?.Invoke();

    private readonly Func<Task>? safePoint;
    private readonly Func<Task>? retrySafePoint;
    private readonly Func<
        ChatResult,
        Func<Func<Task>, Task>,
        CancellationToken,
        Task
    >? beforeContinuation;

    public LocalSessionTurnHost(
        SessionEntry entry,
        ISessionAuthorityStore store,
        IChatService chat,
        ITurnToolExecutor? tools = null,
        int maxToolIterations = 5000,
        Func<long>? clock = null,
        Func<Task>? safePoint = null,
        Func<Task>? retrySafePoint = null,
        Func<string?>? parentSessionResolver = null,
        Func<ChatResult, Func<Func<Task>, Task>, CancellationToken, Task>? beforeContinuation =
            null,
        Action? assertCanContinue = null,
        Func<bool>? closing = null,
        Func<string, string, Task>? childReportMissing = null
    )
    {
        this.entry = entry;
        this.store = store;
        this.chat = chat;
        this.tools = tools ?? new UnsupportedTurnToolExecutor();
        this.maxToolIterations =
            maxToolIterations > 0
                ? maxToolIterations
                : throw new ArgumentOutOfRangeException(nameof(maxToolIterations));
        this.clock = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        this.parentSessionResolver = parentSessionResolver;
        this.safePoint = safePoint;
        this.retrySafePoint = retrySafePoint;
        this.beforeContinuation = beforeContinuation;
        this.assertCanContinue = assertCanContinue;
        this.closing = closing;
        this.childReportMissing = childReportMissing;
    }

    internal Task SafePointAsync() => safePoint?.Invoke() ?? Task.CompletedTask;

    public async Task<bool> TryClaimBusyAsync(bool continuing = false)
    {
        var version = entry.MarkBusy(continuing, out var previousLlmFailed);
        if (version == 0)
            return false;
        entry.ClearTurnInputs();
        try
        {
            await entry.SaveLane.SaveStrictAsync().ConfigureAwait(false);
        }
        catch (Exception error)
        {
            if (error is not AuthorityCommittedException)
                entry.RollbackBusy(version, previousLlmFailed);
            throw;
        }
        // Presentation learns the durable claim now; turn start can take a while before the first append.
        entry.InvokePostCommitNotification(entry.Snapshot());
        return true;
    }

    /// <summary>Appends selected queued input; false when a user withdrew all of it first.</summary>
    public async Task<bool> AppendQueuedInputsAsync(IReadOnlyList<QueueItem> items)
    {
        if (items.Count == 0)
            return false;
        foreach (var item in items)
            SessionIngress.EnsureSupportedForRunner(item);
        entry.Foreground.Inputs(items, ForegroundEventKind.Selected);
        var appended = await entry
            .SaveLane.CommitCanonicalAppendWithResultAsync(
                state => PrepareQueuedAppend(state, items, finalizing: false, clock),
                notifyMessages: false
            )
            .ConfigureAwait(false);
        NoteInitiator(appended);
        foreach (var item in items)
        {
            var exec = SessionWait.Text(item.OpenFields?["execId"]);
            if (!item.Withdrawn && (item.SourceSessionId is not null || exec is not null))
                entry.TurnReports.Add((item.SourceSessionId, exec));
        }
        entry.InvokeQueuedCommitted(entry.Snapshot(), appended);
        entry.Foreground.Inputs(items, ForegroundEventKind.Committed, appended);
        if (appended.Count > 0)
            entry.QueuedInputsAppended?.Invoke(appended);
        return appended.Count > 0;
    }

    public Task<ChatResult> ChatAsync(string turnId) => ChatAsync(turnId, default);

    internal async Task<ChatResult> ChatAsync(string turnId, CancellationToken providerShutdown)
    {
        var requestCts = new CancellationTokenSource();
        CancellationHandle? handle = null;
        try
        {
            handle = entry.RegisterCancellation(requestCts);
            var registered =
                handle
                ?? throw new InvalidOperationException(
                    "Cancellation registration was not created."
                );
            if (tools is ITurnToolControl control)
                control.BeginTurn();
            if (
                entry.ExternalTurn is { } external
                && entry.WithState(state => ExternalRuntimeState.IsExternal(state.AuthorityEnvelope))
            )
                return await external(this, registered.Token).ConfigureAwait(false);
            if (tools is SessionToolExecutor && chat is RequestChatService { SessionChat: { } service })
                entry.FastThread = new(entry, service,
                    (run, token) => RunFastAsync(run, token, providerShutdown), registered.Token, providerShutdown);
            // Continue claims a turn without new input.
            var turnFrom = (long?)SessionWait.Number(entry.TurnInputs.FirstOrDefault()?["__meta"]?["seq"]);
            for (var iteration = 0; iteration < maxToolIterations; iteration++)
            {
                AssertCanContinue();
                registered.Token.ThrowIfCancellationRequested();
                await AppendQueuedInputsAtSafePointAsync(queuedInput: iteration > 0)
                    .ConfigureAwait(false);
                AssertCanContinue();
                registered.Token.ThrowIfCancellationRequested();
                // No-wake input arriving from here on is read by this request's successor.
                entry.WithState(state => state.RequestToken = new object());
                entry.StructuredProgress?.Invoke(new("llm-start"));
                var history = entry.WithState(state =>
                {
                    Fast?.BeginRequest(state);
                    return state.History.Snapshot();
                });
                var steering = new SessionSteering(this, entry, maxToolIterations - iteration - 1);
                entry.Steering = steering;
                // Shutdown interrupts the provider and its retry delay, never the tool batch
                // or authoritative append that takes ownership of a returned result.
                ChatResult result;
                using (var request = CancellationTokenSource.CreateLinkedTokenSource(registered.Token, providerShutdown))
                {
                    try
                    {
                        request.Token.ThrowIfCancellationRequested();
                        result = chat is ISessionChatService ordinary
                            ? await ordinary
                                .ChatAsync(
                                    entry.State.Id,
                                    history,
                                    PrepareRetryAsync,
                                    CommitAssistantSegmentAsync,
                                    request.Token,
                                    iteration
                                )
                                .ConfigureAwait(false)
                            : await chat.ChatAsync(entry.State.Id, history.Materialize(), request.Token)
                                .ConfigureAwait(false);
                    }
                    catch (OperationCanceledException)
                        when (providerShutdown.IsCancellationRequested && !registered.Token.IsCancellationRequested)
                    {
                        throw new SessionTurnShutdownException();
                    }
                }
                try
                {
                    iteration += steering.Successors;
                    entry.Steering = null;
                    entry.ProviderContinuationPending = result.ProviderContinuationPending;
                    entry.WithState(state => DeferredQueueInput.Mark(state.Queue));
                    var quiet = !registered.Token.IsCancellationRequested && EndsQuietly(result, turnFrom);
                    if (result.AssistantMessage is null)
                    {
                        if (quiet || result.Usage is not null)
                            await AppendHistoryMessageStrictAsync(
                                    quiet ? SessionTurnResult.QuietEndRow() : null,
                                    result.Usage
                                )
                                .ConfigureAwait(false);
                        if (
                            result.ConfirmedSteeringParent
                            && !registered.Token.IsCancellationRequested
                            && entry.WithState(state =>
                                !entry.TurnsPaused && !state.Stopping && state.Queue.Any(SessionTurnRunner.Deliverable)
                            )
                        )
                        {
                            result = result with { UnmeasuredFrom = entry.WithState(state => state.NextMessageSeq) };
                            await ContinueAfterResultAsync(result, registered.Token);
                            continue;
                        }
                        return result;
                    }
                    var assistant = (JsonObject)result.AssistantMessage.DeepClone();
                    if (
                        assistant["role"]?.GetValue<string>() != "model"
                        || assistant["parts"] is not JsonArray
                    )
                        throw new InvalidOperationException(
                            "Chat result assistant message must be a canonical model message."
                        );
                    if (quiet)
                        (assistant["__meta"] ??= new JsonObject())[SessionTurnResult.QuietEnd] = true;
                    var calls = ExtractFunctionCalls(assistant);
                    if (Fast?.Parallel == true && (calls.Count == 0 || calls.Any(NeedsForegroundAnchor)))
                    {
                        if (tools is SessionToolExecutor compactExecutor && calls.Any(call => ForegroundTarget(call).Name == "compact_session"))
                            await Fast.DrainForCompactionAsync(compactExecutor.Hosted.Compactor);
                        else
                            await Fast.StopAsync();
                    }
                    // Before the new calls are published, and after the previous results were: a
                    // provider may reuse an earlier batch's call IDs.
                    if (calls.Count > 0 && tools is SessionToolExecutor publishing)
                        publishing.Hosted.ResetFinishedToolCalls();
                    var paired = Fast?.Parallel == true;
                    var usage = result.Usage ?? assistant["__meta"]?["usage"] as JsonObject;
                    JsonObject batchAssistant;
                    if (paired)
                    {
                        await BeginParallelAsync("ordinary", assistant, usage, history, null);
                        batchAssistant = assistant;
                    }
                    else
                    {
                        var appended = await AppendHistoryMessageStrictAsync(assistant, usage);
                        result.FinalizeHistory(appended, entry.RecordBestEffortFailure);
                        batchAssistant = appended[^1];
                        result = result with { UnmeasuredFrom = CompactCandidateBuilder.Number(batchAssistant["__meta"]?["seq"]) + 1 };
                        if (calls.Count == 0)
                            entry.Foreground.Answer(result);
                        if (entry.AssistantCommitted is { } present)
                            await present(batchAssistant);
                    }
                    if (result.TruncatedStopReason is string stopReason)
                    {
                        try
                        {
                            await AppendHistoryMessageStrictAsync(
                                    new JsonObject
                                    {
                                        ["role"] = "model",
                                        ["modelVisible"] = false,
                                        ["parts"] = new JsonArray(
                                            new JsonObject
                                            {
                                                ["text"] =
                                                    stopReason == "model_context_window_exceeded"
                                                        ? "The response stopped because the context window was reached. The text above may be incomplete."
                                                        : "The response stopped at the output limit. The text above may be incomplete.",
                                            }
                                        ),
                                        ["__meta"] = new JsonObject
                                        {
                                            ["noticeType"] = "llm-stop",
                                            ["stopReason"] = stopReason,
                                        },
                                    }
                                )
                                .ConfigureAwait(false);
                        }
                        catch (Exception error)
                        {
                            entry.RecordBestEffortFailure(error);
                        }
                    }

                    if (calls.Count == 0)
                    {
                        if (result.ContinueTurn)
                        {
                            await ContinueAfterResultAsync(result, registered.Token)
                                .ConfigureAwait(false);
                            continue;
                        }
                        // Input already queued starts another turn below.
                        entry.TurnStart = null;
                        await FinalizeAssistantControlsAsync(assistant).ConfigureAwait(false);
                        // Held when-idle input is released by the runner once nothing else is queued.
                        if (
                            Closing
                            || !entry.WithState(state =>
                                !entry.TurnsPaused && !state.Stopping
                                && !state.Meta.ContainsKey("runQueuedAfterStop")
                                && state.Queue.Any(SessionTurnRunner.Deliverable)
                            )
                        )
                            return result;
                        await ContinueAfterResultAsync(result, registered.Token)
                            .ConfigureAwait(false);
                        continue;
                    }

                    entry.StructuredProgress?.Invoke(
                        new(
                            "tool-calls-start",
                            calls
                                .Select(call => new Foxwarm.Channels.ChannelTurnTool(
                                    SessionWait.Text(call["id"]) ?? "",
                                    Foxwarm.Tools.ToolActivity.ProgressName(
                                        SessionWait.Text(call["name"]),
                                        call["args"]
                                    )
                                ))
                                .ToArray(),
                            string.Join(
                                "",
                                (assistant["parts"] as JsonArray ?? [])
                                    .OfType<JsonObject>()
                                    .Where(part => part["thinking"] is null)
                                    .Select(part => SessionWait.Text(part["text"]) ?? "")
                            )
                        )
                    );
                    if (tools is SessionToolExecutor batchTools)
                        batchTools.BeginBatch(batchAssistant, result);
                    var toolParts = await ExecuteToolBatchAsync(
                            ToolCallControls.Plan(calls, ConfirmModelCalls),
                            registered.Token,
                            budgetResults: true
                        )
                        .ConfigureAwait(false);

                    if (tools is SessionToolExecutor receiptTools)
                    {
                        var parent = ParentSessionId();
                        var validReceipt = receiptTools
                            .ConsumeReceipts()
                            .Any(receipt =>
                                receipt.AttachedSessionId == entry.Snapshot().Id
                                    && receipt.CompletedTaskId is not null
                                || parent is not null && receipt.SuccessfulSendTarget == parent
                            );
                        if (validReceipt)
                            await entry.SaveLane.ResolveChildHandoffAsync().ConfigureAwait(false);
                    }

                    if (
                        toolParts.FirstOrDefault()?["functionResponse"] is JsonObject firstResponse
                        && assistant["__meta"]?["llmRequestTiming"] is JsonObject timing
                        && SessionWait.Number(timing["completedAt"]) is double completedAt
                        && double.IsFinite(completedAt)
                        && completedAt >= DateTimeOffset.MinValue.ToUnixTimeMilliseconds()
                        && completedAt <= DateTimeOffset.MaxValue.ToUnixTimeMilliseconds()
                        && SessionWait.Number(timing["durationMs"]) is double duration
                        && double.IsFinite(duration)
                    )
                        firstResponse["previousLlmRequest"] = new JsonObject
                        {
                            ["time"] = ArchiveBlockRecord.LocalTimestamp(completedAt, entry.State.Clock.Zone),
                            ["durationMs"] = duration,
                        };
                    StampTurn(toolParts);
                    if (paired && tools is SessionToolExecutor { EndingRequested: true })
                        await Fast!.StopAsync();
                    var toolMessage = new JsonObject { ["role"] = "tool", ["parts"] = toolParts };
                    var canonicalTools = paired
                        ? await FinishParallelAsync("ordinary", assistant, toolMessage, result)
                        : await AppendHistoryMessageStrictAsync(toolMessage);
                    if (paired)
                        result = result with { UnmeasuredFrom = CompactCandidateBuilder.Number(canonicalTools[^1]["__meta"]?["seq"]) };
                    entry.StructuredProgress?.Invoke(
                        new(
                            "tool-calls-finish",
                            toolParts
                                .OfType<JsonObject>()
                                .Select(part => part["functionResponse"])
                                .OfType<JsonObject>()
                                .Select(result => new Foxwarm.Channels.ChannelTurnTool(
                                    SessionWait.Text(result["tool_use_id"]) ?? "",
                                    Foxwarm.Tools.ToolActivity.ProgressName(
                                        SessionWait.Text(result["name"]),
                                        calls
                                            .FirstOrDefault(call =>
                                                SessionWait.Text(call["id"]) is { } id
                                                && id == SessionWait.Text(result["tool_use_id"])
                                            )
                                            ?["args"]
                                    ),
                                    result["response"] is JsonObject response
                                    && response["error"] is not null
                                        ? "error"
                                        : "success"
                                ))
                                .ToArray()
                        )
                    );
                    var stopping = entry.WithState(state => state.Stopping);
                    var ending = tools is ITurnToolControl turnControl
                        ? await turnControl
                            .CompleteBatchAsync(canonicalTools[^1], stopping)
                            .ConfigureAwait(false)
                        : TurnBatchEnding.Continue;
                    if (stopping)
                        throw new OperationCanceledException(registered.Token);
                    if (ending != TurnBatchEnding.Continue)
                        return result with
                        {
                            Terminal = true,
                            Suspended = ending == TurnBatchEnding.Suspended,
                            ContextCompacted =
                                tools is SessionToolExecutor compactTools
                                && compactTools.BatchCompacted,
                        };
                    AssertCanContinue();
                    if (Fast is not null)
                        await Fast.AfterCommitAsync();
                    // Only the committed batch can tell us whether a wait or end-turn took
                    // effect. Once it continues, the input and maintenance safe points are
                    // already preparation for the next request.
                    if (
                        iteration + 1 < maxToolIterations
                        && !registered.Token.IsCancellationRequested
                        && chat is RequestChatService next
                    )
                        next.BeginPreparation();
                    await ContinueAfterResultAsync(result, registered.Token).ConfigureAwait(false);
                    if (iteration + 1 >= maxToolIterations)
                        throw new ToolLoopLimitException(maxToolIterations);
                }
                finally
                {
                    try
                    {
                        if (tools is SessionToolExecutor batchTools)
                            await batchTools.EndBatchAsync().ConfigureAwait(false);
                    }
                    finally
                    {
                        result.FinalizeHistory(null, entry.RecordBestEffortFailure);
                    }
                }
            }
            throw new ToolLoopLimitException(maxToolIterations);
        }
        finally
        {
            entry.Steering = null;
            entry.TurnStart = null;
            entry.ProviderContinuationPending = false;
            try
            {
                if (Fast is not null)
                    await Fast.StopAsync();
            }
            finally
            {
                entry.FastThread = null;
                if (handle is not null)
                    entry.ClearCancellation(handle);
                else
                    requestCts.Dispose();
            }
        }
    }

    private async Task<JsonObject> CommitAssistantSegmentAsync(JsonObject message, bool deliver)
    {
        AssertCanContinue();
        var rows = await AppendHistoryMessageStrictAsync(message).ConfigureAwait(false);
        var committed = rows[^1];
        if (deliver && entry.AssistantCommitted is { } present)
            try
            {
                await present(committed).ConfigureAwait(false);
            }
            catch (Exception error)
            {
                entry.RecordBestEffortFailure(error);
            }
        return committed;
    }

    private string? ParentSessionId() =>
        parentSessionResolver is { } resolver
            ? resolver()
            : entry.WithState(state =>
                SessionWait.Text(state.AuthorityEnvelope["parentSessionId"])
            );

    private async Task<bool> PrepareRetryAsync(CancellationToken token)
    {
        void AssertCanRetry()
        {
            AssertCanContinue();
            token.ThrowIfCancellationRequested();
            if (
                entry.WithState(state =>
                    state.Stopping || state.Meta["runQueuedAfterStop"]?.GetValue<bool>() == true
                )
            )
                throw new OperationCanceledException(token);
        }
        AssertCanRetry();
        if (entry.ProviderContinuationPending)
            return false;
        var context = entry.WithState(state => (state.HistoryVersion, state.NextMessageSeq));
        // Existing Main ingress already publishes to this owner; join its pending save lane.
        await entry.SaveLane.SaveBestEffortAsync(token).ConfigureAwait(false);
        AssertCanRetry();
        await (retrySafePoint?.Invoke() ?? SafePointAsync()).ConfigureAwait(false);
        AssertCanRetry();
        entry.WithState(state => DeferredQueueInput.Mark(state.Queue));
        var batch = SessionTurnRunner.DrainLeading(entry);
        if (batch.Count > 0)
            await AppendQueuedInputsAsync(batch).ConfigureAwait(false);
        AssertCanRetry();
        return entry.WithState(state => (state.HistoryVersion, state.NextMessageSeq) != context);
    }

    internal async Task<IReadOnlyList<JsonObject>> AppendHistoryMessageStrictAsync(
        JsonObject? message,
        JsonObject? usage = null,
        JsonObject? externalRuntime = null,
        JsonObject? acpControls = null,
        long? expectedVersion = null
    )
    {
        if (message is not null && store is ISessionAuthority persistent)
            await persistent.Images.ExternalizeMessageAsync(message);
        var rows = await entry
            .SaveLane.CommitCanonicalAppendWithResultAsync(state =>
            {
                if (expectedVersion is not null && expectedVersion != state.HistoryVersion)
                    throw new ExternalRuntimeException("History changed before submission. Continue to prepare a new handoff.");
                return PrepareCanonicalAppend(
                    state,
                    message is null ? [] : [message],
                    [],
                    updateLastMessageTime: false,
                    finalizing: false,
                    clock,
                    usage,
                    externalRuntime,
                    acpControls
                );
            })
            .ConfigureAwait(false);
        entry.InvokeCommitted(entry.Snapshot());
        return rows;
    }

    private bool ConfirmModelCalls => tools is SessionToolExecutor { Manager.ToolCallConfirmation: true };

    private static IReadOnlyList<JsonObject> ExtractFunctionCalls(JsonObject assistant)
    {
        var calls = new List<JsonObject>();
        foreach (var node in assistant["parts"] as JsonArray ?? [])
            if (node is JsonObject part && part["functionCall"] is JsonObject call)
                calls.Add((JsonObject)call.DeepClone());
        return calls;
    }

    internal async Task FinalizeAssistantControlsAsync(JsonObject? assistant)
    {
        var parts = assistant?["parts"]?.AsArray() ?? [];
        // Reasoning text is not the response, so a marker there does not count.
        var noAction = parts.Any(part =>
            part?["thinking"] is null && SessionBoundary.IsNoAction(SessionWait.Text(part?["text"]))
        );
        var finalText = string.Join(
            "",
            parts.Select(part => SessionWait.Text(part?["text"])).Where(text => text is not null)
        );
        var hasLeadingQueue = entry.WithState(state => state.Queue.Any(SessionCompactor.Ordinary));
        if (!hasLeadingQueue && noAction)
            await entry.SaveLane.ResolveChildHandoffAsync().ConfigureAwait(false);
        var parent = ParentSessionId();
        if (
            !hasLeadingQueue
            && parent is not null
            && SessionBoundary.NeedsChildHandoff(entry.Snapshot().AuthorityEnvelope)
            && !noAction
            && !finalText.TrimStart().StartsWith("Error:", StringComparison.Ordinal)
        )
        {
            var envelope = entry.Snapshot().AuthorityEnvelope;
            if (
                SessionBoundary.ConsecutiveChildReminders(envelope)
                < SessionBoundary.MaxConsecutiveChildReminders
            )
                await entry.SaveLane.QueueChildReminderAsync(parent).ConfigureAwait(false);
            else if (!SessionBoundary.ChildReminderCapNotified(envelope))
                await NotifyParentOfMissingReportAsync(parent, parts).ConfigureAwait(false);
        }
    }

    // The reminder cap ends the turn idle with the boundary still open; the parent learns
    // once per reminder run, so the coordinator is not left waiting for a report.
    private async Task NotifyParentOfMissingReportAsync(string parent, JsonArray parts)
    {
        await entry.SaveLane.MarkChildReminderCapNotifiedAsync().ConfigureAwait(false);
        if (childReportMissing is null)
            return;
        var reply = string.Join(
            "",
            parts
                .OfType<JsonObject>()
                .Where(part => part["thinking"] is null)
                .Select(part => SessionWait.Text(part["text"]) ?? "")
        );
        try
        {
            await childReportMissing(parent, reply).ConfigureAwait(false);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            Console.Error.WriteLine(
                $"Missing-report notice for parent Session {parent} failed: {error.Message}"
            );
        }
    }

    private async Task ContinueAfterResultAsync(ChatResult result, CancellationToken token)
    {
        AssertCanContinue();
        token.ThrowIfCancellationRequested();
        if (entry.ProviderContinuationPending)
            return;
        if (beforeContinuation is not null)
        {
            if (Fast?.Parallel == true && tools is SessionToolExecutor executor
                && executor.Hosted.Compactor.NeedsThresholdMaintenance(result))
                await Fast.DrainForCompactionAsync(executor.Hosted.Compactor);
            await beforeContinuation(
                    result,
                    safe => AppendQueuedInputsAtSafePointAsync(safe),
                    token
                )
                .ConfigureAwait(false);
            return;
        }
        await AppendQueuedInputsAtSafePointAsync().ConfigureAwait(false);
    }

    private async Task AppendQueuedInputsAtSafePointAsync(
        Func<Task>? continuationSafePoint = null,
        bool queuedInput = true
    )
    {
        AssertCanContinue();
        if (entry.ProviderContinuationPending)
            return;
        await (continuationSafePoint?.Invoke() ?? SafePointAsync()).ConfigureAwait(false);
        AssertCanContinue();
        if (
            entry.WithState(state =>
                state.Stopping || !state.Queue.Any(SessionTurnRunner.Deliverable)
            )
        )
            return;
        await entry.SaveLane.SaveBestEffortAsync().ConfigureAwait(false);
        await (continuationSafePoint?.Invoke() ?? SafePointAsync()).ConfigureAwait(false);
        AssertCanContinue();
        if (queuedInput)
            entry.WithState(state => DeferredQueueInput.Mark(state.Queue));
        var batch = SessionTurnRunner.DrainLeading(entry);
        if (batch.Count > 0)
        {
            await AppendQueuedInputsAsync(batch).ConfigureAwait(false);
            return;
        }
    }

    /// <param name="releaseHeld">
    /// The turn ended idle (a final answer or an ended turn without a wait), so held when-idle
    /// input is released in the same save and the post-release trigger runs it.
    /// </param>
    public async Task ReleaseBusyAsync(bool llmFailed = false, bool releaseHeld = false, Exception? turnError = null)
    {
        var releaseForeground = entry.CaptureForegroundRelease?.Invoke();
        var beforeLlmFailed = false;
        var markedLlmFailed = false;
        List<QueueItem>? beforeQueue = null;
        var changed = entry.WithState(state =>
        {
            if (!state.Busy && state.BusyStartedAt is null)
                return false;
            beforeLlmFailed = state.Meta["llmFailed"]?.GetValue<bool>() == true;
            if (llmFailed && !state.Stopping && !entry.ShutdownCancellationRequested)
            {
                state.Meta["llmFailed"] = true;
                markedLlmFailed = true;
            }
            if (releaseHeld && !state.Stopping && state.Queue.Any(item => item.Held))
            {
                beforeQueue = state.Queue.ToList();
                if (SessionSaveLane.ReleaseHeld(state.Queue, state.Meta) == 0)
                    beforeQueue = null;
            }
            state.Busy = false;
            state.BusyStartedAt = null;
            state.RequestToken = null;
            return true;
        });
        if (!changed)
        {
            releaseForeground?.Invoke();
            return;
        }
        try
        {
            await entry.SaveLane.SaveStrictAsync().ConfigureAwait(false);
        }
        catch (Exception error) when (error is not AuthorityCommittedException)
        {
            // The processor is exiting even if the busy checkpoint remains on disk.
            // Roll back only the uncommitted outcome and delivery changes.
            entry.WithState(state =>
            {
                if (markedLlmFailed && !beforeLlmFailed)
                    state.Meta.Remove("llmFailed");
                if (beforeQueue is not null)
                    RestoreHeld(state.Queue, beforeQueue);
            });
            throw;
        }
        finally
        {
            releaseForeground?.Invoke();
        }
        entry.InvokeCommitted(entry.Snapshot());
        if (markedLlmFailed && entry.TurnFailed is { } turnFailed)
            await turnFailed().ConfigureAwait(false);
        else if (entry.TurnEnded is { } ended && entry.WithState(s => !s.Stopping &&
            (turnError is not null || releaseHeld && SessionWait.Current(s.Meta) is null
                && !s.Queue.Any(SessionTurnRunner.Deliverable))))
            await ended(turnError).ConfigureAwait(false);
    }

    // Undoes an uncommitted release: each released item that is still queued becomes held again.
    private static void RestoreHeld(List<QueueItem> queue, List<QueueItem> before)
    {
        foreach (var held in before.Where(item => item.Held))
        {
            var index = queue.FindIndex(item =>
                !item.Held
                && item.Delivery == QueueDelivery.WhenIdle
                && item.ClientMessageId == held.ClientMessageId
                && ReferenceEquals(item.Parts, held.Parts)
                && ReferenceEquals(item.Message, held.Message)
            );
            if (index >= 0)
                queue[index] = held;
        }
    }

    public async Task FinalizeStoppedAsync()
    {
        if (entry.Foreground.ScopedStop)
            await entry.SaveLane.ClearWaitAsync().ConfigureAwait(false);
        await SafePointAsync().ConfigureAwait(false);
        var releaseForeground = entry.CaptureForegroundRelease?.Invoke();
        var items = entry.WithState(state =>
        {
            DeferredQueueInput.Mark(state.Queue);
            // Stopped input is not read by the request that was running.
            state.RequestToken = null;
            // A call may stop its segment, but cannot consume unrelated waiting work.
            return entry.Foreground.StoppingDelegatedWork
                ? state.Queue.Where(item => item.SentToModel).ToArray()
                : state.Queue.Where(item => item.ScriptRunId is null).ToArray();
        });
        foreach (var item in items.Where(item => item.Type != QueueItemType.CompactCommit))
            SessionIngress.EnsureSupportedForRunner(item);
        var appended = await entry
            .SaveLane.CommitCanonicalAppendWithResultAsync(
                state => PrepareQueuedAppend(state, items, finalizing: true, clock),
                notifyMessages: false
            )
            .ConfigureAwait(false);
        NoteInitiator(appended);
        releaseForeground?.Invoke();
        if (entry.Foreground.StoppingDelegatedWork && entry.WithState(state => state.Queue.Any(i => i.Held)))
            await entry.SaveLane.ReleaseHeldAsync().ConfigureAwait(false);
        if (entry.TurnStopped is { } stopped)
            await stopped();
        entry.InvokeQueuedCommitted(entry.Snapshot(), appended);
        entry.Foreground.Inputs(items, ForegroundEventKind.Committed, appended);
        if (appended.Count > 0)
            entry.QueuedInputsAppended?.Invoke(appended);
    }

    private static CanonicalAppendPreparation PrepareQueuedAppend(
        SessionState state,
        IReadOnlyList<QueueItem> selectedItems,
        bool finalizing,
        Func<long> clock
    )
    {
        var available = finalizing
            ? state.Queue.Where(item => item.ScriptRunId is null).ToArray()
            : state.Queue.Where(SessionTurnRunner.Deliverable).ToArray();
        // Input a user withdrew or replaced after selection is skipped; the replacement stays queued.
        selectedItems = selectedItems.Where(item => !item.Withdrawn).ToArray();
        var matched = 0;
        foreach (var candidate in available)
        {
            if (matched == selectedItems.Count)
                break;
            if (ReferenceEquals(candidate, selectedItems[matched]))
                matched++;
            else if (!candidate.UserReplacement)
                throw new InvalidOperationException(
                    "Selected queue identity changed before canonical append."
                );
        }
        if (matched < selectedItems.Count)
            throw new InvalidOperationException("Selected queue items are no longer available.");

        var rawMessages = QueuedMessages(
            state,
            selectedItems,
            out var updateLastMessageTime,
            finalizing
        );
        return PrepareCanonicalAppend(
            state,
            rawMessages,
            selectedItems,
            updateLastMessageTime,
            finalizing,
            clock
        );
    }

    internal static List<JsonObject> QueuedMessages(
        SessionState state,
        IReadOnlyList<QueueItem> selectedItems,
        out bool updateLastMessageTime,
        bool finalizing = false
    )
    {
        var rawMessages = new List<JsonObject>();
        var historyEmpty = state.History.Count == 0 && !state.AuthorityEnvelope.ContainsKey(AcpHistory.Key);
        var committedAnyInput = false;
        updateLastMessageTime = false;
        foreach (var item in selectedItems)
        {
            if (item.Type == QueueItemType.CompactCommit)
            {
                if (!finalizing)
                    throw new UnsupportedSessionTurnException("compact");
                continue;
            }
            if (QueuedInputMessage(item) is not { } message)
                continue;
            if (item.Message is null && !committedAnyInput)
            {
                updateLastMessageTime = true;
                if (historyEmpty)
                    ((JsonArray)message["parts"]!).Insert(0, SessionTag(state));
            }
            rawMessages.Add(DeferredQueueInput.Message(item, message, state.RequestToken));
            committedAnyInput = true;
        }
        return rawMessages;
    }

    /// <summary>
    /// The message one queued input becomes, before commit adds the delivery note, sequence and
    /// time. Canonical append and the WebUI queued preview share it, so a row looks the same
    /// while it waits; put new display metadata here. Null when the item carries no content.
    /// </summary>
    internal static JsonObject? QueuedInputMessage(QueueItem item)
    {
        if (item.Message is not null)
            return (JsonObject)item.Message.DeepClone();
        if (item.Parts is null || item.Parts.Count == 0)
            return null;
        var message = new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(item.Parts.Select(part => part.DeepClone()).ToArray()),
        };
        var meta = new JsonObject();
        if (item.ClientMessageId is not null)
            meta["clientMessageId"] = item.ClientMessageId;
        // Display-only answer metadata; the model reads the rendered parts.
        if (item.OpenFields?["questionAnswer"] is JsonObject answer)
            meta["questionAnswer"] = answer.DeepClone();
        // Display-only deliveries a background run made after its hand-off.
        if (item.OpenFields?["sessionMessages"] is JsonArray deliveries)
            meta["sessionMessages"] = deliveries.DeepClone();
        // Display-only: the timer or webhook whose script sent this message.
        if (item.OpenFields?["automation"] is JsonObject automation)
            meta["automation"] = automation.DeepClone();
        // Display-only: the other Sessions this message went to, or the message this copy came from.
        if (item.OpenFields?[NotifiedSessions.Field]?["sessions"] is JsonArray notified)
            meta[NotifiedSessions.Targets] = notified.DeepClone();
        if (item.OpenFields?[NotifiedSessions.Source] is JsonObject notifiedBy)
            meta[NotifiedSessions.Source] = notifiedBy.DeepClone();
        // Not shown: a review doesn't take forwarded words for the sender's.
        if (SessionCatalog.Flag(item.OpenFields?[ChannelOwnText.Forwarded]))
            meta[ChannelOwnText.Forwarded] = true;
        // Administrator-only evidence of who sent WebUI input; scoped projections remove it.
        if (item.OpenFields?["sender"] is JsonObject sender)
        {
            meta["sender"] = sender.DeepClone();
            if (item.OpenFields["author"] is JsonObject author)
                meta["author"] = author.DeepClone();
        }
        if (meta.Count > 0)
            message["__meta"] = meta;
        return message;
    }

    internal static CanonicalAppendPreparation PrepareCanonicalAppend(
        SessionState state,
        IReadOnlyList<JsonObject> rawMessages,
        IReadOnlyList<QueueItem> selectedItems,
        bool updateLastMessageTime,
        bool finalizing,
        Func<long> clock,
        JsonObject? usage = null,
        JsonObject? externalRuntime = null,
        JsonObject? acpControls = null
    )
    {
        var capturedNextSeq = state.NextMessageSeq;
        var capturedHistoryVersion = state.HistoryVersion;
        var canonicalMessages = new List<JsonObject>(rawMessages.Count);
        var nextSeq = capturedNextSeq;
        foreach (var rawMessage in rawMessages)
        {
            var message = (JsonObject)rawMessage.DeepClone();
            var meta = message["__meta"] switch
            {
                null => new JsonObject(),
                JsonObject value => (JsonObject)value.DeepClone(),
                _ => throw new InvalidDataException("Canonical message __meta must be an object."),
            };
            if (meta.ContainsKey("seq"))
                throw new UnsupportedSessionTurnException("caller-supplied message seq");
            if (
                !meta.ContainsKey("timestamp")
                || meta["timestamp"] is null
                || IsZeroNumber(meta["timestamp"])
            )
                meta["timestamp"] = clock();
            message["__meta"] = meta;
            meta["seq"] = nextSeq++;
            InputWrapperMetadata.StampSequence(message);
            canonicalMessages.Add(message);
        }

        // New audio may push the oldest clips past the per-request budget; their omission
        // marker is written with this append, once.
        var budgetMarks = Foxwarm.Images.AudioBudget.Apply(
            state.History.Snapshot(),
            canonicalMessages
        );
        var appended = canonicalMessages.Select(HistoryMessage.FromJson).ToArray();
        var baseHistory = state.History.Snapshot();
        foreach (var (index, marked) in budgetMarks)
            baseHistory = baseHistory.Replace(index, marked);
        var stagedHistory = baseHistory.Append(appended);
        var selected = new HashSet<QueueItem>(selectedItems, ReferenceEqualityComparer.Instance);
        var stagedQueue = state
            .Queue.Where(item => !selected.Contains(item))
            .Select(item => item.CloneItem())
            .ToArray();
        var stagedMeta = (JsonObject)state.Meta.DeepClone();
        var startsForeground = !finalizing && selectedItems.Any(SessionCompactor.Ordinary);
        if (startsForeground)
            stagedMeta.Remove("llmFailed");
        var notifies = NotifiedSessions.Stage(stagedMeta, selectedItems, capturedNextSeq);
        var stagedEnvelope = (JsonObject)state.AuthorityEnvelope.DeepClone();
        if (externalRuntime is not null)
            stagedEnvelope["externalRuntime"] = externalRuntime.DeepClone();
        // The external checkpoint has a closed version-2 schema. Keep the optional menus
        // beside it, staged and published by exactly the same save.
        if (acpControls is not null)
        {
            if (acpControls["configOptions"] is null && acpControls["appliedSelection"] is null)
                stagedEnvelope.Remove("acpControls");
            else
            {
                var controls = (JsonObject)acpControls.DeepClone();
                controls["promptCacheKey"] = stagedEnvelope["promptCacheKey"]?.DeepClone();
                stagedEnvelope["acpControls"] = controls;
            }
        }
        if (ExternalRuntimeState.IsExternal(stagedEnvelope))
        {
            var latestUser =
                SessionWait.Number(state.AuthorityEnvelope["externalRuntime"]?["lastUserSeq"]) ?? 0;
            foreach (var message in canonicalMessages)
                if (SessionWait.Text(message["role"]) == "user")
                    latestUser = Math.Max(
                        latestUser,
                        SessionWait.Number(message["__meta"]?["seq"]) ?? 0
                    );
            if (latestUser > 0)
                stagedEnvelope["externalRuntime"]!["lastUserSeq"] = latestUser;
            else
                stagedEnvelope["externalRuntime"]!.AsObject().Remove("lastUserSeq");
        }
        if (usage is not null)
        {
            var stats = stagedEnvelope["stats"] as JsonObject;
            if (stats is null)
                stagedEnvelope["stats"] = stats = new JsonObject();
            foreach (
                var (total, key) in new[]
                {
                    ("totalCachedTokens", "cachedTokens"),
                    ("totalInputTokens", "inputTokens"),
                    ("totalOutputTokens", "outputTokens"),
                }
            )
                stats[total] =
                    (SessionWait.Number(stats[total]) ?? 0) + (SessionWait.Number(usage[key]) ?? 0);
            if (SessionWait.Number(usage["cost"]) is double cost)
                stats["totalCost"] = (SessionWait.Number(stats["totalCost"]) ?? 0) + cost;
            stats["lastUsage"] = usage.DeepClone();
        }
        foreach (var item in selectedItems)
            SessionBoundary.ApplyConsumedInput(stagedEnvelope, item);
        foreach (var message in canonicalMessages)
            SessionBoundary.ApplyModelMessage(stagedEnvelope, message);
        JsonNode? previousLastMessageTime = state.Meta["lastMessageTime"]?.DeepClone();
        var hadLastMessageTime = state.Meta.ContainsKey("lastMessageTime");
        if (updateLastMessageTime)
            stagedMeta["lastMessageTime"] = clock();
        stagedMeta["messageCount"] = stagedHistory.Count;
        // Replacing already-published rows is a history rewrite: the new version tells observers
        // that holding earlier seqs isn't enough. A pure append keeps the version.
        var stagedHistoryVersion =
            budgetMarks.Count > 0 ? capturedHistoryVersion + 1 : capturedHistoryVersion;
        var staged = new SessionSnapshot(
            state.Id,
            stagedHistory,
            stagedQueue,
            finalizing ? false : state.Busy,
            finalizing ? null : state.BusyStartedAt,
            finalizing ? false : state.Stopping,
            stagedMeta,
            nextSeq,
            stagedHistoryVersion,
            stagedEnvelope
        );

        return new CanonicalAppendPreparation(
            staged,
            canonicalMessages,
            live =>
            {
                if (
                    live.NextMessageSeq != capturedNextSeq
                    || live.HistoryVersion != capturedHistoryVersion
                )
                    throw new InvalidOperationException(
                        "Canonical append base changed before publish."
                    );
                if (
                    selectedItems.Any(item =>
                        !live.Queue.Any(current => ReferenceEquals(current, item))
                    )
                )
                    throw new InvalidOperationException(
                        "Selected queue items disappeared before publish."
                    );
                live.Queue.RemoveAll(item => selected.Contains(item));
                // Save the exact committed position even if the store reports a post-commit error.
                var inputSeq = capturedNextSeq;
                foreach (var item in selectedItems)
                {
                    if (item.ForegroundInput is { } input)
                        input.Seq = inputSeq;
                    if (item.Type != QueueItemType.CompactCommit
                        && (item.Message is not null || item.Parts is { Count: > 0 }))
                        inputSeq++;
                }
                foreach (var (index, marked) in budgetMarks)
                    live.History.Replace(index, marked);
                live.History.AddRange(appended);
                live.NextMessageSeq = nextSeq;
                live.HistoryVersion = stagedHistoryVersion;
                live.Meta["messageCount"] = live.History.Count;
                if (notifies)
                    live.Meta[NotifiedSessions.Pending] = stagedMeta[NotifiedSessions.Pending]!.DeepClone();
                if (startsForeground)
                    live.Meta.Remove("llmFailed");
                if (ExternalRuntimeState.IsExternal(stagedEnvelope))
                    live.AuthorityEnvelope["externalRuntime"] = stagedEnvelope[
                        "externalRuntime"
                    ]!.DeepClone();
                if (acpControls is not null)
                {
                    if (stagedEnvelope["acpControls"] is { } controls)
                        live.AuthorityEnvelope["acpControls"] = controls.DeepClone();
                    else
                        live.AuthorityEnvelope.Remove("acpControls");
                }
                if (usage is not null)
                    live.AuthorityEnvelope["stats"] = stagedEnvelope["stats"]!.DeepClone();
                if (stagedEnvelope["childHandoffState"] is null)
                    live.AuthorityEnvelope.Remove("childHandoffState");
                else
                    live.AuthorityEnvelope["childHandoffState"] = stagedEnvelope[
                        "childHandoffState"
                    ]!.DeepClone();
                if (
                    updateLastMessageTime
                    && live.Meta.ContainsKey("lastMessageTime") == hadLastMessageTime
                    && JsonNode.DeepEquals(live.Meta["lastMessageTime"], previousLastMessageTime)
                )
                    live.Meta["lastMessageTime"] = stagedMeta["lastMessageTime"]?.DeepClone();
                if (finalizing)
                {
                    live.Busy = false;
                    live.BusyStartedAt = null;
                    live.Stopping = false;
                }
            }
        )
        {
            Notifies = notifies,
        };
    }

    private static bool IsZeroNumber(JsonNode? node)
    {
        if (node is not JsonValue value)
            return false;
        if (value.TryGetValue<double>(out var floating))
            return floating == 0;
        if (value.TryGetValue<long>(out var signed))
            return signed == 0;
        if (value.TryGetValue<int>(out var integer))
            return integer == 0;
        if (value.TryGetValue<decimal>(out var decimalValue))
            return decimalValue == 0;
        return false;
    }

    /// <summary>
    /// A turn ended with its final answer: a reply it leaves for the user becomes the Session's
    /// latest result. The next save, at the latest the one that releases the Session, keeps it.
    /// </summary>
    internal long? RecordResult() =>
        entry.WithState<long?>(state =>
        {
            if (state.Stopping || !SessionTurnResult.IsNew(state, entry.TurnInputs)) return null;
            var now = clock();
            state.Meta[SessionTurnResult.Field] = now;
            return now;
        });

    // A request that completed with nothing to say ends the turn, and no person waits for a reply.
    private bool EndsQuietly(ChatResult result, long? turnFrom) =>
        !result.ContinueTurn
        && !result.ProviderContinuationPending
        && !(result.ConfirmedSteeringParent && result.FinishReason != "stop")
        && SessionForeground.Outcome(result) == ForegroundEnding.Completed
        && SessionTurnResult.SaysNothing(result.AssistantMessage)
        && entry.WithState(state => SessionTurnResult.IsUnattended(state, entry.TurnInputs, turnFrom));

    // Audit record of who started the turn, kept on each of its tool rows.
    private void NoteInitiator(IReadOnlyList<JsonObject> rows)
    {
        foreach (var row in rows)
        {
            if (SessionWait.Text(row["role"]) == "user")
                entry.TurnInputs.Add(row);
            if (Initiator(row) is { } initiator)
                entry.ActivityInitiator = initiator;
        }
    }

    private static ToolEffectInitiator? Initiator(JsonObject row) =>
        SessionWait.Text(row["role"]) == "user"
        && SessionWait.Number(row["__meta"]?["seq"]) is double seq
            ? TurnInitiator.FromInput((long)seq, row)
            : null;

    private ToolEffectInitiator? CurrentInitiator()
    {
        if (entry.ActivityInitiator is { } known)
            return known;
        // A turn resumed after a restart finds its input in active history.
        var history = entry.WithState(state => state.History.Snapshot());
        for (var index = history.Count - 1; index >= 0; index--)
            if (history[index].Role == "user" && Initiator(history[index].ToJson()) is { } found)
                return entry.ActivityInitiator = found;
        return null;
    }

    private void StampTurn(JsonArray parts)
    {
        if (parts.OfType<JsonObject>().Select(part => part["functionResponse"]).OfType<JsonObject>().FirstOrDefault() is { } first)
        {
            var own = first["__meta"] as JsonObject ?? new JsonObject();
            own[Foxwarm.Channels.WebUi.ConversationFiles.Field] = entry.WithState(state => entry.TurnStart ??= state.NextMessageSeq);
            first["__meta"] = own;
        }
        if (CurrentInitiator() is not { } initiator)
            return;
        foreach (
            var response in parts
                .OfType<JsonObject>()
                .Select(part => part["functionResponse"])
                .OfType<JsonObject>()
        )
        {
            var meta = response["__meta"] as JsonObject ?? new JsonObject();
            meta[TurnInitiator.Field] = initiator.ToJson();
            response["__meta"] = meta;
        }
    }

    private static JsonObject SessionTag(SessionState state) =>
        new()
        {
            ["system"] =
                $"<foxwarm-system kind=\"session\" currentSessionId=\"{EscapeFoxwarmAttribute(state.Id)}\""
                + SessionBoundary.Placement(state)
                + " />",
        };

    internal static string EscapeFoxwarmAttribute(string value)
    {
        var normalized = new string(
            value
                .Replace("\r\n", "\n", StringComparison.Ordinal)
                .Replace('\r', '\n')
                .Select(character =>
                    character switch
                    {
                        >= '\u0000'
                        and <= '\u0008'
                        or '\u000B'
                        or '\u000C'
                        or >= '\u000E'
                        and <= '\u001F'
                        or '\u007F' => ' ',
                        '\n' => ' ',
                        _ => character,
                    }
                )
                .ToArray()
        );
        var collapsed = new StringBuilder(normalized.Length);
        var pendingWhitespace = false;
        foreach (var character in normalized)
        {
            if (IsEcmaWhitespace(character))
            {
                pendingWhitespace = collapsed.Length > 0;
                continue;
            }
            if (pendingWhitespace)
                collapsed.Append(' ');
            collapsed.Append(character);
            pendingWhitespace = false;
        }
        normalized = collapsed.ToString();
        return normalized
            .Replace("&", "&amp;", StringComparison.Ordinal)
            .Replace("<", "&lt;", StringComparison.Ordinal)
            .Replace(">", "&gt;", StringComparison.Ordinal)
            .Replace("\"", "&quot;", StringComparison.Ordinal)
            .Replace("'", "&apos;", StringComparison.Ordinal);
    }

    private static bool IsEcmaWhitespace(char character) =>
        character
            is '\u0009'
                or '\u000A'
                or '\u000B'
                or '\u000C'
                or '\u000D'
                or '\u0020'
                or '\u00A0'
                or '\u1680'
                or '\u2028'
                or '\u2029'
                or '\u202F'
                or '\u205F'
                or '\u3000'
                or '\uFEFF'
        || character is >= '\u2000' and <= '\u200A';
}
