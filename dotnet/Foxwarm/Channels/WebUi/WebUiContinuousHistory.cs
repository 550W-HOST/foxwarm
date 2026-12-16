using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal static class WebUiContinuousHistory
{
    // Every ACP view pages one logical transcript: its submitted prefix in Archive followed
    // by the current rows (including any unsubmitted input and any edits to recent content).
    internal static JsonObject ReadAcp(
        IArchiveSession archive,
        SessionSnapshot snapshot,
        long? before,
        long? after
    )
    {
        var descending = after is null;
        var first = (after ?? 0) + 1;
        var last = Math.Min(snapshot.NextMessageSeq, before ?? snapshot.NextMessageSeq) - 1;
        var prefix = AcpHistory
            .Read(snapshot.AuthorityEnvelope)
            .Page(archive, first, last, descending)
            .Select(row => row.Message);
        var active = (descending ? snapshot.History.Reverse() : snapshot.History)
            .Where(row => row.Sequence >= first && row.Sequence <= last)
            .Select(row => row.ToJson());
        var page = (descending ? active.Concat(prefix) : prefix.Concat(active)).Take(101).ToList();
        var more = page.Count > 100;
        if (more)
            page.RemoveAt(100);
        if (descending)
            page.Reverse();
        var result = new JsonObject
        {
            ["latestSeq"] = snapshot.NextMessageSeq - 1,
            ["historyVersion"] = snapshot.HistoryVersion,
            ["messages"] = new JsonArray(page.Cast<JsonNode>().ToArray()),
            ["hasMore"] = more,
        };
        if (page.Count != 0)
        {
            result["firstSeq"] = page[0]["__meta"]!["seq"]!.DeepClone();
            result["lastSeq"] = page[^1]["__meta"]!["seq"]!.DeepClone();
        }
        return result;
    }

    // Snapshot bounds constrain display reads; Archive never supplies active authority.
    internal static JsonObject Read(
        IArchiveSession archive,
        long? before,
        long? after,
        long latest
    )
    {
        var descending = after is null;
        var first = after is long afterSeq ? afterSeq + 1 : (long?)null;
        var last = before is long beforeSeq ? Math.Min(latest, beforeSeq - 1) : latest;
        var records = archive.ReadEffectiveMessagesPage(first, last, 100, descending);
        var more =
            records.Count == 100
            && (
                descending
                    ? archive.ReadEffectiveMessagesPage(first, records[^1].Seq - 1, 1).Count > 0
                    : archive.ReadEffectiveMessagesPage(records[^1].Seq + 1, last, 1).Count > 0
            );
        if (descending)
            records = records.Reverse().ToArray();
        var messages = new JsonArray();
        foreach (var record in records)
        {
            var message = record.Message.DeepClone().AsObject();
            var meta = message["__meta"] as JsonObject ?? new JsonObject();
            meta["seq"] = record.Seq;
            if (meta["timestamp"] is null || SessionWait.Number(meta["timestamp"]) == 0)
                meta["timestamp"] = record.Timestamp;
            message["__meta"] = meta;
            messages.Add(message);
        }
        var result = new JsonObject
        {
            ["latestSeq"] = latest,
            ["messages"] = messages,
            ["hasMore"] = more,
        };
        if (records.Count > 0)
        {
            result["firstSeq"] = records[0].Seq;
            result["lastSeq"] = records[^1].Seq;
        }
        return result;
    }
}
