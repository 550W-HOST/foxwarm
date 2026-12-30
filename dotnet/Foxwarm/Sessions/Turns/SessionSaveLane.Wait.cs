using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

public sealed partial class SessionSaveLane
{
    internal Task<bool> AdmitTimerAsync(QueueItem item) =>
        AdmitWithReceiptAsync(item, null, SaveKind.BestEffort);

    // Each durable receipt kind keeps its own bounded window, so a burst of one kind
    // cannot evict receipts another protocol's retries depend on.
    private sealed record ReceiptSlot(string Key, int Limit);

    private static readonly ReceiptSlot ExternalEventReceipts = new("acceptedExternalEventIds", 32);
    private static readonly ReceiptSlot ChannelReceipts = new("acceptedChannelEventIds", 256);
    internal const string WebhookReceiptKey = "acceptedWebhookDeliveryIds";
    private static readonly ReceiptSlot WebhookReceipts = new(WebhookReceiptKey, 64);

    // Created eagerly and never resized, so concurrent admissions only read this map.
    private readonly Dictionary<string, HashSet<string>> uncertainReceipts = new(
        StringComparer.Ordinal
    )
    {
        [ExternalEventReceipts.Key] = new(StringComparer.Ordinal),
        [ChannelReceipts.Key] = new(StringComparer.Ordinal),
        [WebhookReceipts.Key] = new(StringComparer.Ordinal),
        [NotifyReceipts.Key] = new(StringComparer.Ordinal),
    };

    /// <summary>Strict external admission; a repeated delivery receipt returns false without queueing.</summary>
    /// <summary>
    /// <paramref name="shape"/> sees the current queue under the admission gate and returns the
    /// item to admit, a replacement, or null to admit nothing; it runs after the duplicate check.
    /// A replacement keeps the admitted item's wake marker, which ingress owns.
    /// </summary>
    internal Task<bool> AdmitWebhookAsync(
        QueueItem item,
        string? receipt,
        Action beforeAdmission,
        Func<IReadOnlyList<QueueItem>, QueueItem, QueueItem?>? shape = null
    ) =>
        AdmitWithReceiptAsync(
            item,
            receipt,
            SaveKind.Strict,
            beforeAdmission,
            WebhookReceipts,
            shape
        );

    private async Task CommitWaitSnapshotAsync(SessionSnapshot staged, Action? beforeCommit = null)
    {
        staged = await PrepareGoalOnlyAsync(staged).ConfigureAwait(false);
        beforeCommit?.Invoke();
        try
        {
            await store.CommitAsync(staged, SaveKind.Strict);
        }
        catch (AuthorityCommittedException)
        {
            PublishGoalOnly(staged);
            throw;
        }
        PublishGoalOnly(staged);
    }

    internal Task<bool> AdmitPolledInputAsync(QueueItem item, string? receipt, Action beforeAdmission) =>
        AdmitWithReceiptAsync(item, receipt, SaveKind.Strict, beforeAdmission: beforeAdmission, receiptSlot: ChannelReceipts);

    // All wait/queue mutations share the existing ordered save lane. Stop retains its immediate state/CTS path.
    internal Task<bool> AdmitAsync(
        QueueItem item,
        SaveKind kind,
        Action? beforeAdmission = null,
        StrongBox<bool>? deliveredNow = null
    ) =>
        AdmitWithReceiptAsync(
            item,
            null,
            kind,
            beforeAdmission: beforeAdmission,
            deliveredNow: deliveredNow
        );

    // A Session that is neither running nor waiting is idle for when-idle input.
    internal static bool IdleForHeldInput(SessionState state, JsonObject meta) =>
        !state.Busy && !state.Stopping && SessionWait.Current(meta) is null;

    /// <summary>
    /// Applies the delivery mode under the admission gate: when-idle input to an idle Session
    /// becomes ordinary input, and no-wake input to a running Session records the request in
    /// flight so canonical append can tell whether the next request read it.
    /// </summary>
    internal static QueueItem ShapeDelivery(
        SessionState state,
        JsonObject meta,
        QueueItem item,
        StrongBox<bool>? deliveredNow
    )
    {
        if (item.Held && IdleForHeldInput(state, meta))
        {
            if (deliveredNow is not null)
                deliveredNow.Value = true;
            return item with { Trigger = true, Delivery = QueueDelivery.Now };
        }
        if (item.Delivery == QueueDelivery.NoWake)
            return item with { AdmittedDuringRequest = state.Busy ? state.RequestToken : null };
        return item;
    }

