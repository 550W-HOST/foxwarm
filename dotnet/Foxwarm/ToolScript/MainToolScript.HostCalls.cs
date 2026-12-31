using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.ToolScript;

internal sealed partial class MainToolScript
{
    private async Task<JsonNode?> HostCallAsync(
        string name,
        JsonArray positional,
        JsonObject kwargs,
        ActiveRun run,
        ToolScriptDataBudget budget
    )
    {
        run.RequireHostAdmission();
        var record = run.Record;
        var context = run.Context;
        record["hostCallCount"] = (int)Number(record["hostCallCount"], 0) + 1;
        var last = new JsonObject
        {
            ["functionName"] = name,
            ["startedAt"] = Now(),
            ["status"] = "running",
        };
        record["lastHostCall"] = last;
        var watch = Stopwatch.StartNew();
        // Like a tool call's duration, a host call's leaves out approval waits, including those
        // of nested calls; its startedAt moves later by that wait.
        var approvalWait = new Foxwarm.Tools.ToolApprovalWaitMeter();
        using var waiting = Foxwarm.Tools.ToolApprovalWaitMeter.Enter(approvalWait);
        JsonObject? subcall = null;
        try
        {
            switch (name)
            {
                case "previous_call":
                    if (!context.CanReadPreviousCalls)
                        throw new InvalidDataException("previous_call isn't available in timer, webhook or granted skill scripts.");
                    if (kwargs.Count != 0 || positional.Count != 1 || Text(positional[0]) is not { } reference)
                        throw new InvalidDataException("previous_call requires one string reference.");
                    return context.Owner.PreviousCalls.Get(reference, budget, record);
                case "ctl":
                case "call_tool":
                    var wrapper =
                        name == "ctl" ? CtlWrapper(positional, kwargs) : Wrapper(positional, kwargs);
                    var toolName = Text(wrapper["name"]) ?? Text(wrapper["toolId"]) ?? "call_tool";
                    last["summaryName"] = toolName;
                    var arguments = wrapper["args"] as JsonObject ?? new JsonObject();
                    arguments.Remove("__confirm");
                    var summary =
                        Text(arguments["filePath"])
                        ?? Text(arguments["command"])
                        ?? string.Join(", ", arguments.Select(pair => pair.Key).Take(2));
                    if (summary.Length > 80)
                        summary = summary[..80] + "…";
                    subcall = new JsonObject
                    {
                        ["id"] = "tsc_" + Guid.NewGuid().ToString("N"),
                        ["name"] = toolName,
                        ["argsSummary"] = summary,
                        ["startedAt"] = Now(),
                        ["status"] = "running",
                        ["isMcp"] =
                            Text(wrapper["source"]) == "mcp"
                            || (
                                Text(wrapper["toolId"])
                                    ?.StartsWith("mcp:", StringComparison.Ordinal)
                                ?? false
                            ),
                    };
                    var subCalls =
                        record["subCalls"] as JsonArray
                        ?? throw new InvalidDataException("Missing ToolScript subcall state.");
                    subCalls.Add(subcall);
                    var ordinal = subCalls.Count;
                    // subCalls restarts each slice; the persisted run total keeps run-wide IDs unique.
                    var runOrdinal = (int)Number(record["subCallTotal"], 0) + 1;
                    record["subCallTotal"] = runOrdinal;
                    Emit();
                    var previousDeliveryCapture = context.SessionMessageDelivered;
                    var previousPlacementCapture = context.ExecPlacementObserved;
                    var previousCaptionCapture = context.FileCaptioned;
                    var previousTargetCapture = context.TargetObserved;
                    var previousPathsCapture = context.PathsObserved;
                    var previousImageCapture = context.ImageProduced;
                    var previousRunId = context.ToolScriptRunId;
                    var previousOrdinal = context.SubCallOrdinal;
                    var previousRunOrdinal = context.RunSubCallOrdinal;
                    JsonNode? result;
                    try
                    {
                        // Every committed delivery of the call, in order, including those of a
                        // nested run. Presented at once so a background hand-off can tell which
                        // deliveries the tool row already shows.
                        context.SessionMessageDelivered = delivery =>
                        {
                            void Record()
                            {
                                if (subcall["sessionMessages"] is not JsonArray deliveries)
                                    subcall["sessionMessages"] = deliveries = new JsonArray();
                                var evidence = (JsonObject)delivery.DeepClone();
                                evidence["id"] = Foxwarm.Tools.SessionToolExecutor.DeliveryId(
                                    Required(subcall, "id"),
                                    deliveries.Count
                                );
                                deliveries.Add(evidence);
                                if (context.Detach is { Detached: true } handedOff)
                                    handedOff.Deliveries.Add((JsonObject)evidence.DeepClone());
                                Emit();
                            }
                            if (context.Detach is { } detach)
                                lock (detach.Gate)
                                    Record();
                            else
                                Record();
                        };
                        context.ExecPlacementObserved = placement =>
                            subcall["exec"] = placement.DeepClone();
                        context.FileCaptioned = caption =>
                            subcall["fileCaption"] = caption.DeepClone();
                        context.TargetObserved = target => subcall["target"] = target.DeepClone();
                        context.PathsObserved = paths =>
                            subcall["resolvedPaths"] = paths.DeepClone();
                        context.ImageProduced = blob => NoteProducedImage(record, blob);
                        context.ToolScriptRunId = Required(record, "runId");
                        context.SubCallOrdinal = ordinal;
                        context.RunSubCallOrdinal = runOrdinal;
                        // Restore only at the host boundary, after the script-visible summary
                        // and before resolution and authorization. Mask echoes on the way back.
                        var pairs = context.Owner.PreviousCalls.Restore(record, toolName, arguments, budget);
                        string Mask(string text)
                        {
                            foreach (var (mask, original) in pairs.OrderByDescending(pair => pair.Value.Length))
                                text = text.Replace(original, mask, StringComparison.Ordinal);
                            return text;
                        }
                        try
                        {
                            result = await context.CallTool(wrapper, budget, run.Token);
                        }
                        catch (Exception error) when (pairs.Count > 0 && error is InvalidOperationException or InvalidDataException or ArgumentException)
                        {
                            throw new InvalidDataException(Mask(error.Message));
                        }
                        if (pairs.Count > 0)
                            result = PreviousToolCalls.Transform(result, Mask);
                    }
                    finally
                    {
                        context.SessionMessageDelivered = previousDeliveryCapture;
                        context.ExecPlacementObserved = previousPlacementCapture;
                        context.FileCaptioned = previousCaptionCapture;
                        context.TargetObserved = previousTargetCapture;
                        context.PathsObserved = previousPathsCapture;
                        context.ImageProduced = previousImageCapture;
                        context.ToolScriptRunId = previousRunId;
                        context.SubCallOrdinal = previousOrdinal;
                        context.RunSubCallOrdinal = previousRunOrdinal;
                    }
                    budget.JsonValue(result);
                    // The same bounded effect facts a direct call's response gives the activity
                    // index, kept because a subcall's result is not persisted.
                    if (
                        Foxwarm.Sessions.ArchiveToolEffects.ResultEffect(
                            Text((subcall["target"] as JsonObject)?["name"]) ?? toolName,
                            result
                        )
                        is { } effect
                    )
                        subcall["effect"] = effect;
                    (
                        record["executedTools"] as JsonArray
                        ?? throw new InvalidDataException("Missing ToolScript tool history.")
                    ).Add((JsonNode?)toolName);
                    return result;
                case "request_model_without_context":
                    var prompt =
                        positional.Count > 0 ? Text(positional[0]) : Text(kwargs["prompt"]);
                    if (prompt is null)
                        throw new InvalidDataException(
                            "request_model_without_context requires a string prompt."
                        );
                    var modelValue = positional.Count > 1 ? positional[1] : kwargs["model"];
                    var model = Text(modelValue);
                    if (modelValue is not null && model is null)
                        throw new InvalidDataException(
                            "request_model_without_context model must be a string."
                        );
                    var search = positional.Count > 2 ? positional[2] : kwargs["web_search"];
                    var requireSearch = false;
                    if (search is not null && !(search is JsonValue flag && flag.TryGetValue(out requireSearch)))
                        throw new InvalidDataException(
                            "request_model_without_context web_search must be a boolean."
                        );
                    var answer = await context.RequestModel(
                        new ToolScriptModelCall(model, prompt, WebSearch: requireSearch),
                        budget,
                        run.Token
                    );
                    budget.JsonValue(answer);
                    NoteModelImages(record, answer);
                    return answer;
                case "request_model":
                    var call = RequestModelCall(positional, kwargs);
                    // The host's own copy of the messages and declarations.
                    foreach (var message in call.Conversation!.Messages)
                        budget.JsonValue(message);
                    budget.JsonValue(call.Conversation.Tools);
                    AdmitRequestReferences(context.Owner, record, call.Conversation);
                    var response = await context.RequestModel(call, budget, run.Token);
                    budget.JsonValue(response);
                    if (response["message"] is JsonObject produced)
                        NoteModelImages(record, produced);
                    return response;
                case "session_create":
                case "session_step":
                case "session_recv":
                case "session_resume_agent":
                    throw new NotSupportedException(
                        "Managed ToolScript host functions are not available on this Main server."
                    );
                default:
                    throw new InvalidDataException(
                        "Unknown ToolScript host function: "
                            + name
                            + ". Available functions are call_tool, ctl, ask_agent, request_model_without_context and request_model."
                    );
            }
        }
        catch (Exception error)
        {
            last["status"] = "failed";
            last["error"] = error.Message;
            if (subcall is not null)
            {
                subcall["status"] = "failed";
                subcall["error"] = error.Message;
            }
            throw;
        }
        finally
        {
            var elapsed = watch.Elapsed;
            var durationMs = Math.Max(0, WholeMilliseconds(elapsed - approvalWait.Total));
            var waitedMs = WholeMilliseconds(elapsed) - durationMs;
            void Shift(JsonObject value)
            {
                if (waitedMs > 0)
                    value["startedAt"] = (long)Number(value["startedAt"], 0) + waitedMs;
            }
            last["durationMs"] = durationMs;
            Shift(last);
            if (Text(last["status"]) == "running")
                last["status"] = "completed";
            if (subcall is not null)
            {
                subcall["durationMs"] = durationMs;
                Shift(subcall);
                if (Text(subcall["status"]) == "running")
                    subcall["status"] = "completed";
                Emit();
            }
        }
        void Emit()
        {
            var data = record["subCalls"] as JsonArray;
            if (data is null)
                return;
            budget.JsonValue(data);
            context.Progress?.Invoke((JsonArray)data.DeepClone());
        }
    }

