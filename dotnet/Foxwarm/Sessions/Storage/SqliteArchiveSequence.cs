using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Sessions;

internal sealed record ArchiveSequenceRow(long Seq, double Timestamp, string Role, JsonObject Data);

internal sealed record ArchiveSequencePage(
    string SessionId,
    IReadOnlyList<ArchiveSequenceRow> Rows,
    long? MaxSeq,
    bool TruncatedStart,
    bool HasMore,
    ArchiveSequenceRow? Context = null
);

/// <summary>
/// Bounded read-only projection of one Session's own Archive rows for the sequence view.
/// Only small fields are extracted inside SQLite; tool outputs and large arguments never
/// leave the database. Fork lineage is not expanded, so a parent's pre-fork rows are not
/// repeated under the child.
/// </summary>
internal static partial class SqliteArchiveSequence
{
    internal const int PreviewLength = 240;

    internal static SqliteConnection? Open(string databasePath)
    {
        if (!File.Exists(databasePath))
            return null;
        var connection = new SqliteConnection(
            new SqliteConnectionStringBuilder
            {
                DataSource = databasePath,
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = false,
                DefaultTimeout = 5,
            }.ToString()
        );
        try
        {
            connection.Open();
            return connection;
        }
        catch
        {
            connection.Dispose();
            throw;
        }
    }

    /// <summary>
    /// Rows after <paramref name="afterSeq"/>, or from <paramref name="since"/> when the caller has
    /// none of this Session's rows yet, ascending and bounded by <paramref name="limit"/>.
    /// </summary>
    internal static ArchiveSequencePage ReadAfter(
        SqliteConnection connection,
        string sessionId,
        ArchiveSpan span,
        long? afterSeq,
        double since,
        int limit
    )
    {
        var start = afterSeq is long cursor
            ? cursor + 1
            : WindowStart(connection, span.Canonical, since, span.FirstSeq, span.LastSeq);
        if (start > span.LastSeq)
            return new(sessionId, [], span.LastSeq, false, false);
        using var command = connection.CreateCommand();
        command.CommandText =
            Select + " WHERE session_id=$s AND seq>=$start ORDER BY seq ASC LIMIT $limit";
        command.Parameters.AddWithValue("$s", span.Canonical);
        command.Parameters.AddWithValue("$start", start);
        command.Parameters.AddWithValue("$limit", limit + 1);
        var rows = ReadRows(command);
        var overflow = rows.Count > limit;
        if (overflow)
            rows.RemoveAt(rows.Count - 1);
        return new(
            sessionId,
            rows,
            span.LastSeq,
            false,
            overflow,
            Context(connection, span.Canonical, rows)
        );
    }

    private static List<ArchiveSequenceRow> ReadRows(SqliteCommand command)
    {
        var rows = new List<ArchiveSequenceRow>();
        using var reader = command.ExecuteReader();
        while (reader.Read())
            rows.Add(
                new(
                    reader.GetInt64(0),
                    reader.GetDouble(1),
                    reader.GetString(2),
                    reader.IsDBNull(3)
                        ? new JsonObject()
                        : JsonNode.Parse(reader.GetString(3)) as JsonObject ?? new JsonObject()
                )
            );
        return rows;
    }

    // A leading tool row needs its calling model message to recover call positions.
    private static ArchiveSequenceRow? Context(
        SqliteConnection connection,
        string canonical,
        IReadOnlyList<ArchiveSequenceRow> rows
    )
    {
        if (rows.Count == 0 || rows[0].Role != "tool")
            return null;
        using var previous = connection.CreateCommand();
        previous.CommandText =
            Select + " WHERE session_id=$s AND seq<$seq AND role='model' ORDER BY seq DESC LIMIT 1";
        previous.Parameters.AddWithValue("$s", canonical);
        previous.Parameters.AddWithValue("$seq", rows[0].Seq);
        var found = ReadRows(previous);
        return found.Count > 0 ? found[0] : null;
    }

