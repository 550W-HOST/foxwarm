using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Sessions;

public sealed partial class SessionSaveLane
{
    private readonly SessionEntry entry;
    private readonly ISessionAuthorityStore store;
    private readonly Func<SessionSnapshot, Task<SessionSnapshot>>? migrateGoal;
    private readonly object laneGate = new();
    private Task tail = Task.CompletedTask;
    private bool retired;
    private long enqueued;
    private readonly System.Runtime.CompilerServices.ConditionalWeakTable<
        Exception,
        object
    > failedOperations = new();

    internal bool FailedOperation(Exception error)
    {
        for (Exception? cause = error; cause is not null; cause = cause.InnerException)
            if (failedOperations.TryGetValue(cause, out _))
                return true;
        return false;
    }

    internal Task RetireAsync(Action closeStore)
    {
        var launch = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        Task current;
        lock (laneGate)
        {
            if (retired)
                return tail;
            retired = true;
            current = RunAfterAsync(
                launch.Task,
                tail,
                () =>
                {
                    closeStore();
                    entry.Retired = true;
                    return Task.CompletedTask;
                }
            );
            tail = current;
        }
        launch.TrySetResult(true);
        return current;
    }

    internal SessionSaveLane(
        SessionEntry entry,
        ISessionAuthorityStore store,
        Func<SessionSnapshot, Task<SessionSnapshot>>? migrateGoal = null
    )
    {
        this.entry = entry;
        this.store = store;
        this.migrateGoal = migrateGoal;
    }

    /// <summary>Operations accepted so far; idle release compares it before and after.</summary>
    internal long EnqueuedOperations
    {
        get
        {
            lock (laneGate)
                return enqueued;
        }
    }

    /// <summary>
    /// Retires an idle lane synchronously: no operation is pending and none was accepted since
    /// <paramref name="observed"/>. Later operations fail as on deletion retirement.
    /// </summary>
    internal bool TryRetireIdle(long observed)
    {
        lock (laneGate)
        {
            if (retired || enqueued != observed || !tail.IsCompleted)
                return false;
            retired = true;
            return true;
        }
    }

    private async Task<(SessionSnapshot Snapshot, Action<SessionState> Publish)> PrepareGoalAsync(
        SessionSnapshot snapshot,
        Action<SessionState> publish
    )
    {
        if (migrateGoal is null || snapshot.AuthorityEnvelope["goalState"] is null)
            return (snapshot, publish);
        var migrated = await migrateGoal(snapshot).ConfigureAwait(false);
        return (
            migrated,
            state =>
            {
                publish(state);
                if (migrated.AuthorityEnvelope["goalState"] is null)
                    state.AuthorityEnvelope.Remove("goalState");
                else
                    state.AuthorityEnvelope["goalState"] = migrated.AuthorityEnvelope[
                        "goalState"
                    ]!.DeepClone();
            }
        );
    }

    private async Task<SessionSnapshot> PrepareGoalOnlyAsync(SessionSnapshot snapshot) =>
        (await PrepareGoalAsync(snapshot, _ => { }).ConfigureAwait(false)).Snapshot;

    private void PublishGoalOnly(SessionSnapshot snapshot)
    {
        if (snapshot.AuthorityEnvelope["goalState"] is null)
            entry.WithState(state => state.AuthorityEnvelope.Remove("goalState"));
    }

    // Identity IO joins the existing ordered save lane, never the short state or registry gate.
    internal Task MutateIdentityAsync(Func<Task> operation) => EnqueueOperationAsync(operation);

    public Task SaveStrictAsync(CancellationToken cancellationToken = default) =>
        EnqueueAsync(SaveKind.Strict, cancellationToken);

