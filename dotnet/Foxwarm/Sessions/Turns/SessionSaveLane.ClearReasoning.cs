using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

public sealed partial class SessionSaveLane
{
    internal async Task<(
        int Messages,
        int Items,
        int Dropped,
        int Remaining
    )> ClearReasoningAsync()
    {
        (int Messages, int Items, int Dropped, int Remaining) result = default;
        await EnqueueOperationAsync(async () =>
            {
                using var admission = entry.AdmitMutation();
                var before = entry.Snapshot();
                var messages = 0;
                var items = 0;
                var dropped = 0;
                var prefix = AcpHistory.Read(before.AuthorityEnvelope);
                if (prefix.Count > 0)
                    prefix.ClearReasoning(
                        ((ISessionAuthority)store).Archive,
                        ref messages,
                        ref items,
                        ref dropped
                    );
                var history = new List<HistoryMessage>(before.History.Count);
                foreach (var row in before.History)
                {
                    var json = row.ToJson();
                    if (!SessionReasoningCleaner.Clear(json, out var removed))
                    {
                        history.Add(row);
                        continue;
                    }
                    messages++;
                    items += removed;
                    if (SessionReasoningCleaner.IsEmptyAfterClear(json))
                    {
                        dropped++;
                        continue;
                    }
                    history.Add(HistoryMessage.FromJson(json));
                }
                var next = SessionHistory.FromMessages(history);
                result = (messages, items, dropped, next.Count + prefix.Count);
                if (messages == 0)
                    return;
                var envelope = (JsonObject)before.AuthorityEnvelope.DeepClone();
                prefix.Write(envelope);
                envelope.Remove("indexingState");
                if (SessionWait.Number(envelope["vectorIndexPosition"]) is double position)
                    envelope["vectorIndexPosition"] = Math.Min(position, next.Count);
                var meta = (JsonObject)before.Meta.DeepClone();
                meta["messageCount"] = next.Count;
                var staged = before with
                {
                    History = next,
                    HistoryVersion = before.HistoryVersion + 1,
                    AuthorityEnvelope = envelope,
                    Meta = meta,
                };
                staged = await PrepareGoalOnlyAsync(staged).ConfigureAwait(false);
                void Publish(SessionState state)
                {
                    state.PublishCommittedHistoryRewrite(
                        next,
                        before.HistoryVersion,
                        before.NextMessageSeq,
                        before.NextMessageSeq
                    );
                    AcpHistory.Publish(envelope, state);
                    state.AuthorityEnvelope.Remove("indexingState");
                    if (envelope["vectorIndexPosition"] is { } value)
                        state.AuthorityEnvelope["vectorIndexPosition"] = value.DeepClone();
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
