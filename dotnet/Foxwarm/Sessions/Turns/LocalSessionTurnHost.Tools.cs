using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

public sealed partial class LocalSessionTurnHost
{
    private static JsonNode ModelToolResponse(JsonNode? value) =>
        value is JsonObject or JsonArray
            ? value.DeepClone()
            : new JsonObject { ["output"] = value?.DeepClone() };

    // Keep the structure (including error and media fields) and just quote the
    // numbers that cannot survive Archive admission. The tool has already run.
    private static void PreserveResultNumbers(JsonNode? node)
    {
        if (node is JsonObject obj)
        {
            for (var i = 0; i < obj.Count; i++)
            {
                var child = obj.GetAt(i).Value;
                if (child is JsonValue value && EcmaJson.NeedsNumberText(value))
                    obj.SetAt(i, value.ToJsonText());
                else
                    PreserveResultNumbers(child);
            }
        }
        else if (node is JsonArray array)
        {
            for (var i = 0; i < array.Count; i++)
                if (array[i] is JsonValue value && EcmaJson.NeedsNumberText(value))
                    array[i] = value.ToJsonText();
                else
                    PreserveResultNumbers(array[i]);
        }
    }

    internal async Task<JsonArray> ExecuteToolBatchAsync(
        IReadOnlyList<(JsonObject Call, JsonObject? Preset)> planned,
        CancellationToken token,
        bool modelCalls = true,
        bool budgetResults = false
    )
    {
        var results = new TurnToolExecution?[planned.Count];
        // The Session's Node and cwd once each call settled, including a cwd it changed.
        var placements = new (string? Node, string? Cwd)?[planned.Count];
        var nodesBefore = new (string? Node, bool Known)[planned.Count];
        var executor = tools as SessionToolExecutor;
        var order = planned.Select(item => ToolBatchOrder.Describe(item.Call)).ToArray();
        var snapshots = new SessionToolExecutor.BatchPlacement?[planned.Count];
        var preparation = new TurnToolPreparation?[planned.Count];
        var pending = Enumerable.Range(0, planned.Count).ToList();
        var queue = new Queue<int>();
        var running = new Dictionary<int, Task<TurnToolExecution>>();
        var replay = 0;
        var selectionFailed = false;
        const int limit = 8;
        // Leave room for one nested run per outer script or skill. The tenant's
        // normal admission check still applies to every run, nested or otherwise.
        var scriptLimit = executor?.Manager.Capabilities.Limits is { } limits
            ? Math.Max(1, limits.ToolScriptRuns / 2) : int.MaxValue;

        async Task<TurnToolExecution> RunAsync(int index)
        {
            using var scope = snapshots[index] is { } snapshot ? executor!.UseBatchPlacement(snapshot) : null;
            return await ExecutePlannedToolAsync(planned[index], token, preparation[index], index, planned.Count);
        }

        async Task DispatchReadyAsync()
        {
            if (selectionFailed)
            {
                foreach (var index in pending)
                    results[index] = TraceUnstarted(planned[index].Call, new(ToolFailure.Result(
                        "Tool call was not started because Node selection failed.", "tool_call_skipped")));
                pending.Clear();
                return;
            }
            if (queue.Count == 0 && running.Count < limit && pending.Count > 0)
            {
                var placement = executor?.CapturePlacement();
                var scripts = running.Keys.Count(i => order[i].Kind == ToolBatchKind.Script);
                bool Ready(int index)
                {
                    for (var i = 0; i < index; i++)
                    {
                        // A settled command may still be waiting to publish its cwd.
                        var awaitingReplay = executor is not null && i >= replay && order[i].Moves;
                        if ((results[i] is null || awaitingReplay) && order[index].WaitsFor(order[i], placement?.Cwd))
                            return false;
                    }
                    return order[index].Kind != ToolBatchKind.Script || ++scripts <= scriptLimit;
                }
                var ready = pending.Where(Ready).ToArray();
                var parallel = ready.Length + running.Count > 1;
                var group = new TurnToolPreparation?[ready.Length];
                using var scope = placement is null ? null : executor!.UseBatchPlacement(placement);
                for (var i = 0; i < ready.Length; i++)
                {
                    var index = ready[i];
                    pending.Remove(index);
                    queue.Enqueue(index);
                    var item = planned[index];
                    if (placement is null || !parallel && order[index].Kind != ToolBatchKind.Command)
                        continue;
                    snapshots[index] = order[index].Kind == ToolBatchKind.Script
                        ? placement with { Script = new(executor!.Hosted, placement.Node, placement.Cwd) }
                        : placement;
                    if (item.Preset is null && item.Call["argsParseError"] is null
                        && !token.IsCancellationRequested && !Closing && !executor!.PolicyUnavailable)
                        group[i] = await executor.PrepareBatchCallAsync(item.Call, token);
                }
                if (executor is not null && group.Length > 0)
                    await executor.SettleApprovalsAsync(group, token);
                for (var i = 0; i < group.Length; i++)
                {
                    var prepared = group[i];
                    // A call queued behind the cap must discover its Node again on admission.
                    if (i + running.Count >= limit && prepared?.Resolution is { } resolution)
                        prepared = prepared with { Resolution = new(resolution.Fresh) };
                    preparation[ready[i]] = prepared;
                }
            }
            while (running.Count < limit && queue.TryDequeue(out var index))
            {
                if (order[index].Kind is ToolBatchKind.Barrier or ToolBatchKind.Script && executor is not null)
                    nodesBefore[index] = (executor.SessionPlacement.Node, true);
                running.Add(index, RunAsync(index));
            }
            await Task.WhenAny(running.Values);
            foreach (var (index, work) in running.Where(pair => pair.Value.IsCompleted).ToArray())
            {
                running.Remove(index);
                results[index] = await work;
                if (IsNodeSelection(planned[index].Call) && !SelectionSucceeded(results[index]!.Response))
                    selectionFailed = true;
            }
            // An earlier call must have captured its placement before a later one
            // publishes changes. A running query already has its own snapshot.
            while (executor is not null && replay < planned.Count)
            {
                var index = replay;
                if (results[index] is null && !running.ContainsKey(index))
                    break;
                if (order[index].Moves || order[index].Kind == ToolBatchKind.Barrier)
                {
                    if (results[index] is not { } result)
                        break;
                    if (snapshots[index]?.Script is { } script)
                    {
                        nodesBefore[index] = (executor.SessionPlacement.Node, true);
                        try { await executor.PublishScriptPlacementAsync(script); }
                        catch (Exception error) when (error is IOException or InvalidOperationException or ArgumentException)
                        {
                            results[index] = result with { Response = ToolFailure.Result(error.Message) };
                        }
                    }
                    else
                        results[index] = await executor.ReplayCwdAsync(result);
                }
                placements[index] = executor.SessionPlacement;
                replay++;
            }
        }
        try
        {
            while (pending.Count + queue.Count + running.Count > 0)
                await DispatchReadyAsync();
        }
        catch
        {
            // An unexpected host failure aborts admission and replay. Detached
            // subcalls must not be left waiting on a publication that cannot run.
            foreach (var snapshot in snapshots)
                snapshot?.Script?.AbandonPublication();
            await Task.WhenAll(running.Values);
            throw;
        }
        var parts = new JsonArray();
        for (var index = 0; index < planned.Count; index++)
        {
            var call = planned[index].Call;
            var result =
                results[index]
                ?? throw new InvalidOperationException("Tool segment did not settle its call.");
            var response = new JsonObject
            {
                ["tool_use_id"] =
                    SessionWait.Text(call["id"])
                    ?? throw new InvalidOperationException(
                        "Canonical function call is missing its stable ID."
                    ),
                ["name"] = SessionWait.Text(call["name"]) ?? "",
                ["response"] = ModelToolResponse(result.Response),
            };
            if (modelCalls && executor is not null
                && SessionCatalog.Flag((result.Response as JsonObject)?["canceled"]) != true)
                executor.RememberCall(call, response["response"] as JsonObject);
            if (result.Timing is not null)
                response["executionTiming"] = result.Timing.DeepClone();
            if (
                (result.Response as JsonObject)?["error"] is null
                && result.ResolvedPaths is { Count: > 0 } paths
            )
                response["__meta"] = new JsonObject { ["resolvedPaths"] = paths.DeepClone() };
            if (
                SessionWait.Text(call["name"]) == "edit"
                && response["response"] is JsonObject edit
                && edit["error"] is null
                && edit["replacedLines"] is JsonArray lines
            )
            {
                edit.Remove("replacedLines");
                var meta = response["__meta"] as JsonObject ?? new JsonObject();
                meta["replacedLines"] = lines;
                response["__meta"] = meta;
            }
            // A write without overwrite succeeds only for a new file.
            if (SessionWait.Text(call["name"]) == "write" && response["response"] is JsonObject written
                && written["error"] is null && call["args"] is JsonObject writeArgs && !SessionCatalog.Flag(writeArgs["overwrite"]))
            {
                var meta = response["__meta"] as JsonObject ?? new JsonObject();
                meta["created"] = true;
                response["__meta"] = meta;
            }
            if (result.Target is { } target)
            {
                var meta = response["__meta"] as JsonObject ?? new JsonObject();
                meta["target"] = target.DeepClone();
                response["__meta"] = meta;
            }
            // Display base for file links the model writes after this call: the Session's Node
            // and cwd once the call settled, including a cwd the call itself changed. Without a
            // Node (a runtime without master, Node unset) it records none, so later links stay plain.
            if (placements[index] is { } after)
            {
                var meta = response["__meta"] as JsonObject ?? new JsonObject();
                var value = new JsonObject();
                if (after.Node is not null)
                    value["node"] = after.Node;
                if (after.Cwd is { Length: > 0 } cwd)
                    value["cwd"] = cwd;
                meta["placementAfter"] = value;
                // Only a call that moved the Session to another Node records where it was, so the
                // WebUI can show the move; like placementAfter it never reaches a model request.
                if (nodesBefore[index] is { Known: true } before && before.Node != after.Node)
                    meta["placementBefore"] = before.Node is null
                        ? new JsonObject()
                        : new JsonObject { ["node"] = before.Node };
                response["__meta"] = meta;
            }
            if (result.ExecPlacement is { } placement)
            {
                var meta = response["__meta"] as JsonObject ?? new JsonObject();
                meta["exec"] = placement.DeepClone();
                response["__meta"] = meta;
            }
            if (result.Approval is { } approval)
            {
                var meta = response["__meta"] as JsonObject ?? new JsonObject();
                meta["approval"] = approval.DeepClone();
                response["__meta"] = meta;
            }
            if (result.SessionMessages is { Count: > 0 } deliveries)
            {
                var meta = response["__meta"] as JsonObject ?? new JsonObject();
                meta["sessionMessages"] = deliveries.DeepClone();
                response["__meta"] = meta;
            }
            if (result.ToolScriptSubCalls is { } scriptCalls)
            {
                var meta = response["__meta"] as JsonObject ?? new JsonObject();
                meta["toolScriptSubCalls"] = scriptCalls.DeepClone();
                response["__meta"] = meta;
            }
            var wrapper = new JsonObject
            {
                ["role"] = "tool",
                ["parts"] = new JsonArray(new JsonObject { ["functionResponse"] = response }),
            };
            if (store is ISessionAuthority persistent)
            {
                try
                {
                    await persistent.Images.ExternalizeMessageAsync(wrapper);
                }
                catch (Exception error)
                    when (error is Foxwarm.Images.ImageInputException or Foxwarm.Limits.TenantLimitException)
                {
                    response["response"] = ToolFailure.Result(
                        error.Message + " The tool call completed; its effects were not reversed."
                    );
                    response.Remove("__meta");
                    wrapper["parts"] = new JsonArray(
                        new JsonObject { ["functionResponse"] = response.DeepClone() }
                    );
                }
            }
            PreserveResultNumbers(wrapper["parts"]);
            foreach (var part in wrapper["parts"]!.AsArray())
                parts.Add(part!.DeepClone());
        }
        if (budgetResults && executor is not null)
        {
            var model = entry.WithState(state => SessionWait.Text(state.AuthorityEnvelope["model"]));
            var contextLimit = executor.Manager.Models.Resolve(model).ContextLimit;
            await ToolOutputGuard.GuardBatchAsync(
                parts, planned, results, contextLimit,
                (i, text) =>
                {
                    var node = results[i]!.OutputNode;
                    var workspace = executor.Manager.Capabilities.MasterNode
                        ? executor.Manager.AgentDirectory(executor.Hosted.Agent) : "";
                    return executor.SaveToolOutputAsync(text, node, workspace, token);
                }
            );
        }
        return parts;
    }

