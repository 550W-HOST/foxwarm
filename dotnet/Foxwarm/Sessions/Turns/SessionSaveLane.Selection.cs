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
                        var notice = selection.Notice(previous, failover, state.MasterNode, state.Clock.Zone);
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
    /// Adopts the placement (Node and cwd, "" for the Node's default) of an external runtime run
    /// at its input boundary, the counterpart of <see cref="AdoptEffectiveSelectionAsync"/>: a
    /// change since the previous run appends one notice row, which the run then submits with its
    /// input. The first run sets the baseline; changes made by the Session's own tool calls move
    /// it silently (<see cref="FollowOwnPlacement"/>).
    /// </summary>
    internal async Task<bool> AdoptRuntimePlacementAsync(string node, string cwd)
    {
        if (
            entry.WithState(state =>
                SessionWait.Text(state.Meta["lastRuntimeNode"]) == node
                && SessionWait.Text(state.Meta["lastRuntimeCwd"]) == cwd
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
                        var previousNode = SessionWait.Text(state.Meta["lastRuntimeNode"]);
                        var previousCwd = SessionWait.Text(state.Meta["lastRuntimeCwd"]);
                        var notice = EffectiveRequestSelection.PlacementNotice(
                            previousNode, node, previousCwd, cwd, state.Clock.Zone
                        );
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
                        void Adopt(JsonObject target)
                        {
                            target["lastRuntimeNode"] = node;
                            target["lastRuntimeCwd"] = cwd;
                            // Only fields announced in shared history advance the native baseline.
                            if (notice is not null && target["lastEffectiveRequest"] is JsonObject native)
                            {
                                if (previousNode is not null && previousNode != node)
                                    native["nodeId"] = node;
                                if (previousCwd is not null && previousCwd != cwd)
                                    native["cwd"] = cwd;
                            }
                        }
                        Adopt(meta);
                        var publish = operation.Publish;
                        rows = operation.AppendedMessages;
                        return operation with
                        {
                            StagedSnapshot = operation.StagedSnapshot with { Meta = meta },
                            Publish = live =>
                            {
                                publish(live);
                                Adopt(live.Meta);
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
    /// Moves existing adoption baselines to the placement in <paramref name="envelope"/>, for a
    /// change the Session's own tool call made in a turn: the model reads it in that tool's
    /// result, so only a later change made elsewhere needs a notice. A cwd-only change moves only
    /// the cwd baseline, so an outside Node change still pending is announced; a Node selection
    /// moves both, since it also sets the cwd. A missing baseline stays missing.
    /// </summary>
    internal static void FollowOwnPlacement(JsonObject meta, JsonObject envelope, bool node)
    {
        var current = SessionManager.ResolveExecutionNode(envelope);
        var cwd = SessionWait.Text(envelope["cwd"]) ?? "";
        if (meta["lastEffectiveRequest"] is JsonObject selection)
        {
            if (node)
                selection["nodeId"] = current;
            selection["cwd"] = cwd;
        }
        if (meta["lastRuntimeNode"] is not null)
        {
            if (node)
                meta["lastRuntimeNode"] = current;
            meta["lastRuntimeCwd"] = cwd;
        }
    }
}