    public async Task<DisplayNameChange> CommitDisplayNameAsync(string? name)
    {
        DisplayNameChange result = new(false, null, null);
        await EnqueueOperationAsync(async () =>
        {
            var staged = entry.WithState(state =>
            {
                var prior = SessionWait.Text(state.AuthorityEnvelope["displayName"]);
                if (prior is "")
                    prior = null;
                result = new(prior != name, prior, name);
                if (!result.Changed)
                    return (SessionSnapshot?)null;
                var snapshot = state.Snapshot();
                var envelope = (JsonObject)snapshot.AuthorityEnvelope.DeepClone();
                if (name is null)
                    envelope.Remove("displayName");
                else
                    envelope["displayName"] = name;
                return snapshot with { AuthorityEnvelope = envelope };
            });
            if (staged is null)
                return;
            void Publish(SessionState state)
            {
                if (name is null)
                    state.AuthorityEnvelope.Remove("displayName");
                else
                    state.AuthorityEnvelope["displayName"] = name;
            }
            var prepared = await PrepareGoalAsync(staged, Publish).ConfigureAwait(false);
            try
            {
                await store.CommitAsync(prepared.Snapshot, SaveKind.Strict);
            }
            catch (AuthorityCommittedException)
            {
                entry.WithState(prepared.Publish);
                entry.InvokeCommitted(entry.Snapshot());
                throw;
            }
            entry.WithState(prepared.Publish);
            entry.InvokeCommitted(entry.Snapshot());
        });
        return result;
    }

    public async Task SaveBestEffortAsync(CancellationToken cancellationToken = default)
    {
        try
        {
            await EnqueueAsync(SaveKind.BestEffort, cancellationToken);
        }
        catch (Exception error)
        {
            entry.RecordBestEffortFailure(error);
        }
    }

    /// <summary>Persist one owner snapshot before a model request; no request is sent on failure.</summary>
    // `profile` is the hosted profile the snapshot was built under (AgentMemory.Profile); file
    // mode passes none and records none.
    public Task CommitMemorySnapshotAsync(string snapshot, string? profile = null) =>
        EnqueueOperationAsync(async () =>
        {
            void Record(JsonObject envelope)
            {
                envelope["persistentMemorySnapshot"] = snapshot;
                if (profile is not null)
                    envelope[AgentMemory.ProfileKey] = profile;
            }
            var staged = entry.WithState(state =>
            {
                var next = state.Snapshot();
                var envelope = (JsonObject)next.AuthorityEnvelope.DeepClone();
                Record(envelope);
                return next with { AuthorityEnvelope = envelope };
            });
            staged = await PrepareGoalOnlyAsync(staged).ConfigureAwait(false);
            void Publish(SessionState state) => Record(state.AuthorityEnvelope);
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
        });

    /// <summary>Strictly admit one source-bearing inter-Session item.</summary>
    public Task CommitInterSessionAsync(
        QueueItem item,
        System.Runtime.CompilerServices.StrongBox<bool>? deliveredNow = null
    ) => AdmitAsync(item, SaveKind.Strict, deliveredNow: deliveredNow);

    internal Task ResolveChildHandoffAsync() =>
        UpdateChildHandoffAsync(SessionBoundary.ResolveChildHandoff);

    internal Task MarkChildReminderCapNotifiedAsync() =>
        UpdateChildHandoffAsync(SessionBoundary.MarkChildReminderCapNotified);

    private Task UpdateChildHandoffAsync(Func<JsonObject, bool> change) =>
        EnqueueOperationAsync(async () =>
        {
            var snapshot = entry.Snapshot();
            var envelope = (JsonObject)snapshot.AuthorityEnvelope.DeepClone();
            if (!change(envelope))
                return;
            var staged = snapshot with { AuthorityEnvelope = envelope };
            staged = await PrepareGoalOnlyAsync(staged).ConfigureAwait(false);
            try
            {
                await store.CommitAsync(staged, SaveKind.Strict).ConfigureAwait(false);
            }
            catch (AuthorityCommittedException)
            {
                entry.WithState(state =>
                    state.AuthorityEnvelope["childHandoffState"] = envelope[
                        "childHandoffState"
                    ]!.DeepClone()
                );
                PublishGoalOnly(staged);
                throw;
            }
            entry.WithState(state =>
                state.AuthorityEnvelope["childHandoffState"] = envelope[
                    "childHandoffState"
                ]!.DeepClone()
            );
            PublishGoalOnly(staged);
        });

