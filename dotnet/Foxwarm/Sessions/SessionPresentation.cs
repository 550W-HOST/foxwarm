using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

internal static class SessionPresentation
{
    internal static JsonObject Build(
        SessionMetadata meta,
        HostModels catalog,
        Func<string, SessionMetadata?>? resolveAncestry,
        bool toolActive = false,
        bool compacting = false
    )
    {
        var model =
            ExternalRuntimeState.IsExternalKind(meta.Runtime) || catalog.All.Count == 0
                ? null
                : catalog.Resolve(meta.Model);
        var allowed = model?.AllowedEfforts ?? HostModels.Efforts;
        var defaultEffort = model is null ? "high" : model.DefaultEffort;
        var effort = model is null ? defaultEffort : catalog.EffectiveEffort(model, meta.Effort);
        var runtime = SessionRuntimeState.Build(meta, toolActive, compacting);
        var result = new JsonObject
        {
            ["id"] = meta.Id,
            ["agent"] = meta.Agent,
            ["parentSessionId"] = meta.ParentSessionId,
            ["displayName"] = meta.DisplayName,
            ["busy"] = meta.Busy,
            ["busyStartedAt"] = meta.BusyStartedAt,
            ["queueLength"] = meta.QueueLength,
            ["messageCount"] = meta.MessageCount,
            ["sequenceMessageCount"] = Math.Max(0, meta.NextMessageSeq - 1),
            ["latestMessageSeq"] = Math.Max(0, meta.NextMessageSeq - 1),
            ["historyVersion"] = meta.HistoryVersion,
            ["lastMessageTime"] = meta.LastMessageTime,
            ["archived"] = meta.Archived,
            ["pinned"] = meta.Pinned,
            ["runtimeState"] = runtime,
            // Stored lookup aliases are reported under their canonical keys.
            ["model"] = catalog.Canonical(meta.Model),
            ["modelKey"] =
                meta.Model is not null && catalog.Contains(meta.Model)
                    ? catalog.Canonical(meta.Model)
                    : catalog.DefaultKey,
            ["defaultModelKey"] = catalog.DefaultKey,
            ["compactPrewarm"] = meta.CompactPrewarm,
            ["effort"] = meta.Effort,
            ["effectiveEffort"] = effort,
            ["effortAllowed"] = new JsonArray(
                allowed.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray()
            ),
            ["effortDefault"] = defaultEffort,
            ["tokenUsage"] = new JsonObject
            {
                ["cachedTokens"] = meta.CachedTokens,
                ["inputTokens"] = meta.InputTokens,
                ["outputTokens"] = meta.OutputTokens,
            },
        };
        if (meta.Cost is double cost)
            result["tokenUsage"]!["cost"] = cost;
        // Requests on the current model replace private text before sending.
        if (model is not null && TextRedactionView.Candidates(catalog, meta.Model).Count > 0)
            result["textRedaction"] = true;
        if (meta.Questions is { } questions)
            result["questions"] = questions.DeepClone();
        if (meta.Brief is { } brief)
            result["brief"] = brief.DeepClone();
        if (meta.LastReplyExcerpt is { Length: > 0 } lastReplyExcerpt)
            result["lastReplyExcerpt"] = lastReplyExcerpt;
        if (meta.LastResultAt is { } lastResultAt)
            result[SessionTurnResult.Field] = lastResultAt;
        var policyModel = ExternalRuntimeState.IsExternalKind(meta.Runtime)
            ? null
            : catalog.Canonical(meta.Model);
        var settings = new JsonObject
        {
            ["model"] = policyModel,
            ["effort"] = meta.Effort,
            ["childModelDefault"] = catalog.Canonical(meta.ChildModel),
            ["childEffortDefault"] = meta.ChildEffort,
            ["compactThresholdTokens"] = meta.CompactThreshold,
        };
        foreach (var (key, value) in SessionModelSettings.Presentation(settings, catalog, meta.Id))
            result[key] = value?.DeepClone();
        var hops = new List<SessionMetadata> { meta };
        var seen = new HashSet<string>(StringComparer.Ordinal) { meta.Id };
        var parentId = meta.ParentSessionId;
        while (
            parentId is not null
            && seen.Add(parentId)
            && resolveAncestry?.Invoke(parentId) is SessionMetadata parent
        )
        {
            hops.Add(parent);
            parentId = parent.ParentSessionId;
        }
        var childModels = hops.Select(hop => catalog.Canonical(hop.ChildModel)).ToArray();
        var effectiveRaw = childModels[0] ?? policyModel;
        var supplier = childModels[0] is null && catalog.DefaultChildModel is not null ? -1 : 0;
        if (supplier == 0 && effectiveRaw is not null)
            for (var index = 0; index < hops.Count; index++)
                if (childModels[index] == effectiveRaw)
                    supplier = index;
        result["childPolicyChain"] = new JsonArray(
            hops.Select(
                    (hop, index) =>
                        (JsonNode?)
                            new JsonObject
                            {
                                ["level"] = index == 0 ? "session" : "inherited",
                                ["sessionId"] = hop.Id,
                                ["modelKey"] = ExternalRuntimeState.IsExternalKind(hop.Runtime)
                                    ? null
                                    : catalog.Canonical(hop.Model),
                                ["effort"] = hop.Effort,
                                ["childModelDefault"] = childModels[index],
                                ["childEffortDefault"] = hop.ChildEffort,
                                ["source"] =
                                    childModels[index] is null ? (catalog.DefaultChildModel is null ? "follow-parent" : "global")
                                    : index + 1 < hops.Count
                                    && childModels[index + 1] == childModels[index]
                                        ? "inherited"
                                    : "explicit",
                                ["supplies"] = index == supplier,
                            }
                )
                .ToArray()
        );
        ApplyExternalRuntime(result, meta.Runtime, meta.ExternalRuntime);
        return result;
    }

    internal static void ApplyExternalRuntime(
        JsonObject result,
        string runtime,
        JsonObject? checkpoint
    )
    {
        result["runtime"] = runtime;
        if (!ExternalRuntimeState.IsExternalKind(runtime))
            return;
        var model = SessionWait.Text(checkpoint?["model"]);
        result["model"] = model;
        result["modelKey"] = model;
        result["defaultModelKey"] = null;
        var runtimeName = SessionWait.Text(checkpoint?["runtimeName"]);
        result["modelSource"] = runtime;
        result["modelLabel"] =
            model
            ?? "Managed by " + ExternalRuntimeState.SelectionDisplayName(runtimeName ?? runtime);
        if (runtimeName is not null)
            result["runtimeName"] = runtimeName;
        result["effort"] = null;
        result["effortDefault"] = null;
        result["effectiveEffort"] = null;
        // The context window, when the agent reports one.
        result["contextLimit"] = SessionWait.Number(checkpoint?["lastResult"]?["contextSize"])
            is { } size
            ? size
            : null;
        result["effortAllowed"] = new JsonArray();
        var external = new JsonObject();
        foreach (var key in ExternalRuntimeState.PresentedKeys.Append("canContinue"))
            SessionCatalog.Copy(checkpoint, external, key);
        result["externalRuntime"] = external;
    }
}
