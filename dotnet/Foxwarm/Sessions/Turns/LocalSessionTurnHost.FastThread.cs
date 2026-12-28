using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

public sealed partial class LocalSessionTurnHost
{
    private static (string Name, JsonObject Args) ForegroundTarget(JsonObject call) => ToolActivity.Target(
        SessionWait.Text(call["name"]) ?? "", call["args"] as JsonObject ?? new JsonObject()
    );

    // These operations refer to the calling assistant's canonical seq or change the history
    // root. Drain the other writer first, then use the established foreground batch path.
    private static bool NeedsForegroundAnchor(JsonObject call)
    {
        var (name, args) = ForegroundTarget(call);
        return name is "submit_compact_plan" or "compact_session" or "ask_user" or "desktop_request_access" or "wait"
            || name is "task" or "create_child_session" or "send_to_session"
                && SessionWait.Text(args["currentSessionTurnAction"]) is "end_turn" or "wait"
            || name == "create_child_session" && args["fork"]?.ToString() == "true";
    }

    private async Task BeginParallelAsync(
        string thread,
        JsonObject assistant,
        JsonObject? usage,
        SessionHistory history,
        FastThreadRun? run
    )
    {
        if (assistant["__meta"] is not JsonObject meta)
            assistant["__meta"] = meta = new JsonObject();
        meta["thread"] = thread;
        meta["basedOnSeq"] = history.LastOrDefault()?.Sequence;
        if (run is not null)
            meta["threadRevision"] = run.Revision;
        if (store is ISessionAuthority persistent)
            await persistent.Images.ExternalizeMessageAsync(assistant);
        await entry.SaveLane.BeginThreadToolsAsync(thread, assistant, usage);
    }

    private async Task<IReadOnlyList<JsonObject>> FinishParallelAsync(
        string thread,
        JsonObject assistant,
        JsonObject tool,
        ChatResult? result
    )
    {
        tool["__meta"] = new JsonObject { ["thread"] = thread };
        foreach (var part in tool["parts"]!.AsArray())
            if (part?["functionResponse"] is JsonObject response)
            {
                response["thread"] = thread;
                if (assistant["__meta"]?["automaticObservation"] is not null)
                    response["automaticObservation"] = true;
            }
        var rows = await entry.SaveLane.FinishThreadToolsAsync(thread, tool, clock);
        entry.InvokeCommitted(entry.Snapshot());
        result?.FinalizeHistory([rows[0]], entry.RecordBestEffortFailure);
        if (thread == "ordinary" && entry.AssistantCommitted is { } present)
            await present(rows[0]);
        return rows;
    }

    private async Task RunFastAsync(FastThreadRun run, CancellationToken token, CancellationToken shutdown)
    {
        using var request = CancellationTokenSource.CreateLinkedTokenSource(token, shutdown);
        // A distinct executor owns invocation state, approvals, receipts and ToolScript scopes.
        // It never enters BeginTurn, claims an input, or registers a second foreground token.
        var executor = ((SessionToolExecutor)tools).ForFastThread(run);
        var host = new LocalSessionTurnHost(entry, store, chat, executor, clock: clock, closing: closing);
        try
        {
            for (var iteration = 0; iteration < maxToolIterations; iteration++)
            {
                if (token.IsCancellationRequested || run.Paused || run.Finished || Closing)
                    return;
                var snapshot = entry.Snapshot();
                ChatResult result;
                try
                {
                    result = await run.Executor.RequestAsync(snapshot, iteration, request.Token);
                }
                catch (OperationCanceledException) when (request.IsCancellationRequested)
                {
                    return;
                }
                catch (Exception error) when (error is ModelRequestException or ModelPreparationException or ArgumentException)
                {
                    await FastStoppedAsync(run, error.Message);
                    return;
                }
                try
                {
                    var assistant = result.AssistantMessage;
                    if (assistant is null || ExtractFunctionCalls(assistant).Count == 0)
                    {
                        if (assistant is not null)
                        {
                            assistant["__meta"] ??= new JsonObject();
                            assistant["__meta"]!["thread"] = "fast";
                            assistant["__meta"]!["threadRevision"] = run.Revision;
                            assistant["__meta"]!["basedOnSeq"] = snapshot.History.LastOrDefault()?.Sequence;
                        }
                        var rows = await AppendHistoryMessageStrictAsync(assistant, result.Usage);
                        result.FinalizeHistory(rows, entry.RecordBestEffortFailure);
                        run.Finished = true;
                        return;
                    }
                    await host.ExecuteFastBatchAsync(run, snapshot.History, assistant, result, token);
                    if (run.Finished || run.Paused || token.IsCancellationRequested || Closing)
                        return;
                    if (run.Observation is { } observation)
                    {
                        var call = new JsonObject
                        {
                            ["id"] = "observe_" + Guid.NewGuid().ToString("N"),
                            ["name"] = observation["name"]!.DeepClone(),
                            ["args"] = observation["args"]!.DeepClone(),
                        };
                        await host.ExecuteFastBatchAsync(
                            run,
                            entry.WithState(state => state.History.Snapshot()),
                            new JsonObject
                            {
                                ["role"] = "model",
                                ["parts"] = new JsonArray(new JsonObject { ["functionCall"] = call }),
                                ["__meta"] = new JsonObject { ["automaticObservation"] = true },
                            },
                            null,
                            token
                        );
                    }
                }
                finally
                {
                    result.FinalizeHistory(null, entry.RecordBestEffortFailure);
                }
            }
            await FastStoppedAsync(run, new ToolLoopLimitException(maxToolIterations).Message);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }

    private async Task FastStoppedAsync(FastThreadRun run, string message)
    {
        run.Finished = true;
        await AppendHistoryMessageStrictAsync(new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject
            {
                ["system"] = SessionBoundary.SystemEvent("fast-thread-stopped", message, entry.State.Clock.Zone),
            }),
        });
    }

    private async Task ExecuteFastBatchAsync(
        FastThreadRun run,
        SessionHistory history,
        JsonObject assistant,
        ChatResult? result,
        CancellationToken token
    )
    {
        var calls = ExtractFunctionCalls(assistant);
        await BeginParallelAsync("fast", assistant, result?.Usage, history, run);
        var executor = (SessionToolExecutor)tools;
        executor.Hosted.FastToolModel.Value = run.Executor.ToolModel;
        executor.BeginBatch(assistant, result);
        try
        {
            // The configured automatic observation has no model proposal.
            var parts = await ExecuteToolBatchAsync(
                ToolCallControls.Plan(calls, result is not null && ConfirmModelCalls),
                token,
                modelCalls: result is not null
            );
            StampInitiator(parts);
            var rows = await FinishParallelAsync("fast", assistant,
                new JsonObject { ["role"] = "tool", ["parts"] = parts }, result);
            executor.ConsumeReceipts();
            await executor.CompleteBatchAsync(rows[^1], token.IsCancellationRequested);
        }
        finally
        {
            await executor.EndBatchAsync();
        }
    }
}
