using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

public sealed partial class SessionSaveLane
{
    private static readonly ReceiptSlot NotifyReceipts = new("acceptedNotifyIds", 256);

    /// <summary>Admits a copy once: a delivery repeated after a restart returns false.</summary>
    internal Task<bool> AdmitNotifiedAsync(QueueItem item, string receipt, Action beforeAdmission) =>
        AdmitWithReceiptAsync(item, receipt, SaveKind.Strict, beforeAdmission, NotifyReceipts);

    /// <summary>Whether this Session already holds the copy, among its latest receipts.</summary>
    internal bool HasNotified(string receipt) =>
        entry.WithState(state => SessionWait.Strings(state.Meta[NotifyReceipts.Key]).Contains(receipt, StringComparer.Ordinal));

    /// <summary>
    /// Ends one delivery of <see cref="NotifiedSessions"/>. A failure's notice joins the history in
    /// the same save.
    /// </summary>
    internal async Task<IReadOnlyList<JsonObject>> SettleNotifyAsync(string id, string session, JsonObject? notice)
    {
        if (notice is not null)
            return await CommitCanonicalAppendWithResultAsync(state =>
            {
                var operation = LocalSessionTurnHost.PrepareCanonicalAppend(state, [notice], [], false, false, Now);
                NotifiedSessions.Settle(operation.StagedSnapshot.Meta, id, session);
                return operation with
                {
                    Publish = live =>
                    {
                        operation.Publish(live);
                        NotifiedSessions.Settle(live.Meta, id, session);
                    },
                };
            });
        await EnqueueOperationAsync(async () =>
        {
            var staged = entry.SnapshotForPersistence();
            var meta = (JsonObject)staged.Meta.DeepClone();
            NotifiedSessions.Settle(meta, id, session);
            try
            {
                await CommitWaitSnapshotAsync(staged with { Meta = meta });
            }
            catch (AuthorityCommittedException error)
            {
                entry.RecordBestEffortFailure(error);
            }
            entry.WithState(state => NotifiedSessions.Settle(state.Meta, id, session));
        });
        return [];
    }
}