    /// <summary>
    /// Releases held when-idle input as ordinary input. Callers decide that the Session is about
    /// to go idle; nothing is released while a wait is declared.
    /// </summary>
    internal static int ReleaseHeld(List<QueueItem> queue, JsonObject meta)
    {
        if (SessionWait.Current(meta) is not null)
            return 0;
        var released = 0;
        for (var index = 0; index < queue.Count; index++)
            if (queue[index].Held)
            {
                queue[index] = queue[index] with { Trigger = true };
                released++;
            }
        return released;
    }

    /// <summary>Persists the release of held when-idle input; false when nothing was held.</summary>
    internal async Task<bool> ReleaseHeldAsync()
    {
        var released = await MutateWaitAsync(
                (meta, queue, stopping) =>
                    !stopping && ReleaseHeld(queue, meta) > 0 ? "released" : null
            )
            .ConfigureAwait(false);
        return released is not null;
    }

    private async Task<bool> AdmitWithReceiptAsync(
        QueueItem item,
        string? receipt,
        SaveKind kind = SaveKind.Strict,
        Action? beforeAdmission = null,
        ReceiptSlot? receiptSlot = null,
        Func<IReadOnlyList<QueueItem>, QueueItem, QueueItem?>? shape = null,
        StrongBox<bool>? deliveredNow = null,
        WebSend? webSend = null
    )
    {
        var slot = receiptSlot ?? ExternalEventReceipts;
        var uncertainExternalReceipts = uncertainReceipts[slot.Key];
        using var input = entry.InputAdmission?.Invoke();
        using var accepted = entry.AdmitMutation();
        var admitted = false;
        var declined = false;
        await EnqueueOperationAsync(async () =>
        {
            using var admission = entry.AdmitMutation();
            if (webSend is not null)
            {
                beforeAdmission?.Invoke();
                var prior = entry.WithState(state => webSend.Read(state.Meta));
                if (prior == 0)
                    return;
                if (prior >= webSend.Attempt)
                    throw new WebSendConflict("attempt_closed");
            }
            item = RedactQueueItem(item);
            if (store is ISessionAuthority persistent)
            {
                item = item.CloneItem();
                if (item.Message is not null)
                    await persistent.Images.ExternalizeMessageAsync(item.Message);
                if (item.Parts is not null)
                {
                    var wrapper = new JsonObject
                    {
                        ["parts"] = new JsonArray(
                            item.Parts.Select(part => (JsonNode)part.DeepClone()).ToArray()
                        ),
                    };
                    await persistent.Images.ExternalizeMessageAsync(wrapper);
                    item = item with
                    {
                        Parts = wrapper["parts"]!
                            .AsArray()
                            .OfType<JsonObject>()
                            .Select(part => (JsonObject)part.DeepClone())
                            .ToArray(),
                    };
                }
            }
            var prepared = entry.WithState(state =>
            {
                var snapshot = state.Snapshot();
                var meta = (JsonObject)snapshot.Meta.DeepClone();
                webSend?.Stage(meta, 0);
                if (receipt is not null)
                {
                    var prior = SessionWait.Strings(meta[slot.Key]);
                    if (prior.Contains(receipt, StringComparer.Ordinal))
                        return (
                            Snapshot: (SessionSnapshot?)null,
                            Items: (IReadOnlyList<QueueItem>)[]
                        );
                    meta[slot.Key] = new JsonArray(
                        prior
                            .Append(receipt)
                            .TakeLast(slot.Limit)
                            .Select(value => (JsonNode?)JsonValue.Create(value))
                            .ToArray()
                    );
                }
                if (shape is not null)
                {
                    if (shape(snapshot.Queue, item) is not { } shaped)
                    {
                        declined = true;
                        return (
                            Snapshot: (SessionSnapshot?)null,
                            Items: (IReadOnlyList<QueueItem>)[]
                        );
                    }
                    item = shaped with { Trigger = item.Trigger };
                }
                if (item.Candidate is { } candidate)
                {
                    if (ReserveForScript(meta, item with { Candidate = null }, candidate) is not { } routed)
                        return (Snapshot: (SessionSnapshot?)null, Items: (IReadOnlyList<QueueItem>)[]);
                    item = routed;
                }
                item = ShapeDelivery(state, meta, item, deliveredNow);
                // Question answers resolve in the same staged meta as the wait they release.
                item = SessionQuestions.ApplyAdmission(meta, item);
                var items = SessionWait.Apply(meta, item, state.Clock.Zone);
                if (items.Count == 0 && JsonNode.DeepEquals(meta, snapshot.Meta))
                    return (Snapshot: (SessionSnapshot?)null, Items: items);
                return (
                    Snapshot: (SessionSnapshot?)(
                        snapshot with
                        {
                            Meta = meta,
                            Queue = snapshot.Queue.Concat(items).ToArray(),
                        }
                    ),
                    Items: items
                );
            });
            if (prepared.Snapshot is null)
            {
                // A prior committed-but-unsynced receipt needs strict durability, not a second queue insertion.
                if (!declined && receipt is not null && uncertainExternalReceipts.Contains(receipt))
                {
                    await CommitWaitSnapshotAsync(entry.SnapshotForPersistence(),
                        slot == ChannelReceipts ? beforeAdmission : null);
                    uncertainExternalReceipts.Remove(receipt);
                    // The failed attempt published the input, but never returned to ingress
                    // to schedule its turn. Confirmed retries owe exactly one trigger check.
                    if (slot == ChannelReceipts) admitted = true;
                }
                return;
            }
            void Publish(SessionState state)
            {
                PublishMeta(state.Meta, prepared.Snapshot.Meta);
                if (webSend is not null)
                    state.Meta[WebSend.Receipts] = prepared.Snapshot.Meta[WebSend.Receipts]!.DeepClone();
                if (prepared.Items.Any(FastThreadRun.ImmediateInput))
                    state.HumanInputVersion++;
                // A turn that went idle while this strict save ran released only the input it saw.
                state.Queue.AddRange(
                    prepared.Items.Select(item =>
                        item.Held && IdleForHeldInput(state, state.Meta)
                            ? Delivered(item)
                            : item.CloneItem()
                    )
                );
                admitted = true;
            }
            QueueItem Delivered(QueueItem item)
            {
                if (deliveredNow is not null)
                    deliveredNow.Value = true;
                return item.CloneItem() with { Trigger = true, Delivery = QueueDelivery.Now };
            }
            if (kind == SaveKind.BestEffort)
            {
                beforeAdmission?.Invoke();
                entry.WithState(Publish); // Ordinary input stays hot even when its save attempt fails.
                SessionSnapshot? persisted = null;
                try
                {
                    persisted = await PrepareGoalOnlyAsync(entry.SnapshotForPersistence())
                        .ConfigureAwait(false);
                    await store.CommitAsync(persisted, kind);
                    PublishGoalOnly(persisted);
                }
                catch (AuthorityCommittedException error)
                {
                    if (persisted is not null)
                        PublishGoalOnly(persisted);
                    entry.RecordBestEffortFailure(error);
                }
                catch (Exception error)
                {
                    entry.RecordBestEffortFailure(error);
                }
            }
            else
            {
                try
                {
                    await CommitWaitSnapshotAsync(prepared.Snapshot, beforeAdmission);
                }
                catch (AuthorityCommittedException error) when (webSend is not null)
                {
                    // The input and its receipt are already authoritative. Publish and wake once.
                    entry.RecordBestEffortFailure(error);
                }
                catch (AuthorityCommittedException)
                {
                    if (receipt is not null)
                    {
                        uncertainExternalReceipts.Add(receipt);
                        var durableReceipts = SessionWait.Strings(prepared.Snapshot.Meta[slot.Key]);
                        uncertainExternalReceipts.RemoveWhere(value =>
                            !durableReceipts.Contains(value, StringComparer.Ordinal)
                        );
                    }
                    entry.WithState(Publish);
                    entry.InvokeQueuedCommitted(entry.Snapshot());
                    throw;
                }
                entry.WithState(Publish);
                if (receipt is not null)
                    uncertainExternalReceipts.Remove(receipt);
            }
            var retained = SessionWait.Strings(entry.Snapshot().Meta[slot.Key]);
            uncertainExternalReceipts.RemoveWhere(value =>
                !retained.Contains(value, StringComparer.Ordinal)
            );
            entry.InvokeQueuedCommitted(entry.Snapshot());
        });
        return admitted;
    }

