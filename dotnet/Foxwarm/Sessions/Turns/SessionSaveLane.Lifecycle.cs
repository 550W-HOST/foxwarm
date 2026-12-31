using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

public sealed partial class SessionSaveLane
{
    internal async Task<SessionSnapshot> CaptureForkAsync(Func<long> effectiveBlockHighWater)
    {
        SessionSnapshot? result = null;
        await EnqueueOperationAsync(async () =>
        {
            var maximum = effectiveBlockHighWater();
            var snapshot = entry.Snapshot();
            var next = SessionBlockCounter.Resolve(snapshot, maximum);
            var cache = SessionWait.Text(snapshot.AuthorityEnvelope["promptCacheKey"]);
            var newCache = string.IsNullOrWhiteSpace(cache) ? Guid.NewGuid().ToString() : cache;
            if (cache != newCache)
            {
                var envelope = (JsonObject)snapshot.AuthorityEnvelope.DeepClone();
                envelope["promptCacheKey"] = newCache;
                var staged = await PrepareGoalOnlyAsync(
                        snapshot with
                        {
                            AuthorityEnvelope = envelope,
                        }
                    )
                    .ConfigureAwait(false);
                void Publish(SessionState state)
                {
                    state.AuthorityEnvelope["promptCacheKey"] = newCache;
                }
                try
                {
                    await store.CommitAsync(staged, SaveKind.Strict);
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
            var captured = entry.Snapshot();
            var targetEnvelope = (JsonObject)captured.AuthorityEnvelope.DeepClone();
            targetEnvelope["nextBlockId"] = next;
            targetEnvelope.Remove("childHandoffState");
            result = captured with { AuthorityEnvelope = targetEnvelope };
        });
        return result!;
    }

    internal Task DropCapturedQueueAsync(IReadOnlyList<QueueItem> captured) =>
        EnqueueOperationAsync(async () =>
        {
            var staged = entry.WithState(state =>
                state.Snapshot() with
                {
                    Queue = state
                        .Queue.Where(item => !captured.Any(prior => ReferenceEquals(item, prior)))
                        .Select(item => item.CloneItem())
                        .ToArray(),
                }
            );
            staged = await PrepareGoalOnlyAsync(staged).ConfigureAwait(false);
            void Publish(SessionState state) =>
                state.Queue.RemoveAll(item => captured.Any(prior => ReferenceEquals(item, prior)));
            try
            {
                await store.CommitAsync(staged, SaveKind.Strict);
            }
            catch (AuthorityCommittedException)
            {
                entry.WithState(Publish);
                PublishGoalOnly(staged);
                entry.InvokeQueuedCommitted(entry.Snapshot());
                throw;
            }
            entry.WithState(Publish);
            PublishGoalOnly(staged);
            entry.InvokeQueuedCommitted(entry.Snapshot());
        });

    internal Task ClearHistoryAsync(
        IReadOnlyList<QueueItem> captured,
        Func<long> effectiveBlockHighWater
    ) =>
        EnqueueOperationAsync(async () =>
        {
            var maximum = effectiveBlockHighWater();
            var snapshot = entry.WithState(state =>
                state.Snapshot() with
                {
                    Queue = state
                        .Queue.Where(item => !captured.Any(prior => ReferenceEquals(item, prior)))
                        .Select(item => item.CloneItem())
                        .ToArray(),
                }
            );
            var envelope = (JsonObject)snapshot.AuthorityEnvelope.DeepClone();
            var nextBlock = SessionBlockCounter.Resolve(snapshot, maximum);
            var cache = Guid.NewGuid().ToString();
            envelope["nextBlockId"] = nextBlock;
            envelope["promptCacheKey"] = cache;
            envelope.Remove(AcpHistory.Key);
            (envelope["acpBinding"] as JsonObject)?.Remove("deletedSeqs");
            envelope.Remove("acpControls");
            if (ExternalRuntimeState.IsExternal(envelope))
                envelope["externalRuntime"] = ExternalRuntimeState.NewCheckpoint(
                    ExternalRuntimeState.RuntimeName(envelope)!
                );
            var meta = (JsonObject)snapshot.Meta.DeepClone();
            meta["messageCount"] = 0;
            meta["lastMessageTime"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            meta.Remove("wait");
            meta.Remove(SessionTurnResult.Recipients);
            meta.Remove("runQueuedAfterStop");
            meta.Remove("llmFailed");
            // A new external context starts from its own currentNode tag, like a new Session.
            meta.Remove("lastRuntimeNode");
            meta.Remove("lastRuntimeCwd");
            // Its opening tag names the cwd; the native baseline adopts it as an unknown one.
            (meta["lastEffectiveRequest"] as JsonObject)?.Remove("cwd");
            (meta["lastEffectiveRequest"] as JsonObject)?.Remove("editorDirectories");
            var staged = snapshot with
            {
                History = SessionHistory.Empty,
                Meta = meta,
                AuthorityEnvelope = envelope,
                HistoryVersion = snapshot.HistoryVersion + 1,
                Busy = false,
                BusyStartedAt = null,
                Stopping = false,
            };
            staged = await PrepareGoalOnlyAsync(staged).ConfigureAwait(false);
            void Publish(SessionState state)
            {
                state.PublishCommittedHistoryRewrite(
                    SessionHistory.Empty,
                    snapshot.HistoryVersion,
                    snapshot.NextMessageSeq,
                    snapshot.NextMessageSeq,
                    nextBlock
                );
                state.Queue.RemoveAll(item => captured.Any(prior => ReferenceEquals(item, prior)));
                state.Busy = false;
                state.BusyStartedAt = null;
                state.Stopping = false;
                state.AuthorityEnvelope["promptCacheKey"] = cache;
                state.AuthorityEnvelope.Remove(AcpHistory.Key);
                (state.AuthorityEnvelope["acpBinding"] as JsonObject)?.Remove("deletedSeqs");
                state.ConversationVersion++;
                state.AuthorityEnvelope.Remove("acpControls");
                if (ExternalRuntimeState.IsExternal(envelope))
                    state.AuthorityEnvelope["externalRuntime"] = envelope[
                        "externalRuntime"
                    ]!.DeepClone();
                state.Meta["lastMessageTime"] = meta["lastMessageTime"]!.DeepClone();
                state.Meta.Remove("wait");
                state.Meta.Remove(SessionTurnResult.Recipients);
                state.Meta.Remove("runQueuedAfterStop");
                state.Meta.Remove("llmFailed");
                state.Meta.Remove("lastRuntimeNode");
                state.Meta.Remove("lastRuntimeCwd");
                (state.Meta["lastEffectiveRequest"] as JsonObject)?.Remove("cwd");
                (state.Meta["lastEffectiveRequest"] as JsonObject)?.Remove("editorDirectories");
            }
            try
            {
                await store.CommitAsync(staged, SaveKind.Strict);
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
        });
}