    // Archive timestamps are monotonic within one Session, so the window start is found on seq.
    internal static long WindowStart(
        SqliteConnection connection,
        string canonical,
        double since,
        long min,
        long max
    )
    {
        using var probe = connection.CreateCommand();
        probe.CommandText =
            "SELECT seq,timestamp FROM archive_messages WHERE session_id=$s AND seq>=$x ORDER BY seq LIMIT 1";
        probe.Parameters.AddWithValue("$s", canonical);
        var at = probe.Parameters.Add("$x", SqliteType.Integer);
        return WindowStart(
            position =>
            {
                at.Value = position;
                using var reader = probe.ExecuteReader();
                return reader.Read() ? (reader.GetInt64(0), reader.GetDouble(1)) : null;
            },
            since,
            min,
            max
        );
    }

    /// <summary>
    /// The first own seq whose timestamp is at least <paramref name="since"/>, by binary search
    /// over <paramref name="probe"/>, which returns the first row at or after a seq.
    /// </summary>
    internal static long WindowStart(
        Func<long, (long Seq, double Timestamp)?> probe,
        double since,
        long min,
        long max
    )
    {
        long low = min,
            high = max + 1;
        while (low < high)
        {
            var middle = low + (high - low) / 2;
            if (probe(middle) is not { } row)
            {
                high = middle;
                continue;
            }
            if (row.Timestamp >= since)
                high = Math.Min(middle, row.Seq);
            else
                low = row.Seq + 1;
        }
        return low;
    }

    private static string Text(string json, string path, int length = PreviewLength) =>
        $"CASE json_type({json},{path}) WHEN 'text' THEN substr(json_extract({json},{path}),1,{length}) END";

    private static string Args(string prefix)
    {
        var fields = new (string Key, int Length)[]
        {
            ("sessionId", 512),
            ("message", PreviewLength),
            ("toolId", 256),
            ("name", 256),
            ("source", 32),
            ("suffix", 128),
            ("agentName", 128),
            ("taskId", 128),
            ("action", 64),
            ("title", 200),
            ("ownerSessionId", 512),
            ("command", 200),
            ("filePath", 300),
            ("code", 200),
        };
        var builder = new StringBuilder("json_object(");
        builder.AppendJoin(
            ',',
            fields.Select(field =>
                $"'{field.Key}',{Text("message_json", $"{prefix}||'.{field.Key}'", field.Length)}"
            )
        );
        return builder.Append(')').ToString();
    }

    private const string Part = "p.fullkey";