    // Known secrets are masked before queued input reaches hot state or the Session file.
    private QueueItem RedactQueueItem(QueueItem item)
    {
        // Masked as written, then shortened: a secret cut in two would no longer be recognized.
        if (item.Purpose is { } purpose)
            item = item with
            {
                Purpose = Foxwarm.Tools.ToolActivity.SingleLine(
                    SessionWait.Text(
                        entry.State.RedactForHistory(
                            new JsonObject { ["parts"] = new JsonArray(new JsonObject { ["text"] = purpose }) },
                            "input"
                        )["parts"]![0]!["text"]
                    )!
                ),
            };
        if (entry.State.HistoryRedaction is null)
            return item;
        var message = item.Message is null
            ? null
            : entry.State.RedactForHistory(item.Message, "input");
        IReadOnlyList<JsonObject>? parts = item.Parts;
        if (parts is not null)
        {
            var wrapper = new JsonObject
            {
                ["parts"] = new JsonArray(parts.Select(part => part.DeepClone()).ToArray()),
            };
            var redacted = entry.State.RedactForHistory(wrapper, "input");
            if (!ReferenceEquals(redacted, wrapper))
                parts = redacted["parts"]!
                    .AsArray()
                    .OfType<JsonObject>()
                    .Select(part => (JsonObject)part.DeepClone())
                    .ToArray();
        }
        // Open fields carry structured question answers into the question record.
        var fields = item.OpenFields is null
            ? null
            : entry.State.RedactForHistory(item.OpenFields, "input");
        if (
            ReferenceEquals(message, item.Message)
            && ReferenceEquals(parts, item.Parts)
            && ReferenceEquals(fields, item.OpenFields)
        )
            return item;
        return item with { Message = message, Parts = parts, OpenFields = fields };
    }

