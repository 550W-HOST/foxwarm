using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal static class MessageEffort
{
    internal const string Option = "perMessageEffort";

    internal static bool Supports(string type) =>
        type is "anthropic" or "openai" or "openai-responses" or "openai-ws";

    internal static bool Configured(ConcreteHostModel leaf) =>
        Supports(leaf.ProviderType)
        && leaf.Configuration[Option] is JsonValue flag
        && flag.TryGetValue<bool>(out var enabled)
        && enabled;

    /// <summary>Whether normal requests of this leaf record effort changes as history rows.</summary>
    internal static bool Records(ConcreteHostModel leaf) =>
        Configured(leaf)
        && (
            leaf.ProviderType != "anthropic"
            || !AnthropicMessageEffort.FixedThinking(
                leaf.Configuration["extraFields"] as JsonObject
            )
        );

    /// <summary>Whether this request replays recorded changes instead of a moving top level.</summary>
    internal static bool Applies(ResponsesClientOptions options) =>
        options.PerMessageEffort
        && options.ConcreteModelId is not null
        && EffortChangeRecord.Recordable(options.Effort);

    /// <summary>
    /// Whether the adapter replays recorded changes in place. Anthropic thinking modes that fix
    /// the effort and Responses requests whose <c>extraFields</c> replace <c>input</c> keep the
    /// moving top level instead.
    /// </summary>
    internal static bool Replays(ResponsesClientOptions options, bool anthropic) =>
        Applies(options)
        && (
            anthropic
                ? !AnthropicMessageEffort.FixedThinking(options.ExtraFields)
                : options.ExtraFields?.ContainsKey("input") != true
        );

    /// <summary>
    /// The effort in force for the response to this request, persisted once as the response's
    /// <c>__meta.effort</c>. On a replaying request it is the leaf's last change in the history
    /// sent, otherwise the top-level effort. Null when the request carries no effort or `none`.
    /// </summary>
    internal static string? Response(
        ResponsesClientOptions options,
        IReadOnlyList<JsonObject> history,
        bool anthropic
    )
    {
        if (!EffortChangeRecord.Recordable(options.Effort))
            return null;
        if (!Replays(options, anthropic))
            return options.Effort;
        for (var index = history.Count - 1; index >= 0; index--)
            if (
                EffortChangeRecord.Read(history[index]) is { } change
                && change.ModelId == options.ConcreteModelId
            )
                return change.Effort;
        return TopLevel(options, history);
    }

    /// <summary>
    /// The row to append before a normal request whose adopted effort differs from the effort
    /// in force for that model. The effort in force is the model's latest recorded change in
    /// active history, otherwise the previous adopted request of the same model. An unknown
    /// baseline (first request, fork, compaction without records after a model switch) records
    /// nothing, so the request keeps today's top-level effort.
    /// </summary>
    internal static EffortChangeRecord? Change(
        IReadOnlyList<HistoryMessage> history,
        EffectiveRequestSelection selection,
        EffectiveRequestSelection? previous
    )
    {
        var inForce =
            InForce(history, selection.ModelId)
            ?? (previous?.ModelId == selection.ModelId ? previous.Effort : null);
        return
            inForce is null
            || inForce == selection.Effort
            || !EffortChangeRecord.Recordable(inForce)
            || !EffortChangeRecord.Recordable(selection.Effort)
            ? null
            : new EffortChangeRecord(selection.ModelId, inForce, selection.Effort);
    }

    internal static string? InForce(IReadOnlyList<HistoryMessage> history, string modelId)
    {
        for (var index = history.Count - 1; index >= 0; index--)
            if (EffortChangeRecord.Read(history[index]) is { } change && change.ModelId == modelId)
                return change.Effort;
        return null;
    }

    internal static string? BaseEffort(IEnumerable<EffortChangeRecord?> records, string modelId) =>
        records.FirstOrDefault(change => change?.ModelId == modelId)?.PreviousEffort;

    // The request owner supplies the full active history's base even to a planner that sends
    // only its older prefix. Direct adapter callers supply their complete history here.
    internal static string? TopLevel(
        ResponsesClientOptions options,
        IEnumerable<JsonObject> history
    ) =>
        options.HistoryBaseEffort
        ?? BaseEffort(history.Select(EffortChangeRecord.Read), options.ConcreteModelId)
        ?? options.Effort;
}