    private static readonly HashSet<string> Metadata = new(
        ["toolId", "source", "name", "server", "nodeId", "args"],
        StringComparer.Ordinal
    );
    private static readonly HashSet<string> NodeNames = new(
        [
            "read",
            "write",
            "edit",
            "image_crop",
            "image_write_to_file",
            "send_file",
            "exec",
            "browser_tabs",
            "browser_open",
            "browser_close",
            "browser_navigate",
            "browser_read",
            "browser_screenshot",
            "browser_click",
            "browser_fill",
            "browser_type",
            "browser_press",
            "browser_select",
            "browser_scroll",
            "browser_wait",
            "browser_evaluate",
            "terminal_open",
            "terminal_send",
            "terminal_read",
            "terminal_resize",
            "terminal_close",
        ],
        StringComparer.Ordinal
    );

    // ctl(command, values=None) is call_tool("ctl", {"command": command, "values": values}).
    private static JsonObject CtlWrapper(JsonArray positional, JsonObject kwargs)
    {
        foreach (var key in kwargs.Select(pair => pair.Key))
            if (key is not ("command" or "values"))
                throw new InvalidDataException(
                    "ctl() got an unexpected keyword argument '" + key + "'."
                );
        if (positional.Count > 2)
            throw new InvalidDataException("ctl() takes at most two arguments: command and values.");
        if (positional.Count > 0 && kwargs.ContainsKey("command"))
            throw new InvalidDataException("ctl() got multiple values for argument 'command'.");
        if (positional.Count > 1 && kwargs.ContainsKey("values"))
            throw new InvalidDataException("ctl() got multiple values for argument 'values'.");
        var command =
            Text(positional.Count > 0 ? positional[0] : kwargs["command"])
            ?? throw new InvalidDataException("ctl() requires a command string.");
        var values = positional.Count > 1 ? positional[1] : kwargs["values"];
        if (values is not null and not JsonObject)
            throw new InvalidDataException("ctl() values must be a dict or None.");
        var args = new JsonObject { ["command"] = command };
        if (values is not null)
            args["values"] = values.DeepClone();
        return new JsonObject
        {
            ["name"] = "ctl",
            ["args"] = args,
            ["source"] = "builtin",
        };
    }

