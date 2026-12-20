using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Channels.WebUi;
using Foxwarm.Hosted.Metrics;
using Npgsql;

namespace Foxwarm.Hosted.Postgres.Logs;

internal sealed class PgTenantLogs : WebUiLogs
{
    internal const int MaxRows = 10_000;
    internal const int RecordBytes = 16 * 1024;
    private const int BatchSize = 64;
    private const string Fresh = "stored_at >= now() - interval '7 days'";
    private readonly TenantDb db;
    private readonly string identity;
    private readonly Channel<Entry> pending = Channel.CreateBounded<Entry>(new BoundedChannelOptions(256)
    {
        SingleReader = true,
        FullMode = BoundedChannelFullMode.DropOldest,
    }, _ => HostedMetrics.LogDropped());
    private readonly CancellationTokenSource stopping = new();
    private readonly Task writer;
    private sealed record Entry(long Time, byte[] Bytes);

    internal PgTenantLogs(TenantDb db) : base(poll: false)
    {
        this.db = db;
        identity = "pg:" + db.TenantId.ToString(CultureInfo.InvariantCulture);
        writer = WriteLoopAsync();
    }

    // Called under the MainLog capture lock, after whole-line masking. Never wait for I/O or space.
    internal void Record(DateTimeOffset time, string line)
    {
        var count = line.Length >= RecordBytes ? RecordBytes : Encoding.UTF8.GetByteCount(line);
        byte[] bytes;
        if (count < RecordBytes)
        {
            bytes = new byte[count + 1];
            Encoding.UTF8.GetBytes(line, bytes);
            bytes[count] = (byte)'\n';
        }
        else
        {
            ReadOnlySpan<byte> suffix = "[truncated]\n"u8;
            bytes = new byte[RecordBytes];
            Encoding.UTF8.GetEncoder().Convert(line.AsSpan(0, Math.Min(line.Length, RecordBytes)), bytes.AsSpan(0, RecordBytes - suffix.Length),
                true, out _, out var used, out _);
            suffix.CopyTo(bytes.AsSpan(used));
            Array.Resize(ref bytes, used + suffix.Length);
        }
        if (!pending.Writer.TryWrite(new(time.ToUnixTimeMilliseconds(), bytes)))
            HostedMetrics.LogDropped();
    }

