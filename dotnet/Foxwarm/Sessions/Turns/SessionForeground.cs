using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal enum ForegroundEnding
{
    Completed,
    Suspended,
    Cancelled,
    MaxTokens,
    MaxTurnRequests,
    Refusal,
    Failed,
    NotStarted,
    Shutdown,
    Busy,
    Queued,
    Rejected,
}

internal sealed record ForegroundEnd(
    ForegroundEnding Ending,
    string? TurnId,
    string? InputId,
    long? InputSeq,
    bool Accepted,
    bool RequestFailed,
    long NextMessageSeq,
    long EventSequence
);

internal enum ForegroundEventKind
{
    Started,
    Selected,
    SentToModel,
    Committed,
    Compacted,
    Update,
    Progress,
    Answer,
    Ended,
}

internal sealed record ForegroundEvent(
    long Sequence,
    string? TurnId,
    ForegroundEventKind Kind,
    string? InputId = null,
    long? InputSeq = null,
    string? ClientMessageId = null,
    SessionRuntimeEvent? Update = null,
    ForegroundEnd? End = null,
    long? CompactVersion = null,
    long? CompletionSeq = null,
    string? Text = null
);

internal sealed record ForegroundActivity(string Text, bool FromWire);

// A clone of the queued item retains this identity. It is deliberately separate from an
// editable WebUI client message ID, and contains no connection or cancellation capability.
internal sealed class ForegroundInput
{
    internal string Id { get; } = Guid.NewGuid().ToString();
    internal long? Seq { get; set; }
}

/// <summary>One owner-local submission. Cancellation always addresses this exact object.</summary>
internal sealed class ForegroundTicket(
    SessionForeground owner,
    CancellationToken attachment,
    SessionRegistry registry
)
{
    internal SessionRegistry Registry => registry;
    private readonly TaskCompletionSource<ForegroundEnd> completion = new(
        TaskCreationOptions.RunContinuationsAsynchronously
    );

    internal ForegroundInput Input { get; } = new();
    internal string InputId => Input.Id;
    internal Task<ForegroundEnd> Completion => completion.Task;

    internal void Cancel() => owner.Cancel(this);

    internal void Complete(ForegroundEnd result) => completion.TrySetResult(result);

    // Guarded by the entry's state gate.
    internal bool Revoked => attachment.IsCancellationRequested;
    internal bool CancelRequested { get; set; }
    internal bool Accepted { get; set; }
    internal bool Claimed { get; set; }
}

/// <summary>
/// Tracks a single processor's successive foreground segments. The state gate linearizes
/// reservation, processor claim and Stop. The feed has its own ordering gate: observers only
/// enqueue local events and must never wait on the owner or on a transport.
/// </summary>
internal sealed class SessionForeground(SessionEntry entry)
{
    private readonly object feed = new();
    private long sequence;
    private ForegroundTicket? ticket;
    private volatile string? turnId;
    private ForegroundEnding? ending;
    private bool requestFailed;
    // Only an authorized, started tool can supply this caption, including before a call attaches.
    internal ForegroundActivity? Activity => Volatile.Read(ref activity);
    private ForegroundActivity? activity;
    private readonly List<QueueItem> segmentInputs = [];
    private bool observedFromStart;
    private TaskCompletionSource<ForegroundEnding>? delegatedStop;
    internal bool StoppingDelegatedWork => entry.WithState(_ => delegatedStop is not null);

    internal event Action<ForegroundEvent>? Changed;
    internal string? TurnId => turnId;
    // A processor also claims busy for wake-only work and end-of-turn maintenance.
    internal bool Running => entry.WithState(_ => turnId is not null && ending is null);
    internal bool ScopedStop =>
        entry.WithState(_ => delegatedStop is not null || ticket is { Claimed: true, CancelRequested: true });

    internal ForegroundTicket Submit(
        SessionRegistry registry,
        QueueItem item,
        Action beforeAdmission,
        CancellationToken attachment,
        bool queueIfBusy = false
    )
    {
        var submission = new ForegroundTicket(this, attachment, registry);
        _ = AdmitAsync(
            submission,
            item with
            {
                ForegroundInput = submission.Input,
            },
            beforeAdmission,
            queueIfBusy
        );
        return submission;
    }

