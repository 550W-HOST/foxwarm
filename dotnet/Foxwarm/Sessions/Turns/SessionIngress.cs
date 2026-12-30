using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Sessions;

public sealed class SessionIngress
{
    private readonly SessionRegistry registry;

    public SessionIngress(SessionRegistry registry) => this.registry = registry;

    /// <summary>Submit normalized user text parts to this owner. Recheck access immediately before strict admission.</summary>
    internal ForegroundTicket SubmitForeground(
        string sessionId,
        IReadOnlyList<JsonObject> parts,
        Action beforeAdmission,
        CancellationToken attachment
    )
    {
        if (parts.Count == 0 || parts.Any(part => part.Count != 1 || SessionWait.Text(part["text"]) is null))
            throw new InvalidDataException("Foreground input requires text parts.");
        var text = string.Join("\n", parts.Select(part => part["text"]!.GetValue<string>()));
        return SubmitUser(sessionId, text, "acp", null, null, beforeAdmission, attachment);
    }

    internal ForegroundTicket SubmitUser(
        string sessionId,
        string text,
        string platform,
        JsonObject? sender,
        JsonObject? author,
        Action beforeAdmission,
        CancellationToken attachment,
        bool queueIfBusy = false
    )
    {
        var entry = registry.GetRequired(sessionId);
        var receivedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (MessageRouter.IsKnownCommand(text, allowMention: true))
            throw new InvalidDataException("Foreground input cannot run Session commands.");
        var item = new QueueItem(
            QueueItemType.User,
            SessionBoundary.ChannelInput(
                [new JsonObject { ["text"] = SessionBoundary.NeutralizeFraming(text) }],
                platform,
                entry.State.Clock.Zone,
                author
            ),
            OpenFields: InputSender.With(
                new JsonObject { ["userInput"] = true, ["receivedAt"] = receivedAt }, sender, author
            )
        );
        return entry.Foreground.Submit(registry, item, beforeAdmission, attachment, queueIfBusy);
    }

    public Task EnqueueAsync(
        string sessionId,
        QueueItem item,
        QueueDelivery delivery = QueueDelivery.Now
    ) =>
        EnqueueCoreAsync(
            sessionId,
            item,
            (entry, admitted) => entry.SaveLane.AdmitAsync(admitted, SaveKind.BestEffort),
            delivery: delivery
        );

    internal Task EnqueueCheckedAsync(
        string sessionId,
        QueueItem item,
        Action beforeAdmission,
        QueueDelivery delivery = QueueDelivery.Now
    ) =>
        EnqueueCoreAsync(
            sessionId,
            item,
            (entry, admitted) =>
                entry.SaveLane.AdmitAsync(admitted, SaveKind.BestEffort, beforeAdmission),
            delivery: delivery
        );

    internal Task<bool> EnqueueWebSendAsync(
        string sessionId, QueueItem item, WebSend send, Action? check, QueueDelivery delivery
    ) => EnqueueCoreAsync(sessionId, item,
        (entry, admitted) => entry.SaveLane.AdmitWebSendAsync(admitted, send, check), delivery: delivery);

    /// <summary>A copy of a user's message from another Session; repeats of <paramref name="receipt"/> do nothing.</summary>
    internal async Task EnqueueNotifiedAsync(string sessionId, QueueItem item, string receipt, Action beforeAdmission)
    {
        try
        {
            await EnqueueCoreAsync(sessionId, item,
                (entry, admitted) => entry.SaveLane.AdmitNotifiedAsync(admitted, receipt, beforeAdmission));
        }
        catch (AuthorityCommittedException error)
        {
            var entry = registry.GetRequired(sessionId);
            entry.RecordBestEffortFailure(error);
            TriggerIfRunnable(sessionId, entry);
        }
    }

    internal Task EnqueueExternalAsync(string sessionId, QueueItem item, Action beforeAdmission) =>
        EnqueueCoreAsync(
            sessionId,
            item,
            (entry, admitted) =>
                entry.SaveLane.AdmitAsync(admitted, SaveKind.Strict, beforeAdmission)
        );

    internal Task EnqueuePolledInputAsync(string sessionId, QueueItem item, string? receipt, Action beforeAdmission) =>
        EnqueueCoreAsync(sessionId, item, (entry, admitted) => entry.SaveLane.AdmitPolledInputAsync(admitted, receipt, beforeAdmission));

    internal Task EnqueueTimerAsync(string sessionId, QueueItem item) =>
        EnqueueCoreAsync(
            sessionId,
            item,
            (entry, admitted) => entry.SaveLane.AdmitTimerAsync(admitted)
        );

    /// <summary>
    /// Strict external admission. Returns false when the delivery receipt was already accepted.
    /// A non-waking delivery comes only from administrator configuration and waits for the
    /// Session's next turn.
    /// </summary>
    internal Task<bool> EnqueueWebhookAsync(
        string sessionId,
        QueueItem item,
        string? receipt,
        Action beforeAdmission,
        bool wake = true,
        Func<IReadOnlyList<QueueItem>, QueueItem, QueueItem?>? shape = null
    ) =>
        EnqueueCoreAsync(
            sessionId,
            item,
            (entry, admitted) =>
                entry.SaveLane.AdmitWebhookAsync(admitted, receipt, beforeAdmission, shape),
            wake
        );

    private async Task<bool> EnqueueCoreAsync(
        string sessionId,
        QueueItem item,
        Func<SessionEntry, QueueItem, Task<bool>> admit,
        bool trigger = true,
        QueueDelivery delivery = QueueDelivery.Now
    )
    {
        EnsureSupported(item);
        // Model/channel callers cannot smuggle the trusted passive marker through ingress; only
        // the typed delivery argument selects no-wake or held input.
        item = WithDelivery(item, delivery, trigger);
        var entry = registry.GetRequired(sessionId);
        var admitted = await admit(entry, item).ConfigureAwait(false);
        if (admitted) TriggerIfRunnable(sessionId, entry);
        return admitted;
    }

    private void TriggerIfRunnable(string sessionId, SessionEntry entry)
    {
        if (!entry.WithState(state => state.Busy || state.Stopping) && registry.HasRunnableWork(entry))
            registry.Trigger(sessionId);
    }

    /// <summary>
    /// The queue shape of a delivery mode. A when-idle item starts held; admission delivers it at
    /// once when the Session is idle (<see cref="SessionSaveLane"/>).
    /// </summary>
    internal static QueueItem WithDelivery(QueueItem item, QueueDelivery delivery, bool trigger = true) =>
        item with
        {
            Trigger = trigger && delivery == QueueDelivery.Now,
            Delivery = delivery,
            AdmittedDuringRequest = null,
        };

    internal static void EnsureSupportedForRunner(QueueItem item) => EnsureSupported(item);

    private static void EnsureSupported(QueueItem item)
    {
        if (item.Type is QueueItemType.CompactCommit)
            throw new UnsupportedSessionTurnException("compact");
        if (item.Type is QueueItemType.Tools)
            throw new UnsupportedSessionTurnException("tools");
        if (item.Type is QueueItemType.Retry)
            throw new UnsupportedSessionTurnException("retry");
        if (item.Type is QueueItemType.Wait)
            throw new UnsupportedSessionTurnException("waits");
        if (item.Type is QueueItemType.Managed)
            throw new UnsupportedSessionTurnException("managed state");
        if (item.Type is QueueItemType.Channel)
            throw new UnsupportedSessionTurnException("channel delivery");
    }
}