    private async Task WriteLoopAsync()
    {
        var token = stopping.Token;
        try
        {
            while (await pending.Reader.WaitToReadAsync(token).ConfigureAwait(false))
            {
                var batch = new List<Entry>(BatchSize);
                while (batch.Count < BatchSize && pending.Reader.TryRead(out var entry))
                    batch.Add(entry);
                try
                {
                    await AppendAsync(batch, token).ConfigureAwait(false);
                    NotifyCommitted();
                }
                catch (Exception error)
                {
                    // Never report via Console here: that could feed the failed sink recursively.
                    HostedMetrics.LogDropped(batch.Count);
                    if (error is TenantFencedException || token.IsCancellationRequested)
                        break;
                    await Task.Delay(250, token).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        finally
        {
            pending.Writer.TryComplete();
            while (pending.Reader.TryRead(out _))
                HostedMetrics.LogDropped();
            stopping.Dispose();
        }
    }

    internal async Task StopAsync()
    {
        pending.Writer.TryComplete();
        if (await Task.WhenAny(writer, Task.Delay(500)).ConfigureAwait(false) != writer)
        {
            try { _ = stopping.CancelAsync(); }
            catch (ObjectDisposedException) { }
        }
        // A cancelled DB operation may still be settling. Its transaction is epoch-fenced;
        // never keep a retiring generation waiting for a failed log connection.
    }

    private Task<int> AppendAsync(List<Entry> batch, CancellationToken token) => db.WriteAsync(async (tx, ct) =>
    {
        // Only the generation's writer appends. The lease fence orders commits across generations.
        await tx.ExecuteAsync("""
            WITH tail AS (
                SELECT sequence, end_offset FROM tenant_logs WHERE tenant_id=$1 ORDER BY sequence DESC LIMIT 1
            ), records AS (
                SELECT * FROM unnest($2::bigint[], $3::bytea[]) WITH ORDINALITY AS r(ms, bytes, n)
            )
            INSERT INTO tenant_logs(tenant_id, sequence, end_offset, recorded_ms, line)
            SELECT $1, coalesce(t.sequence,0) + n,
                   coalesce(t.end_offset,0) + sum(octet_length(bytes)) OVER (ORDER BY n), ms, bytes
            FROM records LEFT JOIN tail t ON true
            """, ct, db.TenantId, batch.Select(r => r.Time).ToArray(),
            new NpgsqlParameter<byte[][]> { TypedValue = batch.Select(r => r.Bytes).ToArray() });
        return await tx.ExecuteAsync($"""
            DELETE FROM tenant_logs WHERE tenant_id=$1 AND (NOT ({Fresh}) OR sequence <=
                (SELECT max(sequence) - $2 FROM tenant_logs WHERE tenant_id=$1))
            """, ct, db.TenantId, MaxRows);
    }, token: token);

    internal override Task<LogWindow> Read(string direction = "latest", long? offset = null, string? fileId = null) =>
        ReadSafely(tx => ReadWindow(tx, direction, offset, fileId));

    private static LogFileResetException InvalidCursor() =>
        new("The log position is no longer available. Return to latest logs.");

    private LogWindow ReadWindow(PgTx tx, string direction, long? offset, string? fileId)
    {
        if (!string.IsNullOrEmpty(fileId) && identity != fileId)
            throw InvalidCursor();
        // The tail remains a high-water mark when all rows age out before the next append.
        using var bounds = tx.Command($"""
            SELECT (SELECT end_offset - octet_length(line) FROM tenant_logs WHERE tenant_id=$1 AND {Fresh}
                    ORDER BY sequence LIMIT 1),
                   (SELECT end_offset FROM tenant_logs WHERE tenant_id=$1 ORDER BY sequence DESC LIMIT 1)
            """, db.TenantId);
        long earliest, size;
        using (var reader = bounds.ExecuteReader())
        {
            reader.Read();
            size = reader.IsDBNull(1) ? 0 : reader.GetInt64(1);
            earliest = reader.IsDBNull(0) ? size : reader.GetInt64(0);
        }
        var position = offset ?? size;
        if (position < earliest || position > size)
            throw InvalidCursor();
        var end = direction == "after" ? Math.Min(size, position + WindowBytes) : direction == "before" ? position : size;
        var start = direction == "after" ? position : Math.Max(earliest, end - WindowBytes);
        var readStart = Math.Max(earliest, start - 1);
        var buffer = new byte[checked((int)(end - readStart))];
        using var command = tx.Command("""
            SELECT end_offset, line FROM tenant_logs WHERE tenant_id=$1 AND end_offset > $2 AND end_offset < $3
            ORDER BY end_offset
            """, db.TenantId, readStart, end + RecordBytes);
        using var rows = command.ExecuteReader();
        while (rows.Read())
        {
            var rowEnd = rows.GetInt64(0);
            var line = rows.GetFieldValue<byte[]>(1);
            var rowStart = rowEnd - line.Length;
            if (rowStart >= end) break;
            var from = Math.Max(readStart, rowStart);
            var to = Math.Min(end, rowEnd);
            line.AsSpan((int)(from - rowStart), (int)(to - from)).CopyTo(buffer.AsSpan((int)(from - readStart)));
        }
        return ByteWindow(identity, size, start, end, readStart, buffer, buffer.Length, earliest);
    }

    internal override Task<JsonObject> Seek(double time, string fileId) => ReadSafely(tx =>
    {
        if (fileId != identity) throw InvalidCursor();
        using var command = tx.Command($"""
            SELECT recorded_ms, end_offset - octet_length(line), min(recorded_ms) OVER (), max(recorded_ms) OVER ()
            FROM tenant_logs WHERE tenant_id=$1 AND {Fresh} ORDER BY abs(recorded_ms - $2::float8), sequence LIMIT 1
            """, db.TenantId, time);
        long ms, offset;
        using (var reader = command.ExecuteReader())
        {
            if (!reader.Read() || time < reader.GetInt64(2) || time > reader.GetInt64(3))
                throw new InvalidDataException("That time is outside the dated logs we could find. Try another time or browse older logs.");
            ms = reader.GetInt64(0);
            offset = reader.GetInt64(1);
        }
        return new JsonObject
        {
            ["window"] = ReadWindow(tx, "after", offset, fileId).Json(),
            ["locatedTime"] = DateTimeOffset.FromUnixTimeMilliseconds(ms).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
            ["approximate"] = true,
        };
    });

    // Keep connection and SQL diagnostics out of HTTP and realtime errors. Read all bounds
    // and bytes from one snapshot so concurrent pruning cannot punch a hole in a window.
    private async Task<T> ReadSafely<T>(Func<PgTx, T> read)
    {
        try { return await db.ReadAsync(read, snapshot: true).ConfigureAwait(false); }
        catch (Exception error) when (error is not (LogFileResetException or InvalidDataException))
        { throw new IOException("Unable to read logs."); }
    }
}
