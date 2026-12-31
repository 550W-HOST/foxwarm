using System.Text.Json.Nodes;
using Foxwarm.Hosted.Metrics;
using Foxwarm.Sessions;
using Npgsql;

namespace Foxwarm.Hosted.Postgres.Archive;

internal sealed partial class PgArchiveStore : IActivityStore
{
    public event Action<bool>? ActivityCommitted;

    internal void PublishActivity(PgArchiveInserted inserted)
    {
        if (inserted.Messages.Any(m => m.Role == "tool"))
        {
            HostedMetrics.IndexedRecords(inserted.Activity.Indexed);
            PublishActivity(inserted.Activity.NeedsRepair);
        }
    }

    private void PublishActivity(bool repair)
    {
        try { ActivityCommitted?.Invoke(repair); }
        catch (Exception error) { Console.Error.WriteLine("Activity notification failed: " + MainLog.SafeFailure(error)); }
    }

    // A bad historical value may fail Archive decoding, projection, or a SQL data or
    // integrity check. Connection, cancellation, fencing and retryable transaction errors
    // belong to the transaction owner, not to one source.
    private static bool IsProjectionError(Exception error) =>
        error is InvalidDataException or InvalidOperationException or ArgumentException or FormatException
            or OverflowException or System.Text.Json.JsonException
        || error is PostgresException pg && pg.SqlState[..2] is "22" or "23";

    public async Task BackfillActivityAsync(int batchSize, Action changed, CancellationToken token)
    {
        var afterSession = "";
        long afterSeq = 0;
        var passMadeProgress = false;
        while (true)
        {
            token.ThrowIfCancellationRequested();
            var (last, projected) = await database.WriteAsync((tx, cancel) =>
            {
                // Lock only this batch, not the branch or the whole scan. A later rename
                // can move outstanding sources behind the cursor; recheck at pass end.
                var batch = new List<(string Id, string Agent, long Seq, double Time, string Role, string Json)>();
                using (var command = tx.Command("SELECT m.session_id,m.agent,m.seq,m.timestamp,m.role,m.message_json " + PgActivityIndex.Missing + " AND (m.session_id,m.seq)>($2,$3) ORDER BY m.session_id,m.seq LIMIT $1 FOR KEY SHARE OF m", batchSize, afterSession, afterSeq))
                using (var reader = command.ExecuteReader())
                    while (reader.Read())
                        batch.Add((reader.GetString(0), reader.GetString(1), reader.GetInt64(2), reader.GetDouble(3), reader.GetString(4), reader.GetString(5)));
                var completed = 0;
                foreach (var row in batch)
                {
                    cancel.ThrowIfCancellationRequested();
                    tx.Execute("SAVEPOINT activity_source");
                    try
                    {
                        var message = ArchiveMessageRecord.FromStored(row.Id, row.Agent, row.Seq, row.Time, row.Role, row.Json);
                        if (PgActivityIndex.Project(tx, message, infer: true))
                            completed++;
                    }
                    catch (Exception error) when (IsProjectionError(error))
                    {
                        // Keep coverage incomplete and retry on a future repair, but don't
                        // let one unrepresentable historical row hold up the rest of the page.
                        tx.Execute("ROLLBACK TO SAVEPOINT activity_source");
                        Console.Error.WriteLine("Activity source projection deferred: " + MainLog.SafeFailure(error));
                    }
                    tx.Execute("RELEASE SAVEPOINT activity_source");
                }
                return Task.FromResult((batch.LastOrDefault(), completed));
            }, new PgWriteOptions(Retryable: true), token).ConfigureAwait(false);
            if (last.Id is null)
            {
                // A complete pass with no successes leaves only failed sources.
                if (!passMadeProgress || !database.Read(tx => tx.Scalar("SELECT 1 " + PgActivityIndex.Missing + " LIMIT 1") is not null))
                    return;
                afterSession = "";
                afterSeq = 0;
                passMadeProgress = false;
                continue;
            }
            afterSession = last.Id;
            afterSeq = last.Seq;
            if (projected > 0)
            {
                HostedMetrics.IndexedRecords(projected);
                passMadeProgress = true;
                changed();
            }
        }
    }