    private async Task AdmitAsync(
        ForegroundTicket submission,
        QueueItem item,
        Action beforeAdmission,
        bool queueIfBusy
    )
    {
        var queued = false;
        var registry = submission.Registry;
        var refusal = ForegroundEnding.Failed;
        void Reserve()
        {
            refusal = ForegroundEnding.Rejected;
            beforeAdmission();
            entry.WithState(state =>
            {
                if (submission.CancelRequested)
                    refusal = ForegroundEnding.Cancelled;
                else if (registry.Runner.Closing)
                    refusal = ForegroundEnding.Shutdown;
                else if (
                    submission.Revoked || ExternalRuntimeState.IsExternal(state.AuthorityEnvelope)
                )
                    refusal = ForegroundEnding.Rejected;
                else if (
                    ticket is not null
                    || entry.HasProcessor
                    || entry.TurnsPaused
                    || state.Busy
                    || state.Stopping
                    || state.Queue.Any(i => i.Trigger)
                )
                {
                    if (queueIfBusy)
                    {
                        // Join ordinary input without claiming the busy processor's ticket.
                        queued = true;
                        return;
                    }
                    refusal = ForegroundEnding.Busy;
                }
                else
                {
                    ticket = submission;
                    return;
                }
                throw new OperationCanceledException();
            });
        }

        try
        {
            await entry.SaveLane.AdmitAsync(item, SaveKind.Strict, Reserve).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            var reserved = entry.WithState(_ =>
            {
                if (queued)
                {
                    submission.Accepted = error is AuthorityCommittedException;
                    return true;
                }
                if (ticket != submission)
                    return false;
                submission.Accepted = error is AuthorityCommittedException;
                ticket = null;
                return true;
            });
            Finish(
                submission,
                null,
                reserved ? ForegroundEnding.Failed
                    : registry.Runner.Closing ? ForegroundEnding.Shutdown
                    : refusal
            );
            if (reserved)
                TriggerRemaining(registry);
            return;
        }

        if (queued)
        {
            entry.WithState(_ => submission.Accepted = true);
            Finish(submission, null, ForegroundEnding.Queued);
            if (!entry.WithState(state => state.Busy || state.Stopping))
                TriggerRemaining(registry);
            return;
        }

        var withdraw = entry.WithState(_ =>
        {
            submission.Accepted = true;
            return submission.CancelRequested;
        });
        if (withdraw)
        {
            await WithdrawAsync(submission).ConfigureAwait(false);
            return;
        }
        try
        {
            await registry.TriggerAsync(entry.State.Id).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            entry.RecordBackgroundProcessorFailure(error);
        }
        // Shutdown, freeze or another lifecycle operation can decline the scheduled start.
        // A concurrent ordinary trigger may already have taken responsibility for this input.
        var skipped = entry.WithState(_ =>
        {
            if (ticket != submission || submission.Claimed || submission.CancelRequested)
                return false;
            ticket = null;
            return true;
        });
        if (skipped)
            Finish(
                submission,
                null,
                registry.Runner.Closing ? ForegroundEnding.Shutdown : ForegroundEnding.NotStarted
            );
    }

    // Called under the state gate. During a strict reservation or withdrawal the queue
    // cannot be claimed. Once claimed, even waiting for the tenant slot belongs to this turn.
    internal bool CanClaim(bool ordinary) =>
        ticket is null || ordinary && ticket.Accepted && !ticket.CancelRequested;

    internal void Claimed()
    {
        // A lifecycle clear can drop the queued input while its processor is still scheduled.
        if (
            ticket is not null
            && entry.State.Queue.Any(item => item.ForegroundInput == ticket.Input)
        )
            ticket.Claimed = true;
    }

