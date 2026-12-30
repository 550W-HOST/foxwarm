using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Models;

internal sealed partial class SessionChatService(
    ModelRequestOwner requests,
    ResponsesClientOptions baseOptions,
    SessionOwner hosted,
    HostModels models,
    AgentMemory memory,
    Action<string, ResponsesStreamProgress> progress,
    Func<ConcreteHostModel, JsonArray>? definitions = null,
    TaskService? tasks = null,
    Func<string, string?>? editorDirectories = null
) : ISessionChatService
{
    public Task<ChatResult> ChatAsync(
        string sessionId,
        IReadOnlyList<JsonObject> history,
        CancellationToken cancellationToken
    ) => ChatCoreAsync(sessionId, RequestHistory.FromMutable(history), null, cancellationToken);

    public Task<ChatResult> ChatAsync(
        string sessionId,
        SessionHistory history,
        Func<CancellationToken, Task<bool>> prepareRetry,
        CancellationToken cancellationToken
    ) =>
        ChatCoreAsync(
            sessionId,
            RequestHistory.FromSnapshot(history),
            prepareRetry,
            cancellationToken,
            historyVersion: VersionOf(history)
        );

    public Task<ChatResult> ChatAsync(
        string sessionId,
        SessionHistory history,
        Func<CancellationToken, Task<bool>> prepareRetry,
        Func<JsonObject, bool, Task<JsonObject>> commitAssistantSegment,
        CancellationToken cancellationToken,
        int iteration = 0
    ) =>
        ChatCoreAsync(
            sessionId,
            RequestHistory.FromSnapshot(history),
            prepareRetry,
            cancellationToken,
            commitAssistantSegment,
            iteration,
            VersionOf(history)
        );

    // A rewrite can race the handoff from the turn host. Never assign the new version to
    // an older root: a mismatch forces recapture before the first attempt.
    private long? VersionOf(SessionHistory history) =>
        hosted.Entry.WithState<long?>(state =>
            ReferenceEquals(history, state.History.Snapshot()) ? state.HistoryVersion : null
        );

    private async Task<ChatResult> ChatCoreAsync(
        string sessionId,
        RequestHistory history,
        Func<CancellationToken, Task<bool>>? prepareRetry,
        CancellationToken cancellationToken,
        Func<JsonObject, bool, Task<JsonObject>>? commitAssistantSegment = null,
        int iteration = 0,
        long? historyVersion = null
    )
    {
        var catalog = models.Capture();
        var selected = hosted.Entry.WithState(state => catalog.Select(state.AuthorityEnvelope));
        var routeKey =
            selected.RawModel is not null && catalog.Contains(selected.RawModel)
                ? selected.RawModel
                : catalog.DefaultKey;
        var requestedEffort = selected.RequestedEffort;
        var selectedRawModel = selected.RawModel;
        var selectionRecaptured = false;
        var turnId = hosted.LogicalTurnId;
        var captured = requests.Capture(catalog, routeKey, requestedEffort);
        var cacheKey = await hosted.Entry.SaveLane.EnsurePromptCacheKeyAsync();
        var notice = new ModelRetryNotice(hosted);
        var attempts = 0;
        var committedPrefix = false;
        var recovery = new SessionCompactor.ContextRecovery(hosted.Compactor);
        string? capturedSnapshot = null;

        RequestHistory? RefreshHistory(bool force)
        {
            var root = hosted.Entry.WithState(state =>
            {
                if (!force && (prepareRetry is null || historyVersion == state.HistoryVersion))
                    return null;
                historyVersion = state.HistoryVersion;
                return state.History.Snapshot();
            });
            return root is null ? null : RequestHistory.FromSnapshot(root);
        }

        async Task<string> Prompt(ConcreteHostModel leaf, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            var (value, current) = hosted.Entry.WithState(state =>
                (
                    SessionWait.Text(state.AuthorityEnvelope["persistentMemorySnapshot"]) ?? "",
                    memory.SnapshotCurrent(state.AuthorityEnvelope, leaf)
                )
            );
            if (!current)
            {
                // Read once from the leaf this request selected, so the prompt and the request's
                // tools agree.
                var webSearch = AgentMemory.WebSearch(leaf);
                value = await memory.BuildAsync(
                    hosted.Agent,
                    hosted.Id,
                    leaf.Key,
                    token,
                    hosted.Entry.WithState(state => AgentMemory.Selection(state.AuthorityEnvelope)),
                    topLevel: hosted.Entry.WithState(state =>
                        AgentMemory.TopLevel(state.AuthorityEnvelope)
                    ),
                    webSearch: webSearch
                );
                await hosted.Entry.SaveLane.CommitMemorySnapshotAsync(
                    value,
                    memory.Profile,
                    webSearch
                );
            }
            capturedSnapshot = value;
            return baseOptions.Instructions.Length == 0
                ? value
                : baseOptions.Instructions + "\n\n" + value;
        }
        try
        {
            // Only the retry-capable owner path carries committed history that the reminder can extend.
            if (prepareRetry is not null && await AppendTaskReminderAsync(cancellationToken))
                history = RefreshHistory(force: true)!;
            return await requests.RequestAsync(
                new(
                    sessionId,
                    captured,
                    cacheKey,
                    turnId,
                    history,
                    Prompt,
                    ModelRequestScope.Canonical,
                    "normal-turn"
                )
                {
                    Definitions = definitions,
                    Iteration = iteration,
                },
                new()
                {
                    Retry = notice.NotifyAsync,
                    BeginAttempt = () =>
                    {
                        hosted.BeginModelAttempt();
                        if (++attempts > 1 && prepareRetry is null)
                            hosted.RestartDraft();
                    },
                    Progress = progress,
                    Warning = hosted.Entry.RecordBestEffortFailure,
                    JournalRequestStarted = id =>
                    {
                        // A new manifest already incorporates all segments committed before this
                        // response. Only a later commit or newly consumed input changes its retry.
                        committedPrefix = false;
                        hosted.BeginDraft(id);
                    },
                    RetryWake = hosted.RetryWake,
                    Turn = new()
                    {
                        RecoverContext = prepareRetry is null ? null : async (available, token) =>
                        {
                            if (committedPrefix || hosted.Entry.ProviderContinuationPending
                                || !await recovery.TryRecoverAsync(available, token))
                                return null;
                            await prepareRetry(token);
                            return RefreshHistory(force: true);
                        },
                        PrepareRetry = prepareRetry is null
                            ? null
                            : async token =>
                            {
                                var changed = await prepareRetry(token);
                                var updated = RefreshHistory(changed || committedPrefix);
                                committedPrefix = false;
                                return updated;
                            },
                        RecaptureSelection = () =>
                        {
                            var raw = hosted.Entry.WithState(state =>
                                SessionWait.Text(state.AuthorityEnvelope["model"])
                            );
                            if (raw == selectedRawModel)
                                return null;
                            var nextCatalog = models.Capture();
                            var next = hosted.Entry.WithState(state =>
                                nextCatalog.Select(state.AuthorityEnvelope)
                            );
                            selectedRawModel = next.RawModel;
                            selectionRecaptured = true;
                            captured = requests.Capture(
                                nextCatalog,
                                next.RawModel ?? nextCatalog.DefaultKey,
                                next.RequestedEffort
                            );
                            return captured;
                        },
                        AdoptSelection = async (leaf, effort, failover, token) =>
                        {
                            token.ThrowIfCancellationRequested();
                            // Dispatch tools against the same concrete leaf used for this attempt's declarations.
                            hosted.ToolModel = new(captured.Catalog, leaf, selectedRawModel);
                            var (node, cwd) = hosted.Entry.WithState(state =>
                                (
                                    hosted.ExecutionNode(state.AuthorityEnvelope),
                                    SessionWait.Text(state.AuthorityEnvelope["cwd"]) ?? ""
                                )
                            );
                            var current = new EffectiveRequestSelection(
                                leaf.Key,
                                node,
                                effort,
                                selectedRawModel is not null && !captured.Catalog.Contains(selectedRawModel)
                                    ? selectedRawModel
                                    : null,
                                cwd,
                                editorDirectories?.Invoke(node)
                            );
                            var changed = await hosted.Entry.SaveLane.AdoptEffectiveSelectionAsync(
                                current,
                                failover,
                                MessageEffort.Records(leaf)
                            );
                            var rebuild = changed || selectionRecaptured;
                            selectionRecaptured = false;
                            return RefreshHistory(rebuild);
                        },
                        CommitAssistantSegment = commitAssistantSegment is null
                            ? null
                            : async (message, deliver) =>
                            {
                                var committed = await commitAssistantSegment(message, deliver)
                                    .ConfigureAwait(false);
                                committedPrefix = true;
                                return committed;
                            },
                        Steering = hosted.Entry.Steering,
                        SteeringSettingsUnchanged = () =>
                            hosted.Compactor?.Active != true
                            && hosted.Entry.WithState(state =>
                            {
                                var now = catalog.Select(state.AuthorityEnvelope);
                                return state.HistoryVersion == historyVersion
                                    && now.RawModel == selectedRawModel
                                    && now.RequestedEffort == requestedEffort
                                    && !state.Queue.Any(item => item.Type == QueueItemType.CompactCommit)
                                    && (
                                        SessionWait.Text(
                                            state.AuthorityEnvelope["persistentMemorySnapshot"]
                                        ) ?? ""
                                    ) == capturedSnapshot;
                            }),
                        SteeringNeedsSafePoint = parent =>
                            hosted.Compactor.NeedsThresholdMaintenance(parent),
                    },
                },
                cancellationToken
            );
        }
        catch (SessionTurnShutdownException)
        {
            throw;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (ToolAuthorizationUnavailableException)
        {
            throw;
        }
        catch (ModelRequestException)
        {
            throw;
        }
        catch (Exception error)
        {
            throw new ModelPreparationException(
                ConfiguredModelRequests.SafeError(error, selected.Model),
                error
            );
        }
    }

    /// <summary>
    /// Persists a due Task reminder as ordinary system history before this request. Provider
    /// retries reuse committed history, and consumption resets progress, so it appends once.
    /// </summary>
    private async Task<bool> AppendTaskReminderAsync(CancellationToken cancellationToken)
    {
        if (tasks is null || hosted.Entry.ProviderContinuationPending)
            return false;
        // Cancellation counts only until the reminder is taken: taking it resets the Task
        // progress, so from there the reminder is persisted, or it would be lost for a cycle.
        cancellationToken.ThrowIfCancellationRequested();
        var visible = hosted.Entry.WithState(state => TaskProgress.Sequences(state.History));
        if (TaskReminder.Build(tasks.TaskContext(hosted.Id, visible, true)) is not { } reminder)
            return false;
        IReadOnlyList<JsonObject> rows = [];
        try
        {
            rows = await hosted
                .Entry.SaveLane.CommitCanonicalAppendWithResultAsync(state =>
                {
                    var operation = LocalSessionTurnHost.PrepareCanonicalAppend(
                        state,
                        [reminder],
                        [],
                        false,
                        false,
                        () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                    );
                    rows = operation.AppendedMessages;
                    return operation;
                })
                .ConfigureAwait(false);
        }
        catch (AuthorityCommittedException)
        {
            hosted.Entry.InvokeHistoryAppended(rows);
            hosted.Entry.InvokeCommitted(hosted.Entry.Snapshot());
            throw;
        }
        hosted.Entry.InvokeCommitted(hosted.Entry.Snapshot());
        return rows.Count > 0;
    }
}
