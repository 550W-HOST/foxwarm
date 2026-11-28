using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Hosted.Postgres.Archive;

internal static class PgActivityIndex
{
    internal const string Missing = """
        FROM archive_messages m WHERE m.role = 'tool' AND NOT EXISTS
            (SELECT 1 FROM archive_effects_metadata c WHERE c.session_id=m.session_id AND c.seq=m.seq)
        """;

    internal static bool RecordLive(PgTx tx, IReadOnlyList<ArchiveMessageRecord> messages)
    {
        if (!messages.Any(m => m.Role == "tool"))
            return true;
        tx.Execute("SAVEPOINT activity_live");
        var complete = true;
        try
        {
            foreach (var message in messages.Where(m => m.Role == "tool"))
            {
                // Historical-format calls need their issuing model and initiating input. Let
                // backfill do those reads after commit; never scan history on the save lane.
                if (ArchiveToolEffects.SelfContained(message.Message) != (true, true))
                    complete = false;
                else
                    Project(tx, message, infer: false);
            }
        }
        catch (Exception error)
        {
            tx.Execute("ROLLBACK TO SAVEPOINT activity_live");
            complete = false;
            Console.Error.WriteLine("Activity live indexing deferred: " + MainLog.SafeFailure(error));
        }
        tx.Execute("RELEASE SAVEPOINT activity_live");
        return complete;
    }

    internal static void Project(PgTx tx, ArchiveMessageRecord message, bool infer)
    {
        var id = message.SessionId;
        var seq = message.Seq;
        if (tx.Execute("INSERT INTO archive_effects_metadata (session_id,seq) VALUES ($1,$2) ON CONFLICT DO NOTHING", id, seq) == 0)
            return;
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
        foreach (var row in ArchiveToolEffects.FromToolMessage(id, message.Agent, seq, message.Timestamp, message.Message, anchor, initiator))
            tx.Execute(Insert, id, seq, row.Part, row.Sub, row.Agent, row.StartedAt, row.DurationMs,
                row.Origin, row.Tool, row.Source, row.Server, row.Node, row.Action, row.Outcome, row.ErrorType,
                row.Approval, row.Approver, row.Rules, row.Summary, row.InputSeq, row.InitiatorKind,
                row.InitiatorId, row.InitiatorFrom, row.RunId, row.Refs);
    }

    private static readonly string Insert = $"INSERT INTO archive_tool_effects (session_id,seq,part,sub,{ArchiveToolEffects.Columns}) VALUES ({string.Join(',', Enumerable.Range(1, 25).Select(i => "$" + i))})";
}