    private static JsonObject Wrapper(JsonArray positional, JsonObject kwargs)
    {
        if (positional.Count > 2)
            throw new InvalidDataException("call_tool supports at most two positional arguments.");
        var first = positional.Count > 0 ? positional[0] : null;
        if (first is not null && first is not JsonObject && Text(first) is null)
            throw new InvalidDataException("call_tool requires a tool name or descriptor.");
        JsonObject Mapping(JsonNode? node, bool supplied) =>
            node is JsonObject obj ? obj
            : !supplied ? new()
            : throw new InvalidDataException("call_tool args must be an object.");
        var second = Mapping(positional.Count > 1 ? positional[1] : null, positional.Count > 1);
        var descriptor = first as JsonObject ?? new JsonObject();
        var result = new JsonObject();
        var args = new JsonObject();
        void Copy(JsonObject source, bool metadata)
        {
            foreach (var (key, value) in source)
                if (Metadata.Contains(key) == metadata && key != "args")
                    (metadata ? result : args)[key] = value?.DeepClone();
        }
        void Arguments(JsonObject source)
        {
            foreach (var (key, value) in source)
                args[key] = value?.DeepClone();
        }
        var explicitArgs = Mapping(kwargs["args"], kwargs.ContainsKey("args"));
        if (first is JsonObject)
        {
            Copy(descriptor, true);
            Copy(kwargs, true);
            Copy(descriptor, false);
            Arguments(second);
            Arguments(Mapping(descriptor["args"], descriptor.ContainsKey("args")));
            Copy(kwargs, false);
            Arguments(explicitArgs);
        }
        else
        {
            Copy(kwargs, true);
            if (Text(first) is string name)
                result[name.Contains(':') ? "toolId" : "name"] = name;
            Arguments(second);
            Arguments(explicitArgs);
            Copy(kwargs, false);
        }
        result["args"] = args;
        if (!result.ContainsKey("source") && Text(result["name"]) is string toolName)
            result["source"] = NodeNames.Contains(toolName) ? "node" : "builtin";
        return result;
    }