    // Each Session's newest keys from the group's partial index, merged; only the merged page
    // reads the table. Literal tool names let the planner match the index's condition.
    internal static string FileEffectsSql(ArchiveToolEffects.FileGroup group, bool later) => $"""
        SELECT e.session_id,e.seq,e.started_at,e.tool,e.node,e.refs,e.agent,e.part,e.sub
        FROM (SELECT k.* FROM unnest($1::text[]) AS s(id) CROSS JOIN LATERAL (
                SELECT session_id,seq,part,sub,started_at FROM archive_tool_effects
                WHERE session_id=s.id AND {group.Predicate}{(later ? " AND started_at<=$3 AND (started_at,seq,session_id,part,sub)<($3,$4,$5,$6,$7)" : "")}
                ORDER BY started_at DESC,seq DESC,part DESC,sub DESC LIMIT $2) k
            ORDER BY k.started_at DESC,k.seq DESC,k.session_id DESC,k.part DESC,k.sub DESC LIMIT $2) k
        JOIN archive_tool_effects e ON e.session_id=k.session_id AND e.seq=k.seq AND e.part=k.part AND e.sub=k.sub
        ORDER BY k.started_at DESC,k.seq DESC,k.session_id DESC,k.part DESC,k.sub DESC
        """;

    public void ReadFileEffects(IReadOnlyCollection<string> sessions, string[] tools, Func<System.Data.Common.DbDataReader, bool> take) =>
        database.Read(tx =>
        {
            var group = ArchiveToolEffects.FileGroups.Single(group => group.Tools.SequenceEqual(tools));
            var ids = sessions.ToArray();
            object?[]? after = null;
            // Batches double from a few rows, which answer the usual read.
            for (var batch = 8; ; batch = Math.Min(batch * 2, 512))
            {
                using var command = tx.Command(FileEffectsSql(group, after is not null), after is null ? [ids, batch] : [ids, batch, .. after]);
                using var reader = command.ExecuteReader();
                var read = 0;
                while (reader.Read())
                {
                    read++;
                    after = [reader.GetInt64(2), reader.GetInt64(1), reader.GetString(0), reader.GetInt32(7), reader.GetInt32(8)];
                    if (!take(reader))
                        return 0;
                }
                if (read < batch)
                    return 0;
            }
        });

    public void ReadPeriodFiles(IReadOnlyCollection<string> sessions, string[] tools, long from, long until, Action<System.Data.Common.DbDataReader> take) =>
        database.Read(tx =>
        {
            using var command = tx.Command($"""
                SELECT max(session_id),max(seq),max(started_at),'',node,refs,agent FROM archive_tool_effects
                WHERE session_id=ANY($1) AND {ArchiveToolEffects.FilePredicate(tools)} AND started_at BETWEEN $2 AND $3
                GROUP BY node,agent,refs ORDER BY 3 DESC,2 DESC
                """, [sessions.ToArray(), from, until]);
            using var reader = command.ExecuteReader();
            while (reader.Read())
                take(reader);
            return 0;
        });

    public void ReadTurnEffects(string session, long first, long last, string[] tools, Action<System.Data.Common.DbDataReader> take) =>
        database.Read(tx =>
        {
            using var command = tx.Command($"""
                SELECT session_id,seq,started_at,tool,node,refs,agent FROM archive_tool_effects
                WHERE session_id=$1 AND seq BETWEEN $2 AND $3 AND {ArchiveToolEffects.FilePredicate(tools)}
                ORDER BY seq DESC,part DESC,sub DESC
                """, [session, first, last]);
            using var reader = command.ExecuteReader();
            while (reader.Read())
                take(reader);
            return 0;
        });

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
