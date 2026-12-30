using Microsoft.Data.Sqlite;

namespace Foxwarm.Models;

// Reads of one Session's requests over a time range. The attempt tables have no request index,
// and building one would hold up a large journal's start, so their rows are located by insertion
// order: rows are appended as they happen, so their times rise with the rowid apart from small
// overlaps, and the margin covers those.
public sealed partial class LlmRequestJournalStore
{
    internal const int RangeRequestLimit = 1000;
    private const long RangeMargin = 5 * 60 * 1000;

    async Task<T> ILlmJournalStore.ReadRangeAsync<T>(
        LlmJournalRange range,
        Func<
            ILlmJournalRows,
            IReadOnlyList<LlmJournalRequestRow>,
            IReadOnlyList<LlmJournalUsageRow>,
            T
        > body,
        CancellationToken token
    )
    {
        await InitializeAsync(token).ConfigureAwait(false);
        using var connection = OpenReadOnly();
        using var transaction = connection.BeginTransaction(deferred: true);
        var requests = new List<LlmJournalRequestRow>();
        using (
            var command = RangeCommand(
                connection,
                transaction,
                "SELECT request_id,iteration,created_at,message_count FROM llm_journal_requests INDEXED BY idx_llm_journal_requests_session_created WHERE session_id=$session AND created_at BETWEEN $from AND $to AND purpose=$purpose ORDER BY created_at,rowid LIMIT "
                    + RangeRequestLimit,
                range
            )
        )
        {
            using var reader = command.ExecuteReader();
            while (reader.Read())
                requests.Add(
                    new(
                        reader.GetString(0),
                        reader.GetInt32(1),
                        reader.GetInt64(2),
                        reader.GetInt32(3)
                    )
                );
        }
        var usage = new List<LlmJournalUsageRow>();
        using (
            var command = RangeCommand(
                connection,
                transaction,
                "SELECT request_id,completed_at,model_key,cost FROM llm_usage INDEXED BY idx_llm_usage_time WHERE completed_at BETWEEN $from AND $to AND session_id=$session AND purpose=$purpose ORDER BY completed_at",
                range
            )
        )
        {
            using var reader = command.ExecuteReader();
            while (reader.Read())
                usage.Add(
                    new(
                        reader.GetString(0),
                        reader.GetInt64(1),
                        reader.GetString(2),
                        reader.IsDBNull(3) ? null : reader.GetDouble(3)
                    )
                );
        }
        token.ThrowIfCancellationRequested();
        return body(new RangeRows(connection, transaction, range, requests), requests, usage);
    }

    private static SqliteCommand RangeCommand(
        SqliteConnection connection,
        SqliteTransaction transaction,
        string sql,
        LlmJournalRange range
    )
    {
        var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = sql;
        Add(command, "$session", range.SessionId);
        Add(command, "$purpose", range.Purpose);
        Add(command, "$from", range.From);
        Add(command, "$to", range.To);
        return command;
    }

    /// <summary>
    /// Reconstruction rows whose attempts come from the range's rowid window. The window is
    /// scanned once, without the payload columns, when an attempt is first asked for.
    /// </summary>
    private sealed class RangeRows(
        SqliteConnection connection,
        SqliteTransaction transaction,
        LlmJournalRange range,
        IReadOnlyList<LlmJournalRequestRow> requests
    ) : ILlmJournalRows
    {
        private sealed record Located(long RowId, int Attempt, long At, string? Outcome);

        private readonly SqliteRows rows = new(connection, transaction);
        private readonly HashSet<string> wanted = requests
            .Select(request => request.RequestId)
            .ToHashSet(StringComparer.Ordinal);
        private ILookup<string, Located>? starts;
        private ILookup<string, Located>? results;

        public LlmJournalManifest? Manifest(string requestId) => rows.Manifest(requestId);

        public LlmJournalHeader? Header(string requestId) => rows.Header(requestId);

        public (string Kind, string Payload)? Object(string objectId) => rows.Object(objectId);

        public IReadOnlyList<LlmJournalStartRow> Starts(string requestId) =>
            (starts ??= Locate("llm_journal_attempt_starts", "started_at", "NULL"))[requestId]
                .OrderBy(item => item.Attempt)
                .ThenBy(item => item.At)
                .SelectMany(item => rows.StartsWhere("rowid=$id", item.RowId))
                .ToArray();

        public LlmJournalResultRow? LatestResult(string requestId, int attempt) =>
            Results(requestId)
                .Where(item => item.Attempt == attempt)
                .MaxBy(item => (item.At, item.RowId))
                is { } found
                ? rows.ResultWhere("rowid=$id", ("$id", found.RowId))
                : null;

        public IReadOnlyList<(int Attempt, string Outcome)> Outcomes(string requestId) =>
            Results(requestId).Select(item => (item.Attempt, item.Outcome!)).ToArray();

        private IEnumerable<Located> Results(string requestId) =>
            (results ??= Locate("llm_journal_attempt_results", "completed_at", "outcome"))[
                requestId
            ];

        private ILookup<string, Located> Locate(string table, string time, string outcome)
        {
            var last = Scalar($"SELECT max(rowid) FROM {table}") ?? 0;
            var first = FirstAt(table, time, range.From - RangeMargin, last);
            var end = FirstAt(table, time, range.To + RangeMargin, last);
            var found = new List<(string Request, Located Row)>();
            using var command = Command(
                $"SELECT rowid,request_id,attempt,{time},{outcome} FROM {table} WHERE rowid>=$first AND rowid<$end",
                ("$first", first),
                ("$end", end)
            );
            using var reader = command.ExecuteReader();
            while (reader.Read())
                if (reader.GetString(1) is var request && wanted.Contains(request))
                    found.Add(
                        (
                            request,
                            new(
                                reader.GetInt64(0),
                                reader.GetInt32(2),
                                reader.GetInt64(3),
                                reader.IsDBNull(4) ? null : reader.GetString(4)
                            )
                        )
                    );
            return found.ToLookup(item => item.Request, item => item.Row, StringComparer.Ordinal);
        }

        // The first rowid whose time is at or after `at`, or one past the last row.
        private long FirstAt(string table, string time, long at, long last)
        {
            long low = 1,
                high = last + 1;
            while (low < high)
            {
                var middle = low + (high - low) / 2;
                if (
                    Scalar(
                        $"SELECT {time} FROM {table} WHERE rowid>=$row ORDER BY rowid LIMIT 1",
                        ("$row", middle)
                    ) < at
                )
                    low = middle + 1;
                else
                    high = middle;
            }
            return low;
        }

        private SqliteCommand Command(string sql, params (string Name, long Value)[] values)
        {
            var command = connection.CreateCommand();
            command.Transaction = transaction;
            command.CommandText = sql;
            foreach (var (name, value) in values)
                Add(command, name, value);
            return command;
        }

        private long? Scalar(string sql, params (string Name, long Value)[] values)
        {
            using var command = Command(sql, values);
            return command.ExecuteScalar() as long?;
        }
    }
}
