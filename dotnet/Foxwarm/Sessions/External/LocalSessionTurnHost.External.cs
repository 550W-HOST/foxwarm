using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

public sealed partial class LocalSessionTurnHost
{
    internal SessionToolExecutor RuntimeTools =>
        tools as SessionToolExecutor
        ?? throw new InvalidOperationException("Runtime requires the attributed Session executor.");

    // One MCP request is one supported tool exchange, not an invented model-wide batch.
    // This reuses the normal attribution, image, receipt and complete-row settlement owners.
    internal async Task<JsonObject> ExecuteRuntimeToolAsync(
        JsonObject call,
        CancellationToken token
    )
    {
        if ((call["args"] as JsonObject)?.ContainsKey("__cancelAllToolsThisTurn") == true)
            throw new InvalidDataException(
                "Response-wide batch controls are not supported by the "
                    + ExternalRuntimeState.DisplayName(entry.Snapshot().AuthorityEnvelope)
                    + " runtime."
            );
        var model = new JsonObject
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(new JsonObject { ["functionCall"] = call.DeepClone() }),
            ["__meta"] = new JsonObject
            {
                ["runtime"] = ExternalRuntimeState.Kind(entry.Snapshot().AuthorityEnvelope),
            },
        };
        var assistant = await AppendHistoryMessageStrictAsync(model).ConfigureAwait(false);
        RuntimeTools.BeginBatch(assistant[^1]);
        try
        {
            var parts = await ExecuteToolBatchAsync(ToolCallControls.Plan([call]), token)
                .ConfigureAwait(false);
            var parent = ParentSessionId();
            if (
                RuntimeTools
                    .ConsumeReceipts()
                    .Any(receipt =>
                        receipt.AttachedSessionId == entry.Snapshot().Id
                            && receipt.CompletedTaskId is not null
                        || parent is not null && receipt.SuccessfulSendTarget == parent
                    )
            )
                await entry.SaveLane.ResolveChildHandoffAsync().ConfigureAwait(false);
            var row = new JsonObject { ["role"] = "tool", ["parts"] = parts };
            var committed = await AppendHistoryMessageStrictAsync(row).ConfigureAwait(false);
            await RuntimeTools
                .CompleteBatchAsync(committed[^1], entry.WithState(state => state.Stopping))
                .ConfigureAwait(false);
            var projected = store is ISessionAuthority persistent
                ? await persistent
                    .Images.HydrateAsync(
                        [committed[^1]],
                        "anthropic",
                        token: CancellationToken.None
                    )
                    .ConfigureAwait(false)
                : [committed[^1]];
            return RuntimeMcpService.ToolResult(projected[0]);
        }
        finally
        {
            await RuntimeTools.EndBatchAsync().ConfigureAwait(false);
        }
    }

    // Input an external turn reads at its next Foxwarm tool call: what a busy native Session
    // reads at its next step and that wakes it, so `now` delivery of a kind the runner accepts.
    // No-wake, passive and held when-idle input stay queued for the next turn.
    internal static bool MidTurnInput(QueueItem item) =>
        SessionTurnRunner.Deliverable(item)
        && item.Delivery == QueueDelivery.Now
        && item.Trigger
        && !item.Withdrawn
        && item.Type
            is not (
                QueueItemType.Tools
                or QueueItemType.Retry
                or QueueItemType.Wait
                or QueueItemType.Managed
                or QueueItemType.Channel
            );

    // Commits the input queued while an external turn runs, right after the tool exchange whose
    // result carries it to the agent, and advances the input frontier of `checkpoint` over it in
    // the same save: from here the input counts as submitted, so it is never sent again, even
    // after a crash. Returns the committed rows, which carry the queued-input hint of a native
    // tool-continuation safe point. With `textBudget`, only the leading input whose text blocks
    // fit it is taken; the rest stays queued in order.
    internal async Task<IReadOnlyList<JsonObject>> AppendMidTurnInputAsync(
        JsonObject checkpoint,
        int? textBudget = null
    )
    {
        if (
            Closing
            || entry.WithState(state =>
                state.Meta.ContainsKey("runQueuedAfterStop")
                || MidTurnSelection(state, textBudget).Count == 0
            )
        )
            return [];
        var appended = await entry
            .SaveLane.CommitCanonicalAppendWithResultAsync(
                state =>
                {
                    var items = MidTurnSelection(state, textBudget);
                    // The rendered copies carry the mark; the originals leave the queue.
                    var messages = QueuedMessages(
                        state,
                        [.. items.Select(Marked)],
                        out var updateLastMessageTime
                    );
                    JsonObject? frontier = null;
                    if (messages.Count > 0)
                    {
                        frontier = (JsonObject)checkpoint.DeepClone();
                        frontier["submittedThroughSeq"] = state.NextMessageSeq + messages.Count - 1;
                    }
                    return PrepareCanonicalAppend(
                        state,
                        messages,
                        items,
                        updateLastMessageTime,
                        finalizing: false,
                        clock,
                        externalRuntime: frontier
                    );
                },
                notifyMessages: false
            )
            .ConfigureAwait(false);
        NoteInitiator(appended);
        entry.InvokeQueuedCommitted(entry.Snapshot(), appended);
        return appended;
    }

    private static List<QueueItem> MidTurnSelection(SessionState state, int? textBudget)
    {
        var items = new List<QueueItem>();
        if (state.Stopping)
            return items;
        var used = 0;
        foreach (var item in state.Queue.Where(MidTurnInput))
        {
            if (textBudget is int budget)
            {
                used += RuntimeMcpService.TextBytes(
                    RuntimeMcpService.InputContent(QueuedMessages(state, [Marked(item)], out _))
                );
                if (used > budget)
                    break;
            }
            items.Add(item);
        }
        return items;
    }

    private static QueueItem Marked(QueueItem item) => item with { QueuedInput = true };
}
