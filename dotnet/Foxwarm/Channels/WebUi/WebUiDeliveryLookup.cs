using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

/// <summary>
/// Finds the message one automatic delivery became, by the identifying attribute Foxwarm put
/// on its wrapper: a timer's <c>firedAt</c>, a webhook's <c>deliveryId</c> or a ToolScript
/// <c>runId</c>.
/// </summary>
internal static class WebUiDeliveryLookup
{
    private const int Batch = 512;

    internal static readonly string[] Attributes = ["firedAt", "deliveryId", "runId"];

    /// <summary>Newest match's sequence. The walk stops at rows recorded before <paramref name="since"/>.</summary>
    internal static long? Find(
        IArchiveSession archive,
        string attribute,
        string value,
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
                        && tag.Attributes.GetValueOrDefault(attribute) == value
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