    internal void Cancel(ForegroundTicket submission)
    {
        CancellationHandle? handle = null;
        var withdraw = entry.WithState(state =>
        {
            if (
                submission.Revoked
                || !entry.IdentityAvailable
                || entry.Retired
                || submission.CancelRequested
                || submission.Completion.IsCompleted
            )
                return false;
            if (
                submission.Accepted
                && (ticket != submission || ending is not null || state.Stopping)
            )
                return false;
            submission.CancelRequested = true;
            if (!submission.Accepted)
                return false;
            if (!submission.Claimed)
                return true;
            handle = entry.BeginStop();
            return false;
        });
        if (withdraw)
            _ = WithdrawAsync(submission);
        using (handle)
            handle?.Cancel();
    }

    private async Task WithdrawAsync(ForegroundTicket submission)
    {
        var result = ForegroundEnding.Cancelled;
        try
        {
            await entry.SaveLane.WithdrawForegroundAsync([submission.Input]).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            entry.RecordBackgroundProcessorFailure(error);
            result = ForegroundEnding.Failed;
        }
        entry.WithState(_ => ticket = null);
        Finish(submission, null, result);
        TriggerRemaining(submission.Registry);
    }

    private void TriggerRemaining(SessionRegistry registry)
    {
        if (registry.HasRunnableWork(entry))
            registry.Trigger(entry.State.Id);
    }

    // Match actual queue identities at the owner, not a possibly lagging observation of
    // the turn. An ordinary retry has no new initiator and cannot belong to a call.
    internal async Task<ForegroundEnding> StopDelegatedAsync(
        HashSet<ForegroundInput> inputs, CancellationToken revoked
    )
    {
        var result = ForegroundEnding.Busy;
        CancellationHandle? handle = null;
        Task<ForegroundEnding>? completion = null;
        try
        {
            await entry.SaveLane.WithdrawForegroundAsync(inputs, (state, removed) =>
            {
                if (removed)
                    result = ForegroundEnding.Cancelled;
                if (revoked.IsCancellationRequested || !entry.IdentityAvailable || entry.Retired
                    || turnId is null || ending is not null || state.Stopping)
                    return;
                var current = segmentInputs.Where(i => !i.Withdrawn).ToArray();
                var own = current.Count(i => i.ForegroundInput is { } input && inputs.Contains(input));
                if (own == 0)
                    return;
                if (!observedFromStart || own != current.Length)
                {
                    result = ForegroundEnding.Busy;
                    return;
                }
                delegatedStop = new(TaskCreationOptions.RunContinuationsAsynchronously);
                completion = delegatedStop.Task;
                handle = entry.BeginStop();
            }).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            entry.RecordBackgroundProcessorFailure(error);
            result = ForegroundEnding.Failed;
        }
        using (handle)
            handle?.Cancel();
        return completion is null ? result : await completion.ConfigureAwait(false);
    }

    internal void Start(string id, bool ordinary)
    {
        entry.WithState(_ => observedFromStart = ordinary && Changed is not null);
        lock (feed)
        {
            turnId = id;
            if (Changed is not null)
                Notify(new(++sequence, id, ForegroundEventKind.Started));
        }
    }

    internal void Inputs(
        IReadOnlyList<QueueItem> items,
        ForegroundEventKind kind,
        IReadOnlyList<JsonObject>? rows = null
    )
    {
        if (Changed is null)
            return;
        if (kind is ForegroundEventKind.Selected or ForegroundEventKind.SentToModel)
            entry.WithState(_ => segmentInputs.AddRange(items));
        var index = 0;
        foreach (var item in items)
        {
            if (
                item.Withdrawn
                || item.Type == QueueItemType.CompactCommit
                || item.Message is null && item.Parts is not { Count: > 0 }
            )
                continue;
            if (item.ForegroundInput is not null || item.ClientMessageId is not null)
                Publish(kind, item, rows?[index]["__meta"]?["seq"]?.GetValue<long>());
            index++;
        }
    }

    internal void Update(SessionRuntimeEvent value)
    {
        if (Changed is not null)
            Publish(ForegroundEventKind.Update, update: value);
    }

    internal void Compacted(long version, long? completionSeq)
    {
        if (Changed is null)
            return;
        lock (feed)
            Notify(new(++sequence, turnId, ForegroundEventKind.Compacted,
                CompactVersion: version, CompletionSeq: completionSeq));
    }