    private static JsonObject Project(
        JsonObject record,
        bool lean,
        string? stdoutDelta = null,
        bool executionOwner = false,
        long? asOf = null
    )
    {
        if (record["skillRunGrant"] is not null && !executionOwner)
            return GrantedToolScript.Project(record, asOf);
        _ = new ToolScriptStdout(Text(record["stdout"]) ?? "");
        var budget = new ToolScriptDataBudget();
        budget.JsonValue(record);
        var output = new JsonObject();
        var status = GrantedToolScript.EffectiveStatus(record, asOf);
        output["status"] = status;
        output["runId"] = record["runId"]?.DeepClone();
        if (!lean)
            output["mode"] = record["mode"]?.DeepClone();
        var text = stdoutDelta ?? Text(record["stdout"]) ?? "";
        if (!lean || text.Length > 0)
            output["stdout"] = text;
        if (record.ContainsKey("lastResult") && (!lean || status == "completed"))
        {
            output["result"] = record["lastResult"]?.DeepClone();
            if (output["result"] is JsonObject inlineResult)
            {
                if (
                    inlineResult["inlineData"] is JsonObject inline
                    && Text(inline["data"]) is not null
                )
                {
                    output["inlineData"] = inline.DeepClone();
                    inlineResult["inlineData"] =
                        $"[image promoted, mimeType={Text(inline["mimeType"]) ?? "unknown"}]";
                }
                if (inlineResult["inlineDataItems"] is JsonArray { Count: > 0 } items)
                {
                    output["inlineDataItems"] = items.DeepClone();
                    inlineResult["inlineDataItems"] = $"[{items.Count} image(s) promoted]";
                }
            }
            // Granted return values are data, including in runner diagnostics. Their records
            // never used result admission, so missing resultImages is not a legacy permission.
            if (
                record["skillRunGrant"] is null
                && output["result"] is JsonObject result
                && result["parts"] is JsonArray parts
            )
            {
                // A run completed with admission stores its admitted blobs (`resultImages`), and
                // only those are promoted. A record without the field completed before admission
                // existed, under the policy of its time, and keeps promoting every reference
                // (read-old/write-new: persisted history projects as before).
                var admitted = record.ContainsKey("resultImages")
                    ? (record["resultImages"] as JsonArray ?? [])
                        .Select(Text)
                        .OfType<string>()
                        .ToHashSet(StringComparer.Ordinal)
                    : null;
                var images = parts
                    .OfType<JsonObject>()
                    .Where(part =>
                        Foxwarm.Images.ImageBlobStore.NormalizeToolReference(part) is { } reference
                        && (admitted is null || admitted.Contains(Text(reference["blobId"])!))
                    )
                    .ToArray();
                // Audio is promoted only when admitted; records from before audio admission
                // never carried audio parts.
                var audio = parts
                    .OfType<JsonObject>()
                    .Where(part =>
                        Foxwarm.Images.ImageBlobStore.NormalizeAudioReference(part) is { } reference
                        && admitted?.Contains(Text(reference["blobId"])!) == true
                    )
                    .ToArray();
                if (images.Length > 0 || audio.Length > 0)
                {
                    if (images.Length > 0)
                        output["imageParts"] = new JsonArray(
                            images.Select(part => part.DeepClone()).ToArray()
                        );
                    if (audio.Length > 0)
                        output["audioParts"] = new JsonArray(
                            audio.Select(part => part.DeepClone()).ToArray()
                        );
                    var promoted = images.Concat(audio).ToArray();
                    var survivors = new JsonArray(
                        parts
                            .Where(part => !promoted.Contains(part))
                            .Select(part => part?.DeepClone())
                            .ToArray()
                    );
                    foreach (var image in images)
                        if (Text(image["text"]) is { Length: > 0 } imageText)
                            survivors.Add(new JsonObject { ["text"] = imageText });
                    var placeholder = string.Join(
                        " ",
                        new[]
                        {
                            images.Length > 0 ? $"[{images.Length} image part(s) promoted]" : null,
                            audio.Length > 0 ? $"[{audio.Length} audio part(s) promoted]" : null,
                        }.OfType<string>()
                    );
                    if (survivors.Count > 0)
                    {
                        survivors.Add((System.Text.Json.Nodes.JsonNode?)(placeholder));
                        result["parts"] = survivors;
                    }
                    else
                        result["parts"] = placeholder;
                }
            }
        }
        if (status != Text(record["status"]))
            output["error"] = "The skill run grant deadline expired.";
        else if (record.ContainsKey("error"))
            output["error"] = record["error"]?.DeepClone();
        if (status == "waiting" && record["waiting"] is JsonObject waiting)
        {
            output["waitingReason"] = waiting["reason"]?.DeepClone();
            foreach (var key in new[] { "continuationId", "question" })
                if (waiting.ContainsKey(key))
                    output[key] = waiting[key]?.DeepClone();
        }
        if (!lean)
            foreach (
                var key in new[]
                {
                    "ownerSessionId",
                    "received",
                    "agentName",
                    "scriptPath",
                    "filePath",
                    "vmRuntime",
                    "executedTools",
                    "subCalls",
                    "hostCallCount",
                    "lastHostCall",
                    "relatedManagedSessions",
                    "timeoutSecs",
                    "createdAt",
                    "updatedAt",
                    "startedAt",
                    "completedAt",
                    "cancelledAt",
                }
            )
                if (record.ContainsKey(key))
                    output[key] = record[key]?.DeepClone();
        // A nested granted invocation may carry private audit metadata on its target.
        Foxwarm.Sessions.InputSender.Strip(output["subCalls"]);
        return output;
    }
}
