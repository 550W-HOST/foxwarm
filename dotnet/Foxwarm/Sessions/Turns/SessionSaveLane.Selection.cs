using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

public sealed partial class SessionSaveLane
{
    /// <summary>
    /// Adopts the attempt's effective selection. With <paramref name="messageEffort"/>, an
    /// effort that differs from the one in force is also recorded once, at this position.
    /// </summary>
    internal async Task<bool> AdoptEffectiveSelectionAsync(
        EffectiveRequestSelection selection,
        bool failover,
        bool messageEffort = false
    )
    {
        if (
            entry.WithState(state =>
                EffectiveRequestSelection.Read(state.Meta["lastEffectiveRequest"]) == selection
                && (
                    !messageEffort
                    || MessageEffort.InForce(state.History, selection.ModelId) is not { } inForce
                    || inForce == selection.Effort
                )
            )
        )
            return false;
        var appended = false;
        IReadOnlyList<JsonObject> rows = [];
        try
        {
            await CommitCanonicalAppendWithResultAsync(
                    state =>
                    {
                        var previous = EffectiveRequestSelection.Read(
                            state.Meta["lastEffectiveRequest"]
                        );
                        var notice = selection.Notice(previous, failover);
                        var change = messageEffort
                            ? MessageEffort.Change(state.History, selection, previous)
                            : null;
                        JsonObject[] additions =
                        [
                            .. notice is null ? [] : new[] { notice },
                            .. change is null ? [] : new[] { change.ToRow() },
                        ];
                        appended = additions.Length > 0;
                        var operation = LocalSessionTurnHost.PrepareCanonicalAppend(
                            state,
                            additions,
                            [],
                            false,
                            false,
                            () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                        );
                        var meta = (JsonObject)operation.StagedSnapshot.Meta.DeepClone();
                        meta["lastEffectiveRequest"] = selection.ToJson();
                        var publish = operation.Publish;
                        rows = operation.AppendedMessages;
                        return operation with
                        {
                            StagedSnapshot = operation.StagedSnapshot with { Meta = meta },
                            Publish = live =>
                            {
                                publish(live);
                                live.Meta["lastEffectiveRequest"] = selection.ToJson();
                            },
                        };
                    },
                    notifyMessages: false
                )
                .ConfigureAwait(false);
        }
        catch (AuthorityCommittedException)
        {
            entry.InvokeHistoryAppended(rows);
            entry.InvokeCommitted(entry.Snapshot());
            throw;
        }
        entry.InvokeHistoryAppended(rows);
        entry.InvokeCommitted(entry.Snapshot());
        return appended;
    }

    /// <summary>
    /// Adopts the Node of an external runtime run at its input boundary, the counterpart of
    /// <see cref="AdoptEffectiveSelectionAsync"/>: a change since the previous run appends one
    /// notice row, which the run then submits with its input. The first run sets the baseline.
    /// Without <paramref name="announce"/> only the baseline moves: the agent already knows the
    /// Node, because its own tool call selected it.
    /// </summary>
    internal async Task<bool> AdoptRuntimeNodeAsync(string node, bool announce = true)
    {
        if (entry.WithState(state => SessionWait.Text(state.Meta["lastRuntimeNode"]) == node))
            return false;
        var appended = false;
        IReadOnlyList<JsonObject> rows = [];
        try
        {
            await CommitCanonicalAppendWithResultAsync(
                    state =>
                    {
                        var notice = announce
                            ? EffectiveRequestSelection.NodeNotice(
                                SessionWait.Text(state.Meta["lastRuntimeNode"]),
                                node
                            )
                            : null;
                        appended = notice is not null;
                        var operation = LocalSessionTurnHost.PrepareCanonicalAppend(
                            state,
                            notice is null ? [] : [notice],
                            [],
                            false,
                            false,
                            () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                        );
                        var meta = (JsonObject)operation.StagedSnapshot.Meta.DeepClone();
                        meta["lastRuntimeNode"] = node;
                        var publish = operation.Publish;
                        rows = operation.AppendedMessages;
                        return operation with
                        {
                            StagedSnapshot = operation.StagedSnapshot with { Meta = meta },
                            Publish = live =>
                            {
                                publish(live);
                                live.Meta["lastRuntimeNode"] = node;
                            },
                        };
                    },
                    notifyMessages: false
                )
                .ConfigureAwait(false);
        }
        catch (AuthorityCommittedException)
        {
            entry.InvokeHistoryAppended(rows);
            entry.InvokeCommitted(entry.Snapshot());
            throw;
        }
        entry.InvokeHistoryAppended(rows);
        entry.InvokeCommitted(entry.Snapshot());
        return appended;
    }
}
