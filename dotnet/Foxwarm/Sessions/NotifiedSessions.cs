using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

/// <summary>A Session ticked in the composer that this message can't go to; nothing was sent.</summary>
internal sealed class NotifyUnavailableException(string session, string reason)
    : InvalidOperationException($"The message can't be sent to Session `{session}` ({reason}).")
{
    internal string Session { get; } = session;
    internal string Reason { get; } = reason;
}

/// <summary>
/// The Sessions a WebUI message also goes to. The choice travels in the queued item; the save that
/// writes the message to history moves it into <c>meta.notifyDeliveries</c>, so a withdrawn message
/// leaves nothing and a restart resumes what is left. Text in the message never sets it.
/// </summary>
internal static class NotifiedSessions
{
    /// <summary>Queued choice: a random delivery ID, the Session IDs and stored attachment paths.</summary>
    internal const string Field = "notify";
    internal const string Pending = "notifyDeliveries";
    /// <summary>On the sent message: the Sessions it also went to.</summary>
    internal const string Targets = "notifiedSessions";
    /// <summary>On the copy: the Session and message it came from.</summary>
    internal const string Source = "notifiedBy";

    internal const string SourceNote =
        "This message was also delivered to the Sessions marked notify. Some or all of it may be meant for them, not you.";

    internal static string TargetNote(string sessionId, long seq) =>
        $"The user mentioned you in Session {sessionId} at msg#{seq}. Read it with ctl history recall.";

    internal static JsonArray Ids(IEnumerable<string> ids) =>
        new(ids.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray());

    internal static JsonObject Choice(IEnumerable<string> sessions, IEnumerable<string> files) =>
        new()
        {
            ["id"] = Guid.NewGuid().ToString("N"),
            ["sessions"] = Ids(sessions),
            ["files"] = Ids(files),
        };

    /// <summary>What the browser needs to tell a copy still on its way from one that arrived.</summary>
    internal static JsonArray? Undelivered(JsonObject meta) =>
        meta[Pending] is JsonArray { Count: > 0 } pending
            ? new(pending.OfType<JsonObject>().Select(row => (JsonNode?)new JsonObject
            {
                ["seq"] = row["seq"]?.DeepClone(),
                ["sessions"] = row["sessions"]?.DeepClone(),
            }).ToArray())
            : null;

    internal static int Count(JsonObject meta) => (meta[Pending] as JsonArray)?.Count ?? 0;

    /// <summary>Adds the deliveries of the items this append commits, whose rows start at <paramref name="seq"/>.</summary>
    internal static bool Stage(JsonObject meta, IReadOnlyList<QueueItem> items, long seq)
    {
        var staged = false;
        foreach (var item in items)
        {
            if (item.Type == QueueItemType.CompactCommit || item.Message is null && item.Parts is not { Count: > 0 })
                continue;
            if (item.OpenFields?[Field] is JsonObject choice && item.Parts is { } parts)
            {
                var row = (JsonObject)choice.DeepClone();
                row["seq"] = seq;
                row["parts"] = new JsonArray(SessionBoundary.ChannelBody(parts).ToArray<JsonNode?>());
                foreach (var key in new[] { InputSender.Field, "author" })
                    if (item.OpenFields[key] is JsonObject value)
                        row[key] = value.DeepClone();
                if (meta[Pending] is not JsonArray pending)
                    meta[Pending] = pending = new JsonArray();
                pending.Add((JsonNode)row);
                staged = true;
            }
            seq++;
        }
        return staged;
    }

    internal static void Settle(JsonObject meta, string id, string session)
    {
        if (meta[Pending] is not JsonArray pending
            || pending.OfType<JsonObject>().FirstOrDefault(row => SessionWait.Text(row["id"]) == id) is not { } row)
            return;
        var left = SessionWait.Strings(row["sessions"]).Where(value => value != session).ToArray();
        if (left.Length > 0)
            row["sessions"] = Ids(left);
        else
            pending.Remove(row);
        if (pending.Count == 0)
            meta.Remove(Pending);
    }
}
