using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

public sealed partial class SessionSaveLane
{
    internal const string PendingTools = "pendingThreadTools";

    // A dispatched batch owns no history positions until it settles. There is at most one
    // such batch per thread. The short start and settlement writes use the same ordered lane
    // as ordinary appends; no part of tool execution runs on that lane.
    internal Task BeginThreadToolsAsync(string thread, JsonObject assistant, JsonObject? usage) =>
        CommitCanonicalAppendCoreAsync(state =>
        {
            var staged = LocalSessionTurnHost.PrepareCanonicalAppend(
                state, [], [], false, false, Now, usage
            );
            var pending = Pending(staged);
            if (pending.ContainsKey(thread))
                throw new InvalidOperationException("The previous tool batch has not settled.");
            pending[thread] = state.RedactForHistory(assistant, "history").DeepClone();
            return PublishPending(staged, pending);
        });

    internal Task<IReadOnlyList<JsonObject>> FinishThreadToolsAsync(
        string thread,
        JsonObject results,
        Func<long> clock
    ) => CommitCanonicalAppendWithResultAsync(state =>
    {
        var assistant = state.AuthorityEnvelope[PendingTools]?[thread] as JsonObject
            ?? throw new InvalidOperationException("The tool batch is no longer pending.");
        var staged = LocalSessionTurnHost.PrepareCanonicalAppend(
            state, [assistant, results], [], false, false, clock
        );
        var pending = Pending(staged);
        pending.Remove(thread);
        return PublishPending(staged, pending);
    });

    // Run only on admission of a cold owner or at a new processor claim, before any dispatch.
    // An interrupted side effect may already have happened. Close the calls, never rerun them.
    internal Task RecoverThreadToolsAsync()
    {
        if (!entry.WithState(state => state.AuthorityEnvelope.ContainsKey(PendingTools)))
            return Task.CompletedTask;
        return CommitCanonicalAppendAsync(state =>
        {
            var rows = new List<JsonObject>();
            foreach (var (thread, row) in state.AuthorityEnvelope[PendingTools]!.AsObject())
            {
                var assistant = row!.AsObject();
                var parts = new JsonArray();
                foreach (var part in assistant["parts"]!.AsArray())
                    if (part?["functionCall"] is JsonObject call)
                        parts.Add(new JsonObject
                        {
                            ["functionResponse"] = new JsonObject
                            {
                                ["tool_use_id"] = call["id"]?.DeepClone(),
                                ["name"] = call["name"]?.DeepClone(),
                                ["thread"] = thread,
                                ["automaticObservation"] = assistant["__meta"]?["automaticObservation"]?.DeepClone(),
                                ["response"] = ToolFailure.Result(
                                    "Tool execution was interrupted. Its effects are unknown; check before repeating it.",
                                    "tool_execution_interrupted"
                                ),
                            },
                        });
                rows.Add(assistant);
                rows.Add(new JsonObject
                {
                    ["role"] = "tool",
                    ["parts"] = parts,
                    ["__meta"] = new JsonObject { ["thread"] = thread },
                });
            }
            return PublishPending(
                LocalSessionTurnHost.PrepareCanonicalAppend(state, rows, [], false, false, Now),
                new JsonObject()
            );
        });
    }

    private static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static JsonObject Pending(CanonicalAppendPreparation staged) =>
        staged.StagedSnapshot.AuthorityEnvelope[PendingTools] as JsonObject ?? new JsonObject();

    private static CanonicalAppendPreparation PublishPending(
        CanonicalAppendPreparation operation,
        JsonObject pending
    )
    {
        var envelope = operation.StagedSnapshot.AuthorityEnvelope;
        if (pending.Count == 0)
            envelope.Remove(PendingTools);
        else if (pending.Parent is null)
            envelope[PendingTools] = pending;
        return operation with
        {
            Publish = live =>
            {
                operation.Publish(live);
                if (pending.Count == 0)
                    live.AuthorityEnvelope.Remove(PendingTools);
                else
                    live.AuthorityEnvelope[PendingTools] = pending.DeepClone();
            },
        };
    }
}
