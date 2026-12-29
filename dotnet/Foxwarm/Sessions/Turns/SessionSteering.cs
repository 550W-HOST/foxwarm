using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

internal sealed record SteeredInputs(
    IReadOnlyList<QueueItem> Items,
    IReadOnlyList<JsonObject> Messages
);

// A foreground request may borrow a finite prefix of its owner's queue. The queue is still
// the authority until the successor exists and the owner commits those same rows.
internal sealed class SessionSteering(LocalSessionTurnHost host, SessionEntry entry, int remaining)
{
    private Channel<bool>? arrivals;
    internal int Successors { get; private set; }
    internal bool CanSteer => Successors < remaining;

    internal void Notify() => Volatile.Read(ref arrivals)?.Writer.TryWrite(true);

    internal ValueTask<bool> NextAsync(CancellationToken token, bool checkExisting = false)
    {
        var signals = LazyInitializer.EnsureInitialized(
            ref arrivals,
            () => Channel.CreateBounded<bool>(1)
        );
        if (checkExisting)
            signals.Writer.TryWrite(true);
        return signals.Reader.ReadAsync(token);
    }

    internal SteeredInputs? Candidate() => entry.SaveLane.SteeringCandidate();

    internal Task<SteeredInputs?> SendAsync(
        SteeredInputs candidate,
        Func<Task> send,
        Func<bool> settingsUnchanged,
        CancellationToken token
    ) => entry.SaveLane.SendSteeringAsync(candidate, send, settingsUnchanged, token);

    internal async Task CommitAsync(ChatResult parent, SteeredInputs input, string model)
    {
        await host.CommitSteeringAsync(parent, input, model);
        Successors++;
    }
}

public sealed partial class LocalSessionTurnHost
{
    internal async Task CommitSteeringAsync(ChatResult parent, SteeredInputs batch, string model)
    {
        AssertCanContinue();
        if (parent.AssistantMessage is not null || parent.Usage is not null)
        {
            var output = await AppendHistoryMessageStrictAsync(
                parent.AssistantMessage,
                parent.Usage
            );
            entry.Foreground.Answer(parent);
            if (output.Count > 0 && entry.AssistantCommitted is { } present)
                await present(output[^1]);
        }
        var messages = batch.Messages.Select(row => (JsonObject)row.DeepClone()).ToArray();
        foreach (var row in messages)
        {
            if (row["__meta"] is not JsonObject)
                row["__meta"] = new JsonObject();
            row["__meta"]!["wsSteeredModel"] = model;
        }
        var rows = await entry.SaveLane.CommitCanonicalAppendWithResultAsync(
            state => PrepareCanonicalAppend(state, messages, batch.Items, true, false, clock),
            notifyMessages: false
        );
        NoteInitiator(rows);
        entry.WithState(state => state.RequestToken = new object());
        entry.InvokeQueuedCommitted(entry.Snapshot(), rows);
        entry.Foreground.Inputs(batch.Items, ForegroundEventKind.Committed, rows);
    }
}

public sealed partial class SessionSaveLane
{
    private IReadOnlyList<QueueItem> EligiblePrefix(SessionState state) =>
        !state.Busy || state.Stopping || state.Queue.Any(x => x.Type == QueueItemType.CompactCommit)
            ? []
            : SessionTurnRunner.DrainLeading(entry).TakeWhile(Eligible).ToArray();

    internal SteeredInputs? SteeringCandidate() =>
        entry.WithState(state =>
        {
            var items = EligiblePrefix(state);
            if (items.Count == 0)
                return null;
            // A new request token drives the no-wake hint for this successor, even though
            // its canonical rows cannot receive their final sequence numbers yet.
            var copies = items
                .Select(x => x with { QueuedInput = true, AdmittedDuringRequest = null })
                .ToArray();
            return new SteeredInputs(
                items,
                LocalSessionTurnHost.QueuedMessages(state, copies, out _)
            );
        });

    internal async Task<SteeredInputs?> SendSteeringAsync(
        SteeredInputs batch,
        Func<Task> send,
        Func<bool> settingsUnchanged,
        CancellationToken token
    )
    {
        SteeredInputs? sent = null;
        await EnqueueOperationAsync(async () =>
        {
            token.ThrowIfCancellationRequested();
            // Classification can yield to remove, change-delivery, or Stop. Check the
            // exact head items again in the lane that serializes actual sends and edits.
            if (
                !settingsUnchanged()
                || !entry.WithState(state =>
                    EligiblePrefix(state)
                        .Take(batch.Items.Count)
                        .SequenceEqual(batch.Items, ReferenceEqualityComparer.Instance)
                )
            )
                return;
            try
            {
                await CommitWaitSnapshotAsync(entry.SnapshotForPersistence());
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                throw new ModelPreparationException(
                    "Could not persist queued input before steering.",
                    e
                );
            }
            token.ThrowIfCancellationRequested();
            if (entry.WithState(state => state.Stopping) || !settingsUnchanged())
                return;
            await send();
            entry.WithState(state =>
            {
                foreach (var item in batch.Items)
                    item.SentToModel = true;
            });
            sent = batch;
            entry.Foreground.Inputs(batch.Items, ForegroundEventKind.SentToModel);
            entry.InvokeQueuedCommitted(entry.Snapshot());
        });
        return sent;
    }

    private static bool Eligible(QueueItem item) =>
        !item.SentToModel
        && item.ScriptRunId is null
        && item.Delivery != QueueDelivery.WhenIdle
        && (item.Trigger || item.Delivery == QueueDelivery.NoWake)
        && item.Type is QueueItemType.User or QueueItemType.Intersession
        && item.OpenFields?["questionAnswer"] is null
        && item.Message is null
        && item.Parts is { Count: > 0 } parts
        && parts.All(part =>
            part.Count == 1
            && (
                SessionWait.Text(part["text"]) is not null
                || SessionWait.Text(part["system"]) is not null
            )
        );
}
