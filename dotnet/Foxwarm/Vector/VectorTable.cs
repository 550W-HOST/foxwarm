using System.Text.Json;
using System.Text.Json.Nodes;
using Apache.Arrow;
using Apache.Arrow.Types;
using lancedb;

namespace Foxwarm.Vector;

// Only an enabled owner constructs this type. Disabled Main never loads the native engine.
internal sealed class VectorTable : IDisposable
{
    internal static readonly string[] Columns =
        "id,message_id,session_id,agent,memory_kind,seq,start_seq,end_seq,raw_start_seq,raw_end_seq,message_count,role,timestamp,start_timestamp,end_timestamp,chunk_index,chunk_count,text,chunk_text,block_id,block_level,source_kind,source_start,source_end,vector".Split(
            ','
        );
    private static readonly HashSet<string> Strings = new(
        "id,message_id,session_id,agent,memory_kind,role,text,chunk_text,source_kind".Split(',')
    );
    private static readonly Field VectorItem = new("item", FloatType.Default, true);
    internal static readonly Schema Schema = new(
        Columns.Select(name => new Field(
            name,
            name == "vector" ? new FixedSizeListType(VectorItem, 1024)
                : Strings.Contains(name) ? StringType.Default
                : DoubleType.Default,
            true
        )),
        null
    );
    private readonly Connection connection = new();
    private lancedb.Table table = null!;
    internal Action? MutationCompleted { get; set; }

    internal async Task OpenAsync(string path)
    {
        Directory.CreateDirectory(path);
        await connection.Connect(path);
        if ((await connection.TableNames()).Contains("messages_v7", StringComparer.Ordinal))
            table = await connection.OpenTable("messages_v7");
        else
            table = await connection.CreateTable(
                "messages_v7",
                new CreateTableOptions
                {
                    Schema = Schema,
                    StorageOptions = new() { ["new_table_data_storage_version"] = "2.0" },
                }
            );
    }

