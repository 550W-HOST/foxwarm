using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

/// <summary>
/// Finds the message one automatic delivery became, by the attributes Foxwarm put on its
/// wrapper: a timer's ID and <c>firedAt</c>, or a webhook's ID and <c>deliveryId</c>. Timers
/// can fire in the same millisecond, and services number their deliveries independently.
/// </summary>
internal static class WebUiDeliveryLookup
{
    private const int Batch = 512;

    internal static readonly string[][] Keys = [["timerId", "firedAt"], ["webhook", "deliveryId"]];

    /// <summary>Newest match's sequence. The walk stops at rows recorded before <paramref name="since"/>.</summary>
    internal static long? Find(
        IArchiveSession archive,
        IReadOnlyList<KeyValuePair<string, string>> attributes,
        double since,
        CancellationToken token
    )
    {
        var cursor = archive.EffectiveLastMessageSeq() ?? 0;
        while (cursor > 0)
        {
            token.ThrowIfCancellationRequested();
            var rows = archive.ReadEffectiveInputMessagesDescending(0, cursor, Batch);
            foreach (var row in rows)
            {
                if (row.Timestamp < since)
                    return null;
                foreach (var part in (row.Message["parts"] as JsonArray ?? []).OfType<JsonObject>())
                    if (
                        SessionWait.Text(part["system"]) is { } text
                        && ConversationActivity.ParseFoxwarmMetadataLine(text.TrimStart()) is { Closing: false } tag
                        && attributes.All(pair => tag.Attributes.GetValueOrDefault(pair.Key) == pair.Value)
                    )
                        return row.Seq;
            }
            if (rows.Count < Batch)
                return null;
            cursor = rows[^1].Seq - 1;
        }
        return null;
    }
}