    private void Publish(
        ForegroundEventKind kind,
        QueueItem? item = null,
        long? seq = null,
        SessionRuntimeEvent? update = null
    )
    {
        lock (feed)
            Notify(
                new(
                    ++sequence,
                    turnId,
                    kind,
                    item?.ForegroundInput?.Id,
                    seq,
                    item?.ClientMessageId,
                    update
                )
            );
    }

    private void Notify(ForegroundEvent value)
    {
        try
        {
            Changed?.Invoke(value);
        }
        catch (Exception error)
        {
            entry.RecordBestEffortFailure(error);
        }
    }

    internal void Progress(string? summary, bool fromWire = false)
    {
        Volatile.Write(ref activity, summary is null ? null : new ForegroundActivity(summary, fromWire));
        if (Changed is null)
            return;
        lock (feed)
            Notify(new(++sequence, turnId, ForegroundEventKind.Progress, Text: summary));
    }

    internal static ForegroundEnding Outcome(ChatResult result) => result switch
    {
        { Suspended: true } => ForegroundEnding.Suspended,
        { Terminal: true } => ForegroundEnding.Completed,
        { Stop: ModelStop.Refusal } => ForegroundEnding.Refusal,
        { Stop: ModelStop.MaxTokens } or { FinishReason: "length" }
            or { TruncatedStopReason: not null } => ForegroundEnding.MaxTokens,
        _ => ForegroundEnding.Completed,
    };

    // A single processor segment can commit several answers. Publish a settled
    // reply before any following inputs are committed, including native steering.
    internal void Answer(ChatResult response)
    {
        if (Changed is null || response.Terminal || response.ContinueTurn
            || Outcome(response) != ForegroundEnding.Completed
            || response.ConfirmedSteeringParent && response.FinishReason != "stop")
            return;
        var text = SessionAutoTitle.AssistantText(response.UsedTextRedaction ? response.WireAssistant : response.AssistantMessage);
        if (!string.IsNullOrWhiteSpace(text))
            lock (feed)
                Notify(new(++sequence, turnId, ForegroundEventKind.Answer, Text: text));
    }

    internal void Seal(ForegroundEnding result, bool llmFailed = false)
    {
        entry.WithState(state =>
        {
            ending = state.Stopping ? ForegroundEnding.Cancelled : result;
            requestFailed = llmFailed;
        });
    }

    internal void Stopping()
    {
        if (turnId is not null || ticket is { Claimed: true })
            ending ??= ForegroundEnding.Cancelled;
    }

    internal void EndPrevious()
    {
        if (turnId is not null)
            End(ForegroundEnding.NotStarted);
    }

    internal void End(ForegroundEnding fallback, bool failed = false)
    {
        var (id, current, result, modelFailure) = entry.WithState(_ =>
        {
            var current = ticket is { Claimed: true } ? ticket : null;
            if (current is not null)
                ticket = null;
            var id = turnId;
            turnId = null;
            Volatile.Write(ref activity, null);
            var result = failed ? ForegroundEnding.Failed : ending ?? fallback;
            var modelFailure = requestFailed;
            requestFailed = false;
            ending = null;
            segmentInputs.Clear();
            delegatedStop?.TrySetResult(result);
            delegatedStop = null;
            return (id, current, result, modelFailure);
        });
        if (current is not null || id is not null && Changed is not null)
            Finish(current, id, result, modelFailure);
    }

    private void Finish(
        ForegroundTicket? current,
        string? id,
        ForegroundEnding result,
        bool modelFailure = false
    )
    {
        var next = entry.WithState(state => state.NextMessageSeq);
        lock (feed)
        {
            var end = new ForegroundEnd(
                result,
                id,
                current?.InputId,
                current?.Input.Seq,
                current?.Accepted == true,
                modelFailure,
                next,
                ++sequence
            );
            Notify(
                new(sequence, id, ForegroundEventKind.Ended, end.InputId, end.InputSeq, End: end)
            );
            current?.Complete(end);
        }
    }
}