    private static bool IsNodeSelection(JsonObject call)
    {
        var name = SessionWait.Text(call["name"]);
        var args = call["args"] as JsonObject;
        if (name == "node")
            return SessionWait
                    .Text(args?["action"])
                    ?.Trim()
                    .Equals("select", StringComparison.OrdinalIgnoreCase) == true;
        return name == "ctl" && args is not null && CtlParser.SelectsNode(args);
    }

    private static bool SelectionSucceeded(JsonNode? result) =>
        result is JsonObject value
        && value["error"] is null
        && value["canceled"]?.GetValue<bool>() != true
        && SessionWait.Text(value["nodeId"]) is { Length: > 0 };

    private async Task<TurnToolExecution> ExecutePlannedToolAsync(
        (JsonObject Call, JsonObject? Preset) planned,
        CancellationToken token,
        TurnToolPreparation? prepared = null,
        int? index = null,
        int? total = null
    )
    {
        var call = planned.Call;
        // A prepared approval of a call skipped before it starts ends with the call.
        async Task<TurnToolExecution> Skipped(TurnToolExecution value) =>
            TraceUnstarted(
                call,
                tools is SessionToolExecutor approving
                    ? await approving.SkippedPrepared(value, prepared, token)
                    : value
            );
        if (token.IsCancellationRequested || Closing)
            return await Skipped(
                new(
                    new JsonObject
                    {
                        ["canceled"] = true,
                        ["error"] =
                            $"Tool call was not started because {(Closing && !entry.WithState(state => state.Stopping) ? "process shutdown" : entry.ToolCancellationSource)} cancelled it; it was not executed.",
                        ["code"] = "tool_call_cancelled",
                    }
                )
            );
        if (planned.Preset is JsonObject preset)
            return TraceUnstarted(call, new((JsonObject)preset.DeepClone()));
        if (tools is ITurnToolControl fatal && fatal.PolicyUnavailable && prepared?.PolicyUnavailable != true)
            return await Skipped(
                new(
                    ToolFailure.Result(
                        "Tool call was not started because tool authorization policy was unavailable.",
                        "tool_call_skipped"
                    )
                )
            );
        if (
            call["argsParseError"] is JsonValue parse
            && parse.TryGetValue<string>(out var error)
            && error.Length > 0
        )
        {
            if (tools is SessionToolExecutor malformed)
                malformed.BroadcastVerboseToolStart(call);
            if (
                SessionWait.Text(call["name"]) == "submit_compact_plan"
                && tools is SessionToolExecutor compact
            )
                return await compact.ExecuteAttributedAsync(
                    (JsonObject)call.DeepClone(),
                    token,
                    index,
                    total
                );
            return TraceUnstarted(call, new(ToolFailure.Result(error)));
        }
        if (prepared?.Response is not null && tools is SessionToolExecutor executor)
            return TraceUnstarted(call, executor.PreparedFailure(prepared));
        entry.ToolProgress?.Invoke(call, true);
        try
        {
            var owned = (JsonObject)call.DeepClone();
            return tools is SessionToolExecutor current
                ? await current
                    .ExecuteAttributedAsync(owned, token, index, total, approved: prepared)
                    .ConfigureAwait(false)
                : new(await tools.ExecuteAsync(owned, token).ConfigureAwait(false));
        }
        catch (OperationCanceledException)
        {
            return new(
                ToolFailure.Result(
                    $"Tool request canceled by {entry.ToolCancellationSource} after dispatch. Started effects may have occurred and were not reversed.",
                    "tool_call_cancelled"
                )
            );
        }
        catch (Exception exception)
            when (exception is InvalidOperationException or IOException or ArgumentException)
        {
            return new(ToolFailure.Result(exception.Message));
        }
        finally
        {
            entry.ToolProgress?.Invoke(call, false);
        }
    }

    private TurnToolExecution TraceUnstarted(JsonObject call, TurnToolExecution result)
    {
        if (tools is SessionToolExecutor executor)
            executor.TraceUnstarted(call, result);
        return result;
    }
}