    internal Task<bool> CommitRemoteExecCompletionAsync(
        string execId,
        string message,
        string eventId,
        JsonArray? sessionMessages = null,
        string? purpose = null
    )
    {
        var fields = new JsonObject { ["execId"] = execId, ["externalEventId"] = eventId };
        if (sessionMessages is { Count: > 0 })
            fields["sessionMessages"] = sessionMessages.DeepClone();
        return AdmitWithReceiptAsync(
            new QueueItem(
                QueueItemType.Background,
                [new JsonObject { ["system"] = message }],
                OpenFields: fields
            )
            {
                Purpose = purpose,
            },
            eventId
        );
    }

    internal async Task<string?> StartWaitAsync(JsonObject declaration)
    {
        using var admission = entry.AdmitMutation();
        var viewers = SessionTurnResult.Viewers(entry.TurnInputs);
        return await MutateQueueAsync(
            (state, meta, queue) =>
            {
                if (state.Stopping)
                    return null;
                if (
                    SessionWait.Current(meta)?["waitAll"]?["deferredQueue"] is JsonArray
                    {
                        Count: > 0
                    }
                )
                    throw new InvalidOperationException(
                        "Cannot replace a wait with deferred messages."
                    );
                var wait = (JsonObject)declaration.DeepClone();
                meta["wait"] = wait;
                SessionTurnResult.Remember(meta, viewers);
                // Fast replies/events were admitted while tools ran; apply exactly the same transition now.
                var existing = queue.ToArray();
                var zone = entry.State.Clock.Zone;
                queue.Clear();
                foreach (var item in existing)
                    queue.AddRange(
                        SessionWait.Apply(
                            meta,
                            SessionQuestions.ApplyAdmission(meta, item, structured: false),
                            zone
                        )
                    );
                return SessionWait.Text(wait["id"]);
            },
            afterPublish: state =>
            {
                if (!state.Stopping) SessionTurnResult.Remember(state.Meta, viewers);
            }
        );
    }

    internal Task<string?> ClearWaitAsync(string? expectedId = null, bool flushDeferred = true) =>
        MutateWaitAsync(
            (meta, queue, _) =>
            {
                var wait = SessionWait.Current(meta);
                if (
                    wait is null
                    || expectedId is not null && SessionWait.Text(wait["id"]) != expectedId
                )
                    return null;
                if (flushDeferred && wait["waitAll"]?["deferredQueue"] is JsonArray deferred)
                    queue.InsertRange(
                        0,
                        deferred.Select(row => SessionQueueJson.FromJson(row!.AsObject()))
                    );
                meta.Remove("wait");
                return SessionWait.Text(wait["id"]);
            }
        );

