using System.Data;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.ToolScript;
using Foxwarm.Tools;
using Npgsql;
using NpgsqlTypes;

namespace Foxwarm.Hosted.Postgres;

internal sealed class PgToolScriptRunStore(TenantDb database, string scratchRoot) : IToolScriptRunStore
{
    private readonly ToolScriptRunLanes lanes = new();

    public Task<IDisposable> AcquireAsync(string id, CancellationToken token) =>
        lanes.AcquireAsync(id, token);

    public bool Exists(string id)
    {
        ToolScriptRunLanes.ValidateId(id);
        return database.Read(tx => tx.Scalar("SELECT 1 FROM toolscript_runs WHERE run_id = $1", ToolScriptRunStore.RecordKey(id)) is not null);
    }

    public Task<JsonObject?> ReadAsync(string id, CancellationToken token)
    {
        ToolScriptRunLanes.ValidateId(id);
        return database.ReadAsync<JsonObject?>(
            async (tx, cancel) =>
            {
                await using var command = tx.Command(
                    "SELECT octet_length(record), record FROM toolscript_runs WHERE run_id = $1",
                    ToolScriptRunStore.RecordKey(id)
                );
                await using var rows = await command.ExecuteReaderAsync(CommandBehavior.SequentialAccess, cancel);
                return await rows.ReadAsync(cancel)
                    ? await ReadRecordAsync(rows, new ToolScriptDataBudget(), cancel)
                    : null;
            },
            token: token
        );
    }

    public Task<ToolScriptRunList> ListAsync(string owner, int limit, string? status, long asOf,
        CancellationToken token, SkillRunRequester? requester = null) =>
        database.ReadAsync<ToolScriptRunList>(
            async (tx, cancel) =>
            {
                var records = new ToolScriptRunList();
                var retained = new ToolScriptDataBudget();
                var offset = 0;
                while (records.Count < limit)
                {
                    var take = limit - records.Count;
                    await using var command = tx.Command(
                        """
                        SELECT octet_length(record), record FROM toolscript_runs
                        WHERE (owner = $1 OR ($5::text IS NOT NULL AND (grant_runner = $1 OR grant_requester = $5)))
                          AND ($2::text IS NULL OR CASE WHEN grant_deadline <= $6 AND status IN ('waiting','running')
                              THEN 'cancelled' ELSE status END = $2)
                        ORDER BY updated_at DESC NULLS LAST, split_part(run_id, '/', -1) COLLATE "C"
                        LIMIT $3 OFFSET $4
                        """,
                        owner, status, take, offset, requester?.ToJson().ToJsonString(), asOf
                    );
                    await using var rows = await command.ExecuteReaderAsync(CommandBehavior.SequentialAccess, cancel);
                    var seen = 0;
                    while (await rows.ReadAsync(cancel))
                    {
                        seen++;
                        var budget = new ToolScriptDataBudget();
                        budget.Charge(retained.Used);
                        try
                        {
                            var record = await ReadRecordAsync(rows, budget, cancel);
                            records.Add(record);
                            if (records.Count < limit)
                                retained.JsonValue(record);
                        }
                        catch (Exception error) when (error is JsonException or InvalidDataException) { }
                    }
                    // A further page is needed only when unreadable rows occupied part of this one.
                    if (seen < take)
                        break;
                    offset += seen;
                }
                return records;
            },
            snapshot: true,
            token: token
        );

    public async Task SweepAsync(long cutoff, CancellationToken token, IReadOnlySet<string>? listeners = null)
    {
        // Older writers only stored the end time inside the bytea. Backfill each such row
        // under its run lane. An expired grant still has a raw 'waiting' status.
        string? after = null;
        while (true)
        {
            var keys = await database.ReadAsync(async (tx, cancel) =>
            {
                using var cmd = tx.Command("""
                    SELECT run_id FROM toolscript_runs
                    WHERE (status IN ('completed','failed','cancelled') OR (status='waiting' AND grant_deadline IS NOT NULL))
                      AND (finished_at IS NULL OR finished_at <= $1) AND ($2::text IS NULL OR run_id > $2)
                    ORDER BY run_id LIMIT 64
                    """, cutoff, after);
                await using var rows = await cmd.ExecuteReaderAsync(cancel);
                var batch = new List<string>();
                while (await rows.ReadAsync(cancel))
                    batch.Add(rows.GetString(0));
                return batch;
            }, token: token);
            if (keys.Count == 0)
                return;
            foreach (var key in keys)
            {
                var id = key.StartsWith("grants/", StringComparison.Ordinal) ? key[7..] : key;
                if (listeners?.Contains(id) == true)
                    continue;
                using var lane = await AcquireAsync(id, token);
                JsonObject? record;
                try { record = await ReadAsync(id, token); }
                catch (Exception error) when (error is JsonException or InvalidDataException or ToolScriptDataLimitException) { record = null; }
                // Infinity marks a checked record without a usable end time. NULL means unexamined.
                var finished = record is not null && Text(record, "runId") == id && ToolScriptRunStore.RecordKey(id) == key
                    ? ToolScriptRunStore.FinishedAt(record) ?? double.PositiveInfinity : double.PositiveInfinity;
                await database.WriteAsync((tx, cancel) => finished <= cutoff
                    ? tx.ExecuteAsync("DELETE FROM toolscript_runs WHERE run_id=$1", cancel, key)
                    : tx.ExecuteAsync("UPDATE toolscript_runs SET finished_at=$2 WHERE run_id=$1 AND finished_at IS NULL",
                        cancel, key, finished), token: token);
            }
            after = keys[^1];
            await Task.Delay(25, token);
        }
    }