    internal async Task RepairSourceTimesAsync(
        Func<string, long, (double? Start, double? End)> sourceTimes,
        Action<string>? missingSource = null,
        CancellationToken cancellationToken = default
    )
    {
        const string marker = "foxwarm.block-source-times";
        cancellationToken.ThrowIfCancellationRequested();
        var field = (await table.Schema()).GetFieldByName("start_timestamp");
        if (field.Metadata?.GetValueOrDefault(marker) == "1")
            return;
        // Collect only unique locators before mutation; updating Lance fragments can change
        // scan order. No text, vectors, or candidate limits participate in this repair.
        var locators =
            new Dictionary<
                (string Session, long Block),
                (double? Start, double? End, bool Mixed)
            >();
        for (var offset = 0; ; offset += 128)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var rows = await table
                .Query()
                .Where("memory_kind IN ('block','fact') AND block_id IS NOT NULL")
                .Select(new[] { "session_id", "block_id", "start_timestamp", "end_timestamp" })
                .Limit(128)
                .Offset(offset)
                .ToList();
            foreach (var row in rows)
            {
                var locator = JsonData.SerializeToNode(row)!;
                var key = (
                    locator["session_id"]!.GetValue<string>(),
                    checked((long)Sessions.SessionWait.Number(locator["block_id"])!.Value)
                );
                var range = (
                    Start: Sessions.SessionWait.Number(locator["start_timestamp"]),
                    End: Sessions.SessionWait.Number(locator["end_timestamp"])
                );
                var mixed =
                    locators.TryGetValue(key, out var existing)
                    && (
                        existing.Mixed || existing.Start != range.Start || existing.End != range.End
                    );
                locators[key] = (range.Start, range.End, mixed);
            }
            if (rows.Count < 128)
                break;
        }
        var updates = new List<(string Session, long Block, double? Start, double? End)>();
        async Task FlushAsync()
        {
            if (updates.Count == 0)
                return;
            cancellationToken.ThrowIfCancellationRequested();
            var sessions = new StringArray.Builder();
            var blocks = new DoubleArray.Builder();
            var kinds = new StringArray.Builder();
            var starts = new DoubleArray.Builder();
            var ends = new DoubleArray.Builder();
            foreach (var update in updates)
            {
                foreach (var kind in new[] { "block", "fact" })
                {
                    sessions.Append(update.Session);
                    blocks.Append(update.Block);
                    kinds.Append(kind);
                    starts.Append(update.Start);
                    ends.Append(update.End);
                }
            }
            // Partial-schema matched updates touch only source-time metadata. No inserts,
            // text/embedding reconstruction, or deletion of unmatched rows is permitted.
            var names = new[]
            {
                "session_id",
                "block_id",
                "memory_kind",
                "start_timestamp",
                "end_timestamp",
            };
            using var batch = new RecordBatch(
                new Schema(names.Select(Schema.GetFieldByName), null),
                new IArrowArray[]
                {
                    sessions.Build(),
                    blocks.Build(),
                    kinds.Build(),
                    starts.Build(),
                    ends.Build(),
                },
                updates.Count * 2
            );
            await table
                .MergeInsert(new[] { "session_id", "block_id", "memory_kind" })
                .WhenMatchedUpdateAll()
                .Execute(batch);
            updates.Clear();
        }
        foreach (var ((session, block), existing) in locators)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var range = sourceTimes(session, block);
            if (range.Start is null || range.End is null)
                missingSource?.Invoke(session);
            if (!existing.Mixed && existing.Start == range.Start && existing.End == range.End)
                continue;
            updates.Add((session, block, range.Start, range.End));
            if (updates.Count == 128)
                await FlushAsync();
        }
        await FlushAsync();
        cancellationToken.ThrowIfCancellationRequested();
        var metadata = field.Metadata is null
            ? new Dictionary<string, string>()
            : new Dictionary<string, string>(field.Metadata);
        metadata[marker] = "1";
        await table.ReplaceFieldMetadata("start_timestamp", metadata);
    }

    internal static RecordBatch Batch(IReadOnlyList<JsonObject> rows)
    {
        var arrays = new List<IArrowArray>();
        foreach (var name in Columns)
        {
            if (name == "vector")
            {
                var builder = new FixedSizeListArray.Builder(VectorItem, 1024);
                var values = (FloatArray.Builder)builder.ValueBuilder;
                foreach (var row in rows)
                {
                    var vector = row[name]!.AsArray();
                    if (vector.Count != 1024)
                        throw new InvalidDataException(
                            "Embedding does not fit the Vector table's 1024-dimensional schema."
                        );
                    builder.Append();
                    foreach (var value in vector)
                        values.Append((float)Sessions.SessionWait.Number(value)!.Value);
                }
                arrays.Add(builder.Build());
            }
            else if (Strings.Contains(name))
            {
                var builder = new StringArray.Builder();
                foreach (var row in rows)
                    if (row[name] is null)
                        builder.AppendNull();
                    else
                        builder.Append(VectorText.Text(row[name]));
                arrays.Add(builder.Build());
            }
            else
            {
                var builder = new DoubleArray.Builder();
                foreach (var row in rows)
                    if (row[name] is null)
                        builder.AppendNull();
                    else
                        builder.Append(Sessions.SessionWait.Number(row[name])!.Value);
                arrays.Add(builder.Build());
            }
        }
        return new(Schema, arrays, rows.Count);
    }

    internal async Task AddAsync(IReadOnlyList<JsonObject> rows, bool merge)
    {
        if (rows.Count == 0)
            return;
        using var batch = Batch(rows);
        if (merge)
            await table
                .MergeInsert("id")
                .WhenMatchedUpdateAll()
                .WhenNotMatchedInsertAll()
                .Execute(batch);
        else
            await table.Add(batch);
        MutationCompleted?.Invoke();
    }

    internal async Task<HashSet<string>> FactIdsAsync(params string[] sessions)
    {
        var predicate = "memory_kind = 'fact' AND block_id IS NOT NULL";
        if (sessions.Length > 0)
        {
            var names = sessions.Select(id => $"'{VectorRuntime.Escape(id)}'");
            predicate += $" AND session_id IN ({string.Join(',', names)})";
        }
        using var query = table.Query().Where(predicate).Select(new[] { "id" });
        using var batches = await query.ToBatches(maxBatchLength: 4096);
        var result = new HashSet<string>(StringComparer.Ordinal);
        await foreach (var batch in batches)
        {
            using (batch)
            {
                var ids = (StringArray)batch.Column(0);
                for (var i = 0; i < batch.Length; i++)
                    if (ids.GetString(i) is { } id)
                        result.Add(id);
            }
        }
        return result;
    }

    internal async Task DeleteAsync(string predicate)
    {
        await table.Delete(predicate);
        MutationCompleted?.Invoke();
    }

    internal async Task<IReadOnlyList<JsonObject>> SearchAsync(
        float[] vector,
        string? predicate,
        int limit
    )
    {
        var query = table.Query().NearestTo(vector).Limit(limit);
        if (predicate is not null)
            query = query.Where(predicate);
        var rows = await query
            .Select(Columns.Where(column => column != "vector").ToArray())
            .ToList();
        return rows.Select(row => JsonData.SerializeToNode(row)!.AsObject()).ToArray();
    }

    internal async Task MaintenanceAsync(double retentionHours, bool periodic)
    {
        var stats = await table.Stats();
        var versions = await table.ListVersions();
        var cutoff = DateTimeOffset.UtcNow.AddHours(-retentionHours);
        var old = versions.Count(version =>
            DateTimeOffset.Parse(
                version.Timestamp,
                System.Globalization.CultureInfo.InvariantCulture
            ) < cutoff
        );
        if (stats.FragmentStats?.NumSmallFragments >= 256 || old >= 512 || periodic && old > 0)
        {
            await table.Optimize(TimeSpan.FromHours(retentionHours), deleteUnverified: false);
            _ = await table.Stats();
            _ = await table.ListVersions();
        }
    }

    public void Dispose()
    {
        table?.Dispose();
        connection.Dispose();
    }
}
