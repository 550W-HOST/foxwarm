using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

public sealed partial class SessionSaveLane
{
    internal async Task<(int Deleted, int Remaining)> DeleteMessagesAsync(int count)
    {
        (int Deleted, int Remaining) result = default;
        await EnqueueOperationAsync(async () =>
            {
                using var admission = entry.AdmitMutation();
                var before = entry.Snapshot();
                var prefix = AcpHistory.Read(before.AuthorityEnvelope);
                var requested = Math.Min(
                    Math.Abs((long)count),
                    prefix.Count + before.History.Count
                );
                var anchor = prefix.Count == 0 ? 0 : AcpHistory.Anchored(before.History);
                var near = count > 0 ? anchor : before.History.Count - anchor;
                var cold = (int)Math.Clamp(requested - near, 0, prefix.Count);
                if (cold > 0)
                    prefix.Delete(((ISessionAuthority)store).Archive, cold, newest: count < 0);
                var deleted = (int)requested - cold;
                result = (deleted + cold, before.History.Count - deleted + prefix.Count);
                if (count != 0)
                    await CommitDeletionAsync(
                        before,
                        prefix,
                        count > 0 ? index => index < deleted : index => index >= before.History.Count - deleted,
                        changed: result.Deleted > 0
                    ).ConfigureAwait(false);
            })
            .ConfigureAwait(false);
        return result;
    }

    /// <summary>
    /// Deletes the named messages and summaries. Refused as "changed" when the history is no longer
    /// the one they were chosen from, and as "partial" when they leave out part of a tool exchange.
    /// </summary>
    internal async Task<SelectedDeletion> DeleteSelectedAsync(
        IReadOnlySet<long> messages,
        IReadOnlySet<long> blocks,
        long historyVersion
    )
    {
        var result = new SelectedDeletion("changed");
        await EnqueueOperationAsync(async () =>
            {
                using var admission = entry.AdmitMutation();
                var before = entry.Snapshot();
                if (before.HistoryVersion != historyVersion)
                    return;
                var selected = new HashSet<int>();
                var found = 0;
                for (var index = 0; index < before.History.Count; index++)
                {
                    var row = before.History[index];
                    if (
                        HistoryMembership.BlockId(row) is long block
                            ? !blocks.Contains(block)
                            : row.Sequence is not long seq || !messages.Contains(seq)
                    )
                        continue;
                    selected.Add(index);
                    found++;
                }
                if (found < messages.Count + blocks.Count)
                    return;
                foreach (var (start, end) in CompactCandidateBuilder.Exchanges(before.History.Materialize()))
                {
                    var named = Enumerable.Range(start, end - start + 1).Count(selected.Contains);
                    if (named == 0 || named == end - start + 1)
                        continue;
                    result = new("partial");
                    return;
                }
                result = new(null, selected.Count, before.History.Count - selected.Count);
                await CommitDeletionAsync(
                    before,
                    AcpHistory.Read(before.AuthorityEnvelope),
                    selected.Contains,
                    changed: true
                ).ConfigureAwait(false);
            })
            .ConfigureAwait(false);
        return result;
    }

    // Runs inside the lane's operation. `prefix` is the ACP history after the deletion.
    private async Task CommitDeletionAsync(
        SessionSnapshot before,
        AcpHistory prefix,
        Func<int, bool> deletes,
        bool changed
    )
    {
        var archive = ((ISessionAuthority)store).Archive;
        var history = SessionHistory.FromMessages(before.History.Where((_, index) => !deletes(index)));
        // In an ACP window the marked rows also hold its place after the summaries, and nothing
        // compacts it here. They lose the mark when the Session returns to Foxwarm.
        if (prefix.Count == 0)
            history = new HistoryMembership(archive).ReleasePreserved(history);
        var envelope = (JsonObject)before.AuthorityEnvelope.DeepClone();
        prefix.Write(envelope);
        if (envelope["externalRuntime"] is JsonObject checkpoint
            && SessionWait.Number(checkpoint["lastUserSeq"]) > RuntimeTransfer.Frontier(checkpoint))
        {
            var pending = history.LastOrDefault(row => row.Role == "user" && row.IsModelVisible
                && row.Sequence > RuntimeTransfer.Frontier(checkpoint));
            if (pending is null)
                checkpoint.Remove("lastUserSeq");
            else
                checkpoint["lastUserSeq"] = pending.Sequence;
        }
        envelope.Remove("indexingState");
        if (SessionWait.Number(envelope["vectorIndexPosition"]) is double indexed)
            envelope["vectorIndexPosition"] =
                indexed - Enumerable.Range(0, before.History.Count).Count(index => index < indexed && deletes(index));
        var meta = (JsonObject)before.Meta.DeepClone();
        meta["messageCount"] = history.Count;
        var staged = before with
        {
            History = history,
            HistoryVersion = before.HistoryVersion + 1,
            AuthorityEnvelope = envelope,
            Meta = meta,
        };
        var gone = DeletedHistory.Read(envelope);
        gone.Add(archive, before, staged);
        gone.Write(envelope);
        staged = await PrepareGoalOnlyAsync(staged).ConfigureAwait(false);
        void Publish(SessionState state)
        {
            state.PublishCommittedHistoryRewrite(
                history,
                before.HistoryVersion,
                before.NextMessageSeq,
                before.NextMessageSeq
            );
            AcpHistory.Publish(envelope, state);
            if (envelope["externalRuntime"] is { } updatedCheckpoint)
                state.AuthorityEnvelope["externalRuntime"] = updatedCheckpoint.DeepClone();
            if (changed)
                state.ConversationVersion++;
            gone.Write(state.AuthorityEnvelope);
            state.AuthorityEnvelope.Remove("indexingState");
            if (envelope["vectorIndexPosition"] is { } position)
                state.AuthorityEnvelope["vectorIndexPosition"] = position.DeepClone();
        }
        try
        {
            await store.CommitAsync(staged, SaveKind.Strict).ConfigureAwait(false);
        }
        catch (AuthorityCommittedException)
        {
            entry.WithState(Publish);
            PublishGoalOnly(staged);
            entry.InvokeCommitted(entry.Snapshot());
            throw;
        }
        entry.WithState(Publish);
        PublishGoalOnly(staged);
        entry.InvokeCommitted(entry.Snapshot());
    }
}
