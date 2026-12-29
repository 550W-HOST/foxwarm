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
        CancellationToken token,
        bool textOnly = false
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
        RuntimeTools.Hosted.ResetFinishedToolCalls();
        var assistant = await AppendHistoryMessageStrictAsync(model).ConfigureAwait(false);
        RuntimeTools.BeginBatch(assistant[^1]);
        try
        {
            var parts = await ExecuteToolBatchAsync(ToolCallControls.Plan([call], ConfirmModelCalls), token)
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
            return RuntimeMcpService.ToolResult(projected[0], textOnly);
        }
        finally
        {
            await RuntimeTools.EndBatchAsync().ConfigureAwait(false);
        }
    }

    // Input an external turn reads at its next Foxwarm tool call: what a busy native Session
    // reads at its next step, including no-wake and passive input, of a kind the runner accepts.
    // Held when-idle input stays queued until the turn ends idle.
    internal static bool MidTurnInput(QueueItem item) =>
        SessionTurnRunner.Deliverable(item)
        && !item.Withdrawn
        && item.Type
            is not (
                QueueItemType.Tools
                or QueueItemType.Retry
                or QueueItemType.Wait
                or QueueItemType.Managed
                or QueueItemType.Channel
            );

    // One queued input a running external turn could read now, with the rows it would commit:
    // rendered as now, sequence numbers predicted from the current history.
    internal sealed record MidTurnCandidate(QueueItem Item, IReadOnlyList<JsonObject> Rows);

    // The input a running external turn would read at this tool boundary, in queue order. The
    // caller prepares each candidate as the agent would receive it and commits a leading prefix.
    internal IReadOnlyList<MidTurnCandidate> MidTurnCandidates()
    {
        if (Closing)
            return [];
        return entry.WithState(state =>
        {
            if (state.Stopping)
                return (IReadOnlyList<MidTurnCandidate>)[];
            var seq = state.NextMessageSeq;
            var candidates = new List<MidTurnCandidate>();
            foreach (var item in state.Queue.Where(MidTurnInput))
            {
                var rows = QueuedMessages(state, [Marked(item)], out _);
                foreach (var row in rows)
                {
                    var meta = row["__meta"] as JsonObject ?? new JsonObject();
                    row["__meta"] = meta;
                    meta["seq"] = seq++;
                    InputWrapperMetadata.StampSequence(row);
                }
                candidates.Add(new(item, rows));
            }
            return candidates;
        });
    }

    // Commits `selected`, the leading candidates the agent will receive with a tool result, right
    // after that tool exchange, and advances the input frontier of `checkpoint` over them in the
    // same save: from here the input counts as submitted, so it is never sent again, even after a
    // crash. A cancelled call, Stop, Run queued or shutdown at any point before the commit takes
    // nothing: the check is repeated inside the save lane and the token reaches the commit point.
    // Items that left the queue or were replaced end the prefix. Returns the committed rows, with
    // the queued-input hint of a native tool-continuation safe point, or none.
    internal async Task<IReadOnlyList<JsonObject>> AppendMidTurnInputAsync(
        JsonObject checkpoint,
        IReadOnlyList<QueueItem> selected,
        CancellationToken token
    )
    {
        if (selected.Count == 0)
            return [];
        IReadOnlyList<JsonObject> staged = [];
        IReadOnlyList<JsonObject> appended;
        try
        {
            appended = await entry
                .SaveLane.CommitCanonicalAppendWithResultAsync(
                    state =>
                    {
                        if (token.IsCancellationRequested || state.Stopping || Closing)
                            throw new OperationCanceledException(token);
                        var items = state
                            .Queue.Where(MidTurnInput)
                            .Zip(selected)
                            .TakeWhile(pair => ReferenceEquals(pair.First, pair.Second))
                            .Select(pair => pair.First)
                            .ToList();
                        // The rendered copies carry the mark; the originals leave the queue.
                        var messages = QueuedMessages(
                            state,
                            [.. items.Select(Marked)],
                            out var updateLastMessageTime
                        );
                        if (messages.Count == 0)
                            throw new OperationCanceledException(token);
                        var frontier = (JsonObject)checkpoint.DeepClone();
                        frontier["submittedThroughSeq"] = state.NextMessageSeq + messages.Count - 1;
                        var operation = PrepareCanonicalAppend(
                            state,
                            messages,
                            items,
                            updateLastMessageTime,
                            finalizing: false,
                            clock,
                            externalRuntime: frontier
                        );
                        staged = operation.AppendedMessages;
                        return operation;
                    },
                    notifyMessages: false,
                    cancellationToken: token
                )
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            return [];
        }
        catch (AuthorityCommittedException)
        {
            // Committed and published, though its projection failed: the queue changed.
            entry.InvokeQueuedCommitted(
                entry.Snapshot(),
                [.. staged.Select(row => (JsonObject)row.DeepClone())]
            );
            throw;
        }
        NoteInitiator(appended);
        entry.InvokeQueuedCommitted(entry.Snapshot(), appended);
        return appended;
    }

    private static QueueItem Marked(QueueItem item) => item with { QueuedInput = true };
}
