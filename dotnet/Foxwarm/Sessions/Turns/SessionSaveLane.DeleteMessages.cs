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
                var cold = (int)(
                    count > 0
                        ? Math.Min(requested, prefix.Count)
                        : Math.Max(0, requested - before.History.Count)
                );
                if (cold > 0)
                    prefix.Delete(((ISessionAuthority)store).Archive, cold, newest: count < 0);
                var deleted = (int)requested - cold;
                var history = SessionHistory.FromMessages(
                    count > 0
                        ? before.History.Skip(deleted)
                        : before.History.Take(before.History.Count - deleted)
                );
                result = (deleted + cold, history.Count + prefix.Count);
                if (count == 0)
                    return;
                var envelope = (JsonObject)before.AuthorityEnvelope.DeepClone();
                prefix.Write(envelope);
                if (deleted > 0 && envelope["acpBinding"] is JsonObject binding)
                {
                    // Archive leaves describe spans. A later compact may bridge a gap
                    // left by this deletion, even after the owner has restarted.
                    var removed = (binding["deletedSeqs"] ??= new JsonArray()).AsArray();
                    foreach (var row in count > 0 ? before.History.Take(deleted) : before.History.Skip(history.Count))
                        if (row.Sequence is long seq)
                            removed.Add(JsonValue.Create(seq));
                }
                envelope.Remove("indexingState");
                if (SessionWait.Number(envelope["vectorIndexPosition"]) is double position)
                    envelope["vectorIndexPosition"] =
                        count > 0
                            ? Math.Max(0, position - deleted)
                            : Math.Min(position, history.Count);
                var meta = (JsonObject)before.Meta.DeepClone();
                meta["messageCount"] = history.Count;
                var staged = before with
                {
                    History = history,
                    HistoryVersion = before.HistoryVersion + 1,
                    AuthorityEnvelope = envelope,
                    Meta = meta,
                };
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
                    if (result.Deleted > 0)
                        state.ConversationVersion++;
                    if (envelope["acpBinding"] is JsonObject updated)
                        state.AuthorityEnvelope["acpBinding"] = updated.DeepClone();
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
            })
            .ConfigureAwait(false);
        return result;
    }
}
