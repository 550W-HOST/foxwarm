using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Hosted.Postgres.Archive;

internal sealed partial class PgArchiveStore : IActivityStore
{
    public event Action<bool>? ActivityCommitted;

    internal void PublishActivity(PgArchiveInserted inserted)
    {
        if (inserted.Messages.Any(m => m.Role == "tool"))
        {
            try { ActivityCommitted?.Invoke(inserted.ActivityNeedsRepair); }
            catch (Exception error) { Console.Error.WriteLine("Activity notification failed: " + MainLog.SafeFailure(error)); }
        }
    }

    public async Task BackfillActivityAsync(int batchSize, Action changed, CancellationToken token)
    {
        var afterSession = "";
        long afterSeq = 0;
        while (true)
        {
            token.ThrowIfCancellationRequested();
            var cursor = await database.WriteAsync((tx, cancel) =>
            {
                // The shared row locks keep a rename/compensation from changing the source
                // between this bounded read and its checkpoint in the same transaction.
                var batch = new List<ArchiveMessageRecord>();
                using (var command = tx.Command("SELECT m.session_id,m.agent,m.seq,m.timestamp,m.role,m.message_json " + PgActivityIndex.Missing + " AND (m.session_id,m.seq)>($2,$3) ORDER BY m.session_id,m.seq LIMIT $1 FOR KEY SHARE OF m", batchSize, afterSession, afterSeq))
                using (var reader = command.ExecuteReader())
                    while (reader.Read())
                        batch.Add(ArchiveMessageRecord.FromStored(reader.GetString(0), reader.GetString(1), reader.GetInt64(2), reader.GetDouble(3), reader.GetString(4), reader.GetString(5)));
                foreach (var message in batch)
                {
                    cancel.ThrowIfCancellationRequested();
                    PgActivityIndex.Project(tx, message, infer: true);
                }
                return Task.FromResult(batch.LastOrDefault());
            }, new PgWriteOptions(Retryable: true), token).ConfigureAwait(false);
            if (cursor is null)
                return;
            afterSession = cursor.SessionId;
            afterSeq = cursor.Seq;
            changed();
        }
    }

    public JsonObject ActivityCoverage() => database.Read(tx => new JsonObject
    {
        ["complete"] = tx.Scalar("SELECT 1 " + PgActivityIndex.Missing + " LIMIT 1") is null,
        ["earliest"] = tx.Scalar("SELECT least((SELECT min(started_at) FROM archive_tool_effects),(SELECT min(started_at) FROM archive_direct_effects))") as long?
    }, snapshot: true);

    public List<(long Time, string Key, JsonObject Row)> ReadActivity(ActivityQuery query, int limit) => database.Read(tx =>
    {
        var result = new List<(long, string, JsonObject)>();
        foreach (var direct in new[] { false, true })
        {
            var table = direct ? "archive_direct_effects" : "archive_tool_effects";
            var key = direct ? "'d:'||lpad(id::text,19,'0')" : "'s:'||session_id||':'||lpad(seq::text,19,'0')||':'||lpad(part::text,6,'0')||':'||lpad(sub::text,6,'0')";
            var terms = new List<string>();
            var values = new List<object?>();
            string Bind(object value) { values.Add(value); return "$" + values.Count; }
            void Equal(string column, string? value) { if (value is not null) terms.Add(column + "=" + Bind(value)); }
            if (query.From is long from) terms.Add("started_at>=" + Bind(from));
            if (query.To is long to) terms.Add("started_at<" + Bind(to));
            if (query.BeforeTime is long time && query.BeforeKey is { } before)
                terms.Add($"(started_at,({key}) COLLATE \"C\") < ({Bind(time)},{Bind(before)})");
            if (query.Sessions is { } sessions) terms.Add($"session_id=ANY({Bind(sessions.ToArray())})");
            Equal("agent", query.ExecutionAgent);
            Equal("node", query.Node);
            Equal("tool", query.Tool);
            Equal("initiator_kind", query.Initiator);
            Equal("origin", query.Origin);
            if (query.Kind == "changes") terms.Add($"({ActivityKinds.Sql}) <> ALL({Bind(ActivityKinds.Quiet.ToArray())})");
            else if (query.Kind != "all") Equal($"({ActivityKinds.Sql})", query.Kind);
            if (query.Outcome == "problems") terms.Add("outcome<>'ok'");
            else Equal("outcome", query.Outcome);
            if (query.Text is { Length: > 0 } text)
            {
                var param = Bind(text);
                terms.Add($"(strpos(lower(summary),lower({param}))>0 OR strpos(lower(tool),lower({param}))>0)");
            }
            var where = terms.Count == 0 ? "" : " WHERE " + string.Join(" AND ", terms);
            var identity = direct ? "id,NULL,0,0,0" : "0,session_id,seq,part,sub";
            using var command = tx.Command($"SELECT {identity},{ArchiveToolEffects.Columns},session_id FROM {table}{where} ORDER BY started_at DESC,({key}) COLLATE \"C\" DESC LIMIT {Bind(limit)}", values.ToArray());
            using var reader = command.ExecuteReader();
            result.AddRange(ActivityIndex.ReadPageRows(reader, direct));
        }
        return result;
    }, snapshot: true);
}