    // Copies and detached ToolScript runs end with the process that ran them.
    internal static bool LostAfterRestart(string id) =>
        id.StartsWith("transfer_", StringComparison.Ordinal)
        || id.StartsWith("tsr_", StringComparison.Ordinal);

    internal Task<string?> ClearLostBackgroundWaitsAsync() =>
        MutateWaitAsync(
            (meta, queue, _) =>
            {
                var wait = SessionWait.Current(meta);
                var ids = SessionWait.Strings(wait?["waitExecIds"]);
                var queued = queue
                    .Select(item => SessionWait.Text(item.OpenFields?["execId"]))
                    .OfType<string>()
                    .ToHashSet(StringComparer.Ordinal);
                var retained = ids.Where(id => !LostAfterRestart(id) || queued.Contains(id) || meta[Listeners]?[id] is not null)
                    .ToArray();
                if (wait is null || retained.Length == ids.Length)
                    return null;
                if (retained.Length > 0)
                    wait["waitExecIds"] = new JsonArray(
                        retained.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
                    );
                else
                {
                    wait.Remove("waitExecIds");
                    if (
                        wait["waitAll"] is null
                        && wait["waitAnySessions"] is null
                        && wait["waitQuestionIds"] is null
                        && wait["waitForInput"] is null
                    )
                        meta.Remove("wait");
                }
                return SessionWait.Text(wait["id"]);
            }
        );

    /// <summary>
    /// Changes the delivery of a user's queued message in place, or removes it (null delivery).
    /// Sending it now applies the same wait and question transition as new user input; the
    /// replaced or removed item is withdrawn from any drain that already selected it.
    /// </summary>
    internal async Task<QueuedInputChange> ChangeQueuedInputAsync(
        string clientMessageId,
        QueueDelivery? delivery,
        Func<System.Text.Json.Nodes.JsonObject, bool>? owns = null
    )
    {
        using var admission = entry.AdmitMutation();
        QueueItem? original = null;
        QueueItem? replacement = null;
        var result = await MutateQueueAsync(
                (state, meta, queue) =>
                {
                    var index = queue.FindIndex(item =>
                        item.Type == QueueItemType.User && item.ClientMessageId == clientMessageId
                        && (owns is null || item.OpenFields?[InputSender.Field] is JsonObject sender && owns(sender))
                    );
                    if (index < 0)
                        return nameof(QueuedInputChange.Missing);
                    original = queue[index];
                    if (original.SentToModel)
                        return nameof(QueuedInputChange.Dispatched);
                    if (delivery is not { } requested)
                    {
                        queue.RemoveAt(index);
                        return nameof(QueuedInputChange.Changed);
                    }
                    var current =
                        original.Held ? QueueDelivery.WhenIdle
                        : original.Delivery == QueueDelivery.NoWake ? QueueDelivery.NoWake
                        : QueueDelivery.Now;
                    if (current == requested)
                        return nameof(QueuedInputChange.Unchanged);
                    var item = SessionIngress.WithDelivery(original.CloneItem(), requested) with
                    {
                        QueuedInput = original.QueuedInput,
                        UserReplacement = true,
                    };
                    item = ShapeDelivery(state, meta, item, null);
                    IReadOnlyList<QueueItem> items = [item];
                    if (item.Trigger)
                    {
                        item = SessionQuestions.ApplyAdmission(meta, item);
                        items = SessionWait
                            .Apply(meta, item, state.Clock.Zone)
                            .Select(entry => entry with { UserReplacement = true })
                            .ToArray();
                    }
                    replacement = items.FirstOrDefault(entry =>
                        entry.ClientMessageId == clientMessageId
                    );
                    queue.RemoveAt(index);
                    queue.InsertRange(index, items);
                    return nameof(QueuedInputChange.Changed);
                },
                state =>
                {
                    if (original is not null)
                        original.Withdrawn = true;
                    if (replacement is not null && FastThreadRun.ImmediateInput(replacement))
                        state.HumanInputVersion++;
                    // A turn that went idle while the save ran released only what it saw.
                    if (replacement is { Held: true } && IdleForHeldInput(state, state.Meta))
                    {
                        var index = state.Queue.IndexOf(replacement);
                        if (index >= 0)
                            state.Queue[index] = replacement with
                            {
                                Trigger = true,
                                Delivery = QueueDelivery.Now,
                            };
                    }
                },
                change => change == nameof(QueuedInputChange.Changed)
            )
            .ConfigureAwait(false);
        return Enum.Parse<QueuedInputChange>(result ?? nameof(QueuedInputChange.Missing));
    }