    internal Task QueueChildReminderAsync(string parentSessionId) =>
        AdmitAsync(
            new QueueItem(
                QueueItemType.Background,
                [
                    new JsonObject
                    {
                        ["system"] = SessionBoundary.ChildReminder(
                            parentSessionId,
                            externalRuntime: entry.WithState(state =>
                                ClaudeRuntimeState.IsExternal(state.AuthorityEnvelope)
                            )
                        ),
                    },
                ],
                SourceSessionRelation: "other",
                Trigger: false
            ),
            SaveKind.BestEffort
        );

    public Task<bool> CommitBackgroundExecCompletionAsync(string execId, string message) =>
        AdmitWithReceiptAsync(
            new QueueItem(
                QueueItemType.Background,
                [new JsonObject { ["system"] = message }],
                OpenFields: new JsonObject
                {
                    ["execId"] = execId,
                    ["externalEventId"] = "exec-completion:" + execId,
                }
            ),
            "exec-completion:" + execId
        );

    private static void Set(JsonObject root, string key, bool supplied, string? value)
    {
        if (!supplied)
            return;
        if (value is null)
            root.Remove(key);
        else
            root[key] = value;
    }

    private Task CommitCanonicalAppendCoreAsync(
        Func<SessionState, CanonicalAppendPreparation> prepare,
        CancellationToken cancellationToken = default
    ) =>
        EnqueueOperationAsync(async () =>
        {
            var (before, operation) = entry.WithState(state =>
                (state.History.Snapshot(), prepare(state))
            );
            var (redacted, publish) = RedactStagedHistory(
                before,
                operation.StagedSnapshot,
                operation.AppendedMessages,
                operation.Publish
            );
            var prepared = await PrepareGoalAsync(redacted, publish).ConfigureAwait(false);
            operation = operation with
            {
                StagedSnapshot = prepared.Snapshot,
                Publish = prepared.Publish,
            };
            try
            {
                if (store is ICanonicalAppendAuthorityStore canonical)
                    await canonical
                        .CommitCanonicalAppendAsync(
                            operation.StagedSnapshot,
                            operation.AppendedMessages,
                            cancellationToken
                        )
                        .ConfigureAwait(false);
                else
                    await store
                        .CommitAsync(operation.StagedSnapshot, SaveKind.Strict, cancellationToken)
                        .ConfigureAwait(false);
            }
            catch (AuthorityCommittedException)
            {
                entry.WithState(operation.Publish);
                throw;
            }
            entry.WithState(operation.Publish);
        });

    internal Task CommitCanonicalAppendAsync(
        Func<SessionState, CanonicalAppendPreparation> prepare,
        CancellationToken cancellationToken = default
    ) => CommitCanonicalAppendWithResultAsync(prepare, cancellationToken: cancellationToken);

    internal async Task<IReadOnlyList<JsonObject>> CommitCanonicalAppendWithResultAsync(
        Func<SessionState, CanonicalAppendPreparation> prepare,
        bool notifyMessages = true,
        CancellationToken cancellationToken = default
    )
    {
        IReadOnlyList<JsonObject> appended = [];
        await CommitCanonicalAppendCoreAsync(
                state =>
                {
                    var operation = prepare(state);
                    appended = operation.AppendedMessages;
                    return operation;
                },
                cancellationToken
            )
            .ConfigureAwait(false);
        // Copied after the commit, so announced rows carry the masked content.
        IReadOnlyList<JsonObject> rows = appended
            .Select(row => (JsonObject)row.DeepClone())
            .ToArray();
        if (entry.BeforeCanonicalNotification is { } before)
            await before();
        if (notifyMessages)
            entry.InvokeHistoryAppended(rows);
        return rows;
    }

