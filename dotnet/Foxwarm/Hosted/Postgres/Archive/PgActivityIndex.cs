using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Hosted.Postgres.Archive;

internal static class PgActivityIndex
{
    internal static readonly string Missing = $"""
        FROM archive_messages m WHERE m.role = 'tool' AND NOT EXISTS
            (SELECT 1 FROM archive_effects_metadata c WHERE c.session_id=m.session_id AND c.seq=m.seq AND c.projection_version>={ArchiveToolEffects.Version})
        """;

    internal static (bool NeedsRepair, int Indexed) RecordLive(PgTx tx, IReadOnlyList<ArchiveMessageRecord> messages)
    {
        if (!messages.Any(m => m.Role == "tool"))
            return (false, 0);
        tx.Execute("SAVEPOINT activity_live");
        var repair = false;
        var indexed = 0;
        try
        {
            foreach (var message in messages.Where(m => m.Role == "tool"))
            {
                // Historical-format calls need their issuing model and initiating input. Let
                // backfill do those reads after commit; never scan history on the save lane.
                if (ArchiveToolEffects.SelfContained(message.Message) != (true, true))
                    repair = true;
                else if (Project(tx, message, infer: false))
                    indexed++;
            }
        }
        catch (Exception error)
        {
            tx.Execute("ROLLBACK TO SAVEPOINT activity_live");
            repair = true;
            indexed = 0;
            Console.Error.WriteLine("Activity live indexing deferred: " + MainLog.SafeFailure(error));
        }
        tx.Execute("RELEASE SAVEPOINT activity_live");
        return (repair, indexed);
    }

    internal static bool Project(PgTx tx, ArchiveMessageRecord message, bool infer)
    {
        var id = message.SessionId;
        var seq = message.Seq;
        // Backfill replaces an older checkpoint and its derived rows under the source savepoint.
        if (infer)
            tx.Execute("DELETE FROM archive_effects_metadata WHERE session_id=$1 AND seq=$2 AND projection_version<$3", id, seq, ArchiveToolEffects.Version);
        if (tx.Execute("INSERT INTO archive_effects_metadata (session_id,seq,projection_version) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", id, seq, ArchiveToolEffects.Version) == 0)
            return false;
        JsonObject? anchor = null;
        ToolEffectInitiator? initiator = null;
        var contained = ArchiveToolEffects.SelfContained(message.Message);
        if (infer && !contained.Target && tx.Scalar(
                "SELECT message_json FROM archive_messages WHERE session_id=$1 AND seq<$2 AND role='model' ORDER BY seq DESC LIMIT 1", id, seq) is string json)
            anchor = JsonNode.Parse(json) as JsonObject;
        if (infer && !contained.Initiator)
        {
            using var command = tx.Command("SELECT seq,message_json FROM archive_messages WHERE session_id=$1 AND seq<$2 AND role='user' ORDER BY seq DESC", id, seq);
            using var reader = command.ExecuteReader();
            while (reader.Read() && initiator is null)
                if (JsonNode.Parse(reader.GetString(1)) is JsonObject input)
                    initiator = TurnInitiator.FromInput(reader.GetInt64(0), input);
        }
        // Archive JSON preserves escaped NULs; PostgreSQL text cannot store the decoded
        // character in an Activity preview. Change only presentation columns.
        static string? Preview(string? value) => value?.Replace('\0', '\uFFFD');
        foreach (var row in ArchiveToolEffects.FromToolMessage(id, message.Agent, seq, message.Timestamp, message.Message, anchor, initiator))
            tx.Execute(Insert, id, seq, row.Part, row.Sub, Preview(row.Agent), row.StartedAt, row.DurationMs,
                Preview(row.Origin), Preview(row.Tool), Preview(row.Source), Preview(row.Server), Preview(row.Node), Preview(row.Action), Preview(row.Outcome), Preview(row.ErrorType),
                Preview(row.Approval), Preview(row.Approver), Preview(row.Rules), Preview(row.Summary), row.InputSeq, Preview(row.InitiatorKind),
                Preview(row.InitiatorId), Preview(row.InitiatorFrom), Preview(row.RunId), Preview(row.Refs));
        return true;
    }

    private static readonly string Insert = $"INSERT INTO archive_tool_effects (session_id,seq,part,sub,{ArchiveToolEffects.Columns}) VALUES ({string.Join(',', Enumerable.Range(1, 25).Select(i => "$" + i))})";
}
