using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal static class DeferredQueueInput
{
    private const string Hint =
        "Queued input: this message or event may predate the preceding outputs. Its position here reflects when it was processed, not necessarily when it was sent or occurred.";

    private const string NoWakeHint =
        "Sent without waking this Session, so it may predate the preceding outputs.";

    private const string WhenIdleHint =
        "Held until this Session had finished its preceding work, so it was sent earlier.";

    internal static void Mark(IEnumerable<QueueItem> items)
    {
        foreach (var item in items)
            if (
                item.Type != QueueItemType.CompactCommit
                && (item.Message is null || SessionWait.Text(item.Message["role"]) == "user")
                && item.Message?["modelVisible"]?.ToJsonText() != "false"
            )
                item.QueuedInput = true;
    }

    /// <summary>
    /// Adds the queued-input hint to the opening source wrapper and records the delivery mode for
    /// presentation. No-wake input read by the request that followed its arrival keeps the ordinary
    /// hint; a when-idle item here was held, because input admitted to an idle Session is ordinary.
    /// </summary>
    internal static JsonObject Message(
        QueueItem item,
        JsonObject message,
        object? requestToken = null
    )
    {
        if (
            SessionWait.Text(message["role"]) != "user"
            || message["modelVisible"]?.ToJsonText() == "false"
            || message["parts"] is not JsonArray parts
        )
            return message;
        StampDelivery(item, message);
        var hint = item.Delivery switch
        {
            QueueDelivery.WhenIdle => WhenIdleHint,
            QueueDelivery.NoWake
                when item.AdmittedDuringRequest is null
                    || !ReferenceEquals(item.AdmittedDuringRequest, requestToken) => NoWakeHint,
            _ => item.QueuedInput ? Hint : null,
        };
        if (hint is not null)
            InputWrapperMetadata.SetAttribute(parts, "queueInputHint", hint);
        return message;
    }

    /// <summary>Records the delivery mode for presentation.</summary>
    internal static void StampDelivery(QueueItem item, JsonObject message)
    {
        if (SessionQueueJson.DeliveryName(item.Delivery) is not { } delivery)
            return;
        if (message["__meta"] is not JsonObject meta)
            message["__meta"] = meta = new JsonObject();
        meta["delivery"] = delivery;
    }
}