    public async Task WriteAsync(JsonObject record, CancellationToken token, ToolScriptDataBudget? activity = null)
    {
        var id = record["runId"]?.GetValue<string>()
            ?? throw new InvalidDataException("ToolScript record requires runId.");
        ToolScriptRunLanes.ValidateId(id);
        token.ThrowIfCancellationRequested();
        var budget = activity ?? new ToolScriptDataBudget();
        budget.JsonValue(record);
        budget.Charge(ToolScriptRecordJson.ScratchReservation);
        var owner = Text(record, "ownerSessionId");
        var status = Text(record, "status");
        var updatedAt = MainToolScript.Number(record["updatedAt"], 0);
        var grant = record["skillRunGrant"] as JsonObject;
        var key = ToolScriptRunStore.RecordKey(id);
        if ((key != id) != (grant is not null))
            throw new InvalidDataException("ToolScript grant record and run ID disagree.");
        var requester = grant is null ? null : SkillRunRequester.FromJson(grant["requester"]).ToJson().ToJsonString();
        double? deadline = grant is null ? null : MainToolScript.Number(grant["deadlineAt"], 0);

        // bytea parameters require the length before writing. Stage the bounded JSON to
        // ephemeral storage so we do not allocate a second whole-record byte buffer.
        Directory.CreateDirectory(scratchRoot);
        var options = new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.ReadWrite,
            Share = FileShare.None,
            BufferSize = 65536,
            Options = OperatingSystem.IsWindows()
                ? FileOptions.Asynchronous | FileOptions.DeleteOnClose
                : FileOptions.Asynchronous,
        };
        if (!OperatingSystem.IsWindows())
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        var path = Path.Combine(scratchRoot, "toolscript-" + Guid.NewGuid().ToString("N"));
        await using var payload = new FileStream(path, options);
        if (!OperatingSystem.IsWindows())
            File.Delete(path); // The open file has no name, even if the process exits during the write.
        ToolScriptRecordJson.Write(payload, record, budget);
        payload.Position = 0;
        await database.WriteAsync(
            (tx, cancel) => tx.ExecuteAsync(
                """
                INSERT INTO toolscript_runs (run_id, owner, status, updated_at, record, grant_runner, grant_requester, grant_deadline, finished_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                ON CONFLICT (tenant_id, run_id) DO UPDATE SET owner = excluded.owner,
                    status = excluded.status, updated_at = excluded.updated_at, record = excluded.record,
                    grant_runner = excluded.grant_runner, grant_requester = excluded.grant_requester, grant_deadline = excluded.grant_deadline,
                    finished_at = excluded.finished_at
                """,
                cancel, key, grant is null ? owner : null, status, updatedAt, Bytea(payload), grant is null ? null : owner, requester, deadline,
                ToolScriptRunStore.FinishedAt(record)
            ),
            new PgWriteOptions(Verify: tx =>
            {
                payload.Position = 0;
                return tx.Scalar(
                    "SELECT 1 FROM toolscript_runs WHERE run_id = $1 AND record = $2",
                    key, Bytea(payload)
                ) is not null;
            }),
            token
        );
    }

    private static async Task<JsonObject> ReadRecordAsync(
        NpgsqlDataReader row,
        ToolScriptDataBudget budget,
        CancellationToken token
    )
    {
        var length = row.GetInt32(0);
        await using var payload = await row.GetStreamAsync(1, token);
        return await budget.ReadRecordAsync(payload, length, token);
    }

    private static NpgsqlParameter Bytea(Stream payload) => new() { NpgsqlDbType = NpgsqlDbType.Bytea, Value = payload };

    private static string? Text(JsonObject record, string key) =>
        record[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
}