    // The same lane orders withdrawals with steering sends and canonical input commits.
    // A drain may already have selected an item, so mark it withdrawn only on publication.
    internal async Task WithdrawForegroundAsync(
        HashSet<ForegroundInput> inputs,
        Action<SessionState, bool>? settled = null
    )
    {
        using var admission = entry.AdmitMutation();
        var removed = new List<QueueItem>();
        await MutateQueueAsync(
            (state, _, queue) =>
            {
                queue.RemoveAll(item =>
                {
                    if (item.SentToModel || item.ForegroundInput is not { } input || !inputs.Contains(input))
                        return false;
                    removed.Add(item);
                    return true;
                });
                if (removed.Count == 0)
                {
                    settled?.Invoke(state, false);
                    return null;
                }
                return "withdrawn";
            },
            state =>
            {
                foreach (var item in removed)
                    item.Withdrawn = true;
                settled?.Invoke(state, true);
            }
        ).ConfigureAwait(false);
    }

    // Question records share the strict wait/queue lane so ask, answer and close stay ordered.
    // Records hold model-written questions and notes, so they are masked like history.
    internal Task<string?> MutateQuestionsAsync(Func<JsonObject, string?> mutate) =>
        MutateWaitAsync((meta, _, _) => mutate(meta), maskQuestions: true);

    private Task<string?> MutateWaitAsync(
        Func<JsonObject, List<QueueItem>, bool, string?> mutate,
        bool maskQuestions = false
    ) =>
        MutateQueueAsync(
            (state, meta, queue) => mutate(meta, queue, state.Stopping),
            maskQuestions: maskQuestions
        );

    /// <summary>
    /// Mutates staged wait metadata and the queue under the state gate (reading, not changing,
    /// the live state), commits strictly and publishes. <paramref name="commit"/> decides whether
    /// a non-null result is saved; by default every non-null result is.
    /// </summary>
    private async Task<string?> MutateQueueAsync(
        Func<SessionState, JsonObject, List<QueueItem>, string?> mutate,
        Action<SessionState>? afterPublish = null,
        Func<string, bool>? commit = null,
        bool maskQuestions = false
    )
    {
        string? result = null;
        await EnqueueOperationAsync(async () =>
        {
            var prepared = entry.WithState(state =>
            {
                var snapshot = state.Snapshot();
                var meta = (JsonObject)snapshot.Meta.DeepClone();
                var queue = state.Queue.ToList();
                result = mutate(state, meta, queue);
                return (
                    Snapshot: snapshot with
                    {
                        Meta = meta,
                        Queue = queue.Select(item => item.CloneItem()).ToArray(),
                    },
                    Queue: queue
                );
            });
            if (result is null || commit?.Invoke(result) == false)
                return;
            var staged = prepared.Snapshot;
            if (maskQuestions && staged.Meta["questions"] is JsonObject questions)
            {
                var masked = entry.State.RedactForHistory(questions, "history");
                if (!ReferenceEquals(masked, questions))
                {
                    var meta = (JsonObject)staged.Meta.DeepClone();
                    meta["questions"] = masked.DeepClone();
                    staged = staged with { Meta = meta };
                }
            }
            void Publish(SessionState state)
            {
                PublishMeta(state.Meta, staged.Meta);
                state.Queue.Clear();
                state.Queue.AddRange(prepared.Queue);
                afterPublish?.Invoke(state);
            }
            try
            {
                await CommitWaitSnapshotAsync(staged);
            }
            catch (AuthorityCommittedException)
            {
                entry.WithState(Publish);
                entry.InvokeQueuedCommitted(entry.Snapshot());
                throw;
            }
            entry.WithState(Publish);
            entry.InvokeQueuedCommitted(entry.Snapshot());
        });
        return result;
    }

    private static void PublishMeta(JsonObject target, JsonObject source)
    {
        foreach (
            var key in new[] { "wait", ExternalEventReceipts.Key, WebhookReceipts.Key, ChannelReceipts.Key, NotifyReceipts.Key, "questions", Listeners }
        )
        {
            if (source.TryGetPropertyValue(key, out var value))
                target[key] = value?.DeepClone();
            else
                target.Remove(key);
        }
    }
}