    // What a person sent is shown without the hint its file descriptors carry for the model. It
    // goes before the text is cut, which could leave a part of it.
    private static string WithoutHints(string text) =>
        $"replace({text},'{Channels.ChannelFileNames.FolderHint.Replace("'", "''")}','')";

    // A ctl call keeps enough of its command and values to name the command it runs; a longer
    // command or values are cut, and such a call is shown as ctl.
    private const int CtlCommandLength = 4000;
    private const int CtlValuesLength = 8192;

    private static readonly string Select = $"""
        SELECT seq,timestamp,role,CASE role
        WHEN 'model' THEN json_object(
          'timing',json_extract(message_json,'$.__meta.llmRequestTiming'),
          'visible',json_extract(message_json,'$.modelVisible'),
          'notice',json_extract(message_json,'$.__meta.noticeType'),
          'retryModel',json_extract(message_json,'$.__meta.retry.modelId'),
          'modelId',json_extract(message_json,'$.__meta.modelId'),
          'usage',json(CASE WHEN json_type(message_json,'$.__meta.usage')='object' THEN json_object(
            'cachedTokens',json_extract(message_json,'$.__meta.usage.cachedTokens'),
            'inputTokens',json_extract(message_json,'$.__meta.usage.inputTokens'),
            'outputTokens',json_extract(message_json,'$.__meta.usage.outputTokens'),
            'cost',json_extract(message_json,'$.__meta.usage.cost')) END),
          'segmentComplete',json_extract(message_json,'$.__meta.llmSegment.complete'),
          'text',(SELECT substr(group_concat(json_extract(message_json,{Part}||'.text'),''),1,{PreviewLength})
            FROM json_each(message_json,'$.parts') p
            WHERE json_type(message_json,{Part}||'.text')='text' AND json_type(message_json,{Part}||'.thinking') IS NULL),
          'phase',(SELECT json_extract(message_json,{Part}||'.phase')
            FROM json_each(message_json,'$.parts') p
            WHERE json_type(message_json,{Part}||'.text')='text' AND json_type(message_json,{Part}||'.thinking') IS NULL
            ORDER BY p.key DESC LIMIT 1),
          'calls',(SELECT json_group_array(json_object(
              'id',json_extract(message_json,{Part}||'.functionCall.id'),
              'name',json_extract(message_json,{Part}||'.functionCall.name'),
              'args',{Args($"{Part}||'.functionCall.args'")},
              'inner',{Args($"{Part}||'.functionCall.args.args'")},
              'ctl',json(CASE WHEN json_extract(message_json,{Part}||'.functionCall.name')='ctl' THEN json_object(
                'command',{Text("message_json", $"{Part}||'.functionCall.args.command'", CtlCommandLength)},
                'values',json(CASE WHEN json_type(message_json,{Part}||'.functionCall.args.values')='object'
                  AND length(json_extract(message_json,{Part}||'.functionCall.args.values'))<={CtlValuesLength}
                  THEN json_extract(message_json,{Part}||'.functionCall.args.values') END),
                'valuesJson',{Text("message_json", $"{Part}||'.functionCall.args.valuesJson'", CtlValuesLength)}) END)))
            FROM json_each(message_json,'$.parts') p
            WHERE json_type(message_json,{Part}||'.functionCall')='object'))
        WHEN 'tool' THEN json_object(
          'responses',(SELECT json_group_array(json_object(
              'id',json_extract(message_json,{Part}||'.functionResponse.tool_use_id'),
              'name',json_extract(message_json,{Part}||'.functionResponse.name'),
              'timing',json_extract(message_json,{Part}||'.functionResponse.executionTiming'),
              'approvalStart',json_extract(message_json,{Part}||'.functionResponse.__meta.approval.requestedAt'),
              'approvalEnd',coalesce(json_extract(message_json,{Part}||'.functionResponse.__meta.approval.approvedAt'),
                json_extract(message_json,{Part}||'.functionResponse.__meta.approval.decidedAt')),
              'error',CASE WHEN json_type(message_json,{Part}||'.functionResponse.response.error') IS NOT NULL
                THEN coalesce(json_extract(message_json,{Part}||'.functionResponse.response.code'),
                  json_extract(message_json,{Part}||'.functionResponse.response.error.type')) END,
              'failed',json_type(message_json,{Part}||'.functionResponse.response.error') IS NOT NULL,
              'canceled',json_extract(message_json,{Part}||'.functionResponse.response.canceled'),
              'deliveries',(SELECT json_group_array(json_object(
                  'target',json_extract(d.value,'$.targetSessionId'),
                  'deliverySeq',json_extract(d.value,'$.deliverySeq'),
                  'message',{Text("d.value", "'$.message'")}))
                FROM json_each(message_json,{Part}||'.functionResponse.__meta.sessionMessages') d),
              'subCalls',(SELECT json_group_array(json_object(
                  'name',json_extract(s.value,'$.name'),
                  'status',json_extract(s.value,'$.status'),
                  'startedAt',json_extract(s.value,'$.startedAt'),
                  'durationMs',json_extract(s.value,'$.durationMs'),
                  'target',json_extract(s.value,'$.sessionMessage.targetSessionId'),
                  'deliverySeq',json_extract(s.value,'$.sessionMessage.deliverySeq'),
                  'message',{Text("s.value", "'$.sessionMessage.message'")},
                  'deliveries',(SELECT json_group_array(json_object(
                      'target',json_extract(sd.value,'$.targetSessionId'),
                      'deliverySeq',json_extract(sd.value,'$.deliverySeq'),
                      'message',{Text("sd.value", "'$.message'")}))
                    FROM json_each(s.value,'$.sessionMessages') sd)))
                FROM json_each(message_json,{Part}||'.functionResponse.__meta.toolScriptSubCalls') s)))
            FROM json_each(message_json,'$.parts') p
            WHERE json_type(message_json,{Part}||'.functionResponse')='object'))
        ELSE json_object(
          'system',(SELECT json_group_array(substr({WithoutHints($"json_extract(message_json,{Part}||'.system')")},1,1600))
            FROM json_each(message_json,'$.parts') p
            WHERE json_type(message_json,{Part}||'.system')='text'),
          'text',(SELECT substr({WithoutHints($"group_concat(json_extract(message_json,{Part}||'.text'),' ')")},1,{PreviewLength})
            FROM json_each(message_json,'$.parts') p
            WHERE json_type(message_json,{Part}||'.text')='text'),
          'visible',json_extract(message_json,'$.modelVisible'))
        END FROM archive_messages
        """;
}
