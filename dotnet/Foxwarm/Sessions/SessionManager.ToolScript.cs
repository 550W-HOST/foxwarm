using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Tools;
using Foxwarm.ToolScript;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal async Task<JsonNode?> NormalizeToolScriptResultAsync(
        JsonNode? value,
        string name,
        ToolScriptDataBudget budget,
        Action<string>? imageProduced = null
    )
    {
        budget.JsonValue(value);
        var response = new JsonObject
        {
            ["tool_use_id"] = "toolscript-" + Guid.NewGuid().ToString("N"),
            ["name"] = name,
            ["response"] = value?.DeepClone(),
        };
        // Script results reach the model; audit evidence in nested messages does not.
        InputSender.Strip(response["response"]);
        var message = new JsonObject
        {
            ["role"] = "tool",
            ["parts"] = new JsonArray(new JsonObject { ["functionResponse"] = response }),
        };
        // The host call already settled. Deliver its real result before the next admission fence.
        await Images.ExternalizeMessageAsync(message);
        var envelope = message["parts"]![0]!["functionResponse"]!.AsObject();
        var result = envelope["response"];
        // Image and audio parts both travel back to the script as result parts.
        var images = message["parts"]!
            .AsArray()
            .OfType<JsonObject>()
            .Where(part => part.ContainsKey("inlineDataRef") || part.ContainsKey("audioRef"))
            .ToArray();
        // Only the parts externalized from the response are media results of the call.
        if (imageProduced is not null)
            foreach (var image in images)
                if (
                    (
                        Foxwarm.Images.ImageBlobStore.NormalizeToolReference(image)
                        ?? Foxwarm.Images.ImageBlobStore.NormalizeAudioReference(image)
                    )
                        is { } reference
                    && SessionWait.Text(reference["blobId"]) is { Length: > 0 } blob
                )
                    imageProduced(blob);
        if (images.Length > 0 && result is JsonObject obj)
        {
            var parts = obj["parts"] as JsonArray ?? new JsonArray();
            foreach (var image in images)
                parts.Add(image.DeepClone());
            obj["parts"] = parts;
        }
        envelope.Remove("response");
        return result;
    }

    /// <summary>
    /// Reports the end of a detached background ToolScript segment to its owner Session, once,
    /// like a background exec completion. The run ID is the wait source.
    /// </summary>
    internal Task DeliverToolScriptRunEventAsync(
        SessionOwner owner,
        JsonObject outcome,
        string segment,
        IReadOnlyList<JsonObject>? deliveries = null,
        bool grant = false,
        string? purpose = null
    )
    {
        var runId = SessionWait.Text(outcome["runId"]) ?? "";
        return CommitBackgroundEventAsync(
            owner,
            runId,
            ToolScriptRunEvent(outcome, grant),
            "toolscript-run:" + runId + ":" + segment,
            // UI-only evidence of what the run delivered after it was handed off.
            deliveries is { Count: > 0 }
                ? new JsonArray(deliveries.Select(item => (JsonNode)item.DeepClone()).ToArray())
                : null,
            purpose
        );
    }

    private const int ToolScriptEventValueLimit = 1000;

    internal static string ToolScriptRunEvent(JsonObject outcome, bool grant = false)
    {
        static string Bounded(string text) =>
            text.Length <= ToolScriptEventValueLimit
                ? text
                : text[..ToolScriptEventValueLimit] + "… [truncated]";
        static string Line(string text) => Bounded(text).Replace("\r", "").Replace("\n", "\n  ");
        var status = SessionWait.Text(outcome["status"]) ?? "failed";
        var waiting = status == "waiting";
        var text = new System.Text.StringBuilder()
            .Append("<foxwarm-system kind=\"event\" type=\"")
            .Append(waiting ? "background-script-waiting" : "background-script-finished")
            .Append("\">\n")
            .Append("runId: ")
            .Append(SessionWait.Text(outcome["runId"]))
            .Append("\nstatus: ")
            .Append(status);
        if (waiting)
        {
            text.Append("\ncontinuationId: ").Append(SessionWait.Text(outcome["continuationId"]));
            if (SessionWait.Text(outcome["question"]) is { } question)
                text.Append("\nquestion: ").Append(Line(question));
            text.Append("\nResume it with continue_script using runId, continuationId and input.");
        }
        else
        {
            if (outcome.ContainsKey("result"))
                text.Append("\nresult: ")
                    .Append(
                        Line(
                            SessionWait.Text(outcome["result"])
                                ?? (
                                    outcome["result"] is { } value
                                        ? EcmaJson.Stringify(value)
                                        : "null"
                                )
                        )
                    );
            if (SessionWait.Text(outcome["error"]) is { } error)
                text.Append("\nerror: ").Append(Line(error));
            if (!grant)
                text.Append("\nget_toolscript_run returns the full output and result.");
        }
        return text.Append("\n</foxwarm-system>").ToString();
    }

    // Resolve the optional search key before authorizing the request. An absent implicit
    // alias uses the Session selection directly, with no request for a nonexistent key.
    internal string ToolScriptModelKey(SessionOwner owner, ToolScriptModelCall call)
    {
        var catalog = models.Capture();
        var model = call.Model is "" ? null : call.Model;
        if (model is null && call.WebSearch && catalog.Contains("web-search"))
            model = "web-search";
        if (model is not null && !catalog.Contains(model))
            throw new InvalidDataException("Unknown model: " + model);
        var selection = catalog.Select(owner.Entry.Snapshot());
        return catalog.Canonical(
            model
                ?? (
                    selection.RawModel is not null && catalog.Contains(selection.RawModel)
                        ? selection.RawModel
                        : catalog.DefaultKey
                )
        );
    }

    // A ToolScript model request is the operation model.request of the resolved model, assessed
    // as the invocation that runs the slice (its identity and raw arguments): version-1 rules
    // match that invocation, operation rules the operation. SliceAsk is set when every asking
    // rule is a version-1 rule, which an approval of the slice answers once per slice.
    internal sealed record ModelRequestCheck(
        AuthorizationAssessment Assessment,
        string Fingerprint,
        string SliceFingerprint,
        bool SliceAsk
    );

    internal async Task<ModelRequestCheck> AssessToolScriptModelAsync(
        SessionOwner owner,
        ResolvedTool slice,
        WorkspaceTools? files,
        string model,
        CancellationToken token
    )
    {
        var assessment = await AssessToolAsync(
            owner,
            slice,
            files,
            token,
            operations:
            [
                new AuthorizationOperation(
                    "model.request",
                    new JsonObject { ["model"] = model },
                    []
                )
                {
                    ModelAliases = models.Aliases(model),
                },
            ]
        );
        var asking = assessment.Asking.SelectMany(layer => layer.Decision.AskingRules).ToArray();
        // The slice's own approval binds the operations the dispatch gate derived for it (none
        // without operation rules, none for an inline script), so compare with the same.
        var sliceRequest = assessment.Request with { Operations = null };
        if (assessment.Layers.Any(layer => layer.Policy.HasOperationRules))
            sliceRequest = sliceRequest with
            {
                Operations = await AuthorizationOperationsAsync(owner, slice, sliceRequest, files),
            };
        return new(
            assessment,
            await ApprovalFingerprintAsync(owner, slice, assessment.Request),
            await ApprovalFingerprintAsync(owner, slice, sliceRequest),
            asking.Length > 0 && !asking.Any(OperationRules.IsOperationRule)
        );
    }

    private async Task RequireToolScriptModelCallerAsync(SessionOwner owner, CancellationToken token)
    {
        await WaitForIdentityMutationAsync(owner.Id, token);
        owner.Entry.RequireIdentityAuthority();
        if (!IsCurrentOwner(owner))
            throw new InvalidOperationException(
                "ToolScript model caller is no longer the current owner."
            );
    }

    private ModelRequestOwner ToolScriptModelRequests() =>
        new(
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
            traces: Traces
        );

    internal async Task<JsonObject> RequestToolScriptModelAsync(
        SessionOwner owner,
        ToolScriptModelCall call,
        string model,
        ToolScriptDataBudget budget,
        CancellationToken token
    )
    {
        await RequireToolScriptModelCallerAsync(owner, token);
        var catalog = models.Capture();
        if (!catalog.Contains(model))
            throw new InvalidDataException("Unknown model: " + model);
        var requests = ToolScriptModelRequests();
        var effort = call.WebSearch ? null : catalog.Select(owner.Entry.Snapshot()).RequestedEffort;
        var captured = requests.Capture(catalog, model, effort) with { RequireWebSearch = call.WebSearch };
        var cache = await owner.Entry.SaveLane.EnsurePromptCacheKeyAsync();
        var result = await requests.RequestAsync(
            new(
                owner.Id,
                captured,
                cache,
                owner.LogicalTurnId,
                RequestHistory.FromMutable([
                    new JsonObject
                    {
                        ["role"] = "user",
                        ["parts"] = new JsonArray(new JsonObject { ["text"] = call.Prompt }),
                    },
                ]),
                (_, _) => Task.FromResult(""),
                ModelRequestScope.LowLevel,
                "toolscript-one-shot"
            )
            {
                Definitions = _ => new JsonArray(),
            },
            new()
            {
                Warning = owner.Entry.RecordBestEffortFailure,
            },
            token
        );
        if (result.AssistantMessage is not null)
            budget.JsonValue(result.AssistantMessage);
        result.FinalizeHistory(null); // Detached result is not an accepted normal-history prefix.
        var message =
            result.AssistantMessage
            ?? new JsonObject { ["role"] = "model", ["parts"] = new JsonArray() };
        await Images.ExternalizeMessageAsync(message);
        return ProjectToolScriptModelMessage(message, budget);
    }

    // `request_model`: one low-level request with the script's system prompt, messages and
    // function declarations, outside the owner's history. The messages take the ordinary request
    // path (repair, visibility, reasoning kept only for a compatible model, image hydration) and
    // share the owner's prompt-cache key, so calls that extend one message prefix reuse the
    // provider cache. Nothing is executed: tool calls return to the script.
    internal async Task<JsonObject> RequestToolScriptConversationAsync(
        SessionOwner owner,
        ToolScriptConversation conversation,
        string model,
        ToolScriptDataBudget budget,
        CancellationToken token
    )
    {
        await RequireToolScriptModelCallerAsync(owner, token);
        var catalog = models.Capture();
        if (!catalog.Contains(model))
            throw new InvalidDataException("Unknown model: " + model);
        var route = catalog.Resolve(model);
        // An omitted effort is the model's configured default. A virtual route's targets each
        // apply their own default to an effort they don't offer, as for a Session.
        if (
            conversation.Effort is { } effort
            && !route.IsVirtual
            && !route.AllowedEfforts.Contains(effort)
        )
            throw new InvalidDataException(
                "Model "
                    + model
                    + " doesn't offer the effort "
                    + effort
                    + ". Its efforts are "
                    + string.Join(", ", route.AllowedEfforts)
                    + "."
            );
        var requests = ToolScriptModelRequests();
        var captured = requests.Capture(catalog, model, conversation.Effort);
        var cache = await owner.Entry.SaveLane.EnsurePromptCacheKeyAsync();
        var result = await requests.RequestAsync(
            new(
                owner.Id,
                captured,
                cache,
                owner.LogicalTurnId,
                RequestHistory.FromMutable(conversation.Messages),
                (_, _) => Task.FromResult(conversation.System),
                ModelRequestScope.LowLevel,
                ToolScriptRequestPurpose
            )
            {
                Definitions = _ => (JsonArray)conversation.Tools.DeepClone(),
            },
            new()
            {
                Warning = owner.Entry.RecordBestEffortFailure,
            },
            token
        );
        if (result.AssistantMessage is not null)
            budget.JsonValue(result.AssistantMessage);
        result.FinalizeHistory(null); // Detached result is not an accepted normal-history prefix.
        var message =
            result.AssistantMessage
            ?? new JsonObject { ["role"] = "model", ["parts"] = new JsonArray() };
        // An empty response has no assistant message; the settled attempt still names its model.
        if (
            SessionWait.Text((message["__meta"] as JsonObject)?["modelId"]) is null
            && result.ConcreteModelId is { } answered
        )
        {
            var meta = message["__meta"] as JsonObject ?? new JsonObject();
            meta["modelId"] = answered;
            if (meta.Parent is null)
                message["__meta"] = meta;
        }
        await Images.ExternalizeMessageAsync(message);
        return ProjectToolScriptConversationResult(message, result.Usage, budget);
    }

    // Journal and usage-ledger purpose of `request_model`.
    internal const string ToolScriptRequestPurpose = "toolscript-request";

    internal static JsonObject ProjectToolScriptConversationResult(
        JsonObject message,
        JsonObject? usage,
        ToolScriptDataBudget budget
    )
    {
        budget.JsonValue(message);
        var modelId = SessionWait.Text((message["__meta"] as JsonObject)?["modelId"]);
        // The canonical model message as a later request reads it: its parts with reasoning and
        // provider metadata, and of its metadata only the model that wrote it.
        var canonical = new JsonObject();
        foreach (var (key, value) in message)
            if (key != "__meta")
                canonical[key] = value?.DeepClone();
        canonical["role"] = "model";
        if (canonical["parts"] is not JsonArray)
            canonical["parts"] = new JsonArray();
        if (modelId is not null)
            canonical["__meta"] = new JsonObject { ["modelId"] = modelId };
        var text = new System.Text.StringBuilder();
        var calls = new JsonArray();
        foreach (var part in canonical["parts"]!.AsArray().OfType<JsonObject>())
        {
            if (part["functionCall"] is JsonObject call)
                calls.Add(
                    new JsonObject
                    {
                        ["id"] = call["id"]?.DeepClone(),
                        ["name"] = call["name"]?.DeepClone(),
                        ["args"] = call["args"]?.DeepClone() ?? new JsonObject(),
                    }
                );
            else if (
                part["thinking"] is null
                && part["functionResponse"] is null
                && SessionWait.Text(part["text"]) is string content
            )
                text.Append(content);
        }
        var reported = new JsonObject
        {
            ["inputTokens"] = usage?["inputTokens"]?.DeepClone(),
            ["cachedTokens"] = usage?["cachedTokens"]?.DeepClone(),
            ["outputTokens"] = usage?["outputTokens"]?.DeepClone(),
        };
        if (usage?["cost"] is { } cost)
            reported["cost"] = cost.DeepClone();
        var result = new JsonObject
        {
            ["text"] = text.ToString(),
            ["toolCalls"] = calls,
            ["message"] = canonical,
            ["usage"] = reported,
            ["model"] = modelId,
        };
        budget.JsonValue(result);
        return result;
    }

    internal static JsonObject ProjectToolScriptModelMessage(
        JsonObject message,
        ToolScriptDataBudget budget
    )
    {
        budget.JsonValue(message);
        var parts = new JsonArray();
        var sources = new JsonArray();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var text = new System.Text.StringBuilder();
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
        {
            if (
                part["thinking"] is not null
                || part["functionCall"] is not null
                || part["functionResponse"] is not null
            )
                continue;
            var projected = new JsonObject();
            if (SessionWait.Text(part["text"]) is string content)
            {
                projected["text"] = content;
                text.Append(content);
                HostedSearchSources.AddCitations(part, sources, seen);
            }
            if (Foxwarm.Images.ImageBlobStore.NormalizeToolReference(part) is JsonObject reference)
                projected["inlineDataRef"] = reference.DeepClone();
            if (projected.Count > 0)
                parts.Add(projected);
        }
        var result = new JsonObject { ["text"] = text.ToString(), ["parts"] = parts };
        if (sources.Count > 0)
            result["sources"] = sources;
        return result;
    }
}