    public Task CommitCompactionAsync(
        Func<SessionState, CompactionPreparation> prepare,
        CancellationToken cancellationToken = default,
        Func<SessionSnapshot, CancellationToken, Task<string?>>? refreshMemory = null
    ) =>
        EnqueueOperationAsync(async () =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            var memory = refreshMemory is null
                ? null
                : await refreshMemory(entry.Snapshot(), cancellationToken).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            var (before, operation) = entry.WithState(state =>
                (state.History.Snapshot(), prepare(state))
            );
            var (redacted, redactedPublish) = RedactStagedHistory(
                before,
                operation.StagedSnapshot,
                [],
                operation.Publish
            );
            operation = operation with { StagedSnapshot = redacted, Publish = redactedPublish };
            if (memory is not null)
            {
                var envelope = (JsonObject)operation.StagedSnapshot.AuthorityEnvelope.DeepClone();
                envelope["persistentMemorySnapshot"] = memory;
                var publish = operation.Publish;
                operation = operation with
                {
                    StagedSnapshot = operation.StagedSnapshot with { AuthorityEnvelope = envelope },
                    Publish = state =>
                    {
                        publish(state);
                        state.AuthorityEnvelope["persistentMemorySnapshot"] = memory;
                    },
                };
            }
            var preparedGoal = await PrepareGoalAsync(operation.StagedSnapshot, operation.Publish)
                .ConfigureAwait(false);
            operation = operation with
            {
                StagedSnapshot = preparedGoal.Snapshot,
                Publish = preparedGoal.Publish,
            };
            try
            {
                if (store is not ICompactionAuthorityStore compact)
                    throw new UnsupportedSessionTurnException("persistent compact authority");
                await compact
                    .CommitCompactionAsync(
                        operation.StagedSnapshot,
                        operation.Blocks,
                        operation.ArchivedMessages,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
            }
            catch (AuthorityCommittedException)
            {
                entry.WithState(operation.Publish);
                entry.InvokeCommitted(entry.Snapshot());
                throw;
            }
            entry.WithState(operation.Publish);
            entry.InvokeCommitted(entry.Snapshot());
        });

    private Task EnqueueAsync(SaveKind kind, CancellationToken cancellationToken) =>
        EnqueueOperationAsync(async () =>
        {
            var snapshot = entry.SnapshotForPersistence();
            var prepared = await PrepareGoalAsync(snapshot, _ => { }).ConfigureAwait(false);
            try
            {
                await store
                    .CommitAsync(prepared.Snapshot, kind, cancellationToken)
                    .ConfigureAwait(false);
            }
            catch (AuthorityCommittedException)
            {
                prepared.Publish(entry.State);
                throw;
            }
            prepared.Publish(entry.State);
        });

    private Task EnqueueOperationAsync(Func<Task> operation)
    {
        var launch = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        Task current;
        lock (laneGate)
        {
            if (retired)
                return Task.FromException(
                    new InvalidOperationException("Session persistence lane has retired.")
                );
            enqueued++;
            var previous = tail;
            current = RunAfterAsync(launch.Task, previous, operation);
            tail = current;
        }
        launch.TrySetResult(true);
        return current;
    }

    private async Task RunAfterAsync(Task launch, Task previous, Func<Task> operation)
    {
        await launch.ConfigureAwait(false);
        try
        {
            await previous.ConfigureAwait(false);
        }
        catch
        { /* A failed best-effort attempt must not poison later strict work. */
        }
        try
        {
            await operation().ConfigureAwait(false);
        }
        catch (Exception error)
        {
            failedOperations.GetValue(error, _ => new object());
            throw;
        }
    }
}
