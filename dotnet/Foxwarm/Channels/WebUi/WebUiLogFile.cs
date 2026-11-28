using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Tools;

namespace Foxwarm.Channels.WebUi;

internal sealed class LogFileResetException(string message) : IOException(message);

internal sealed record LogCursor(string FileId, long Offset);

internal sealed record LogSubscription(string Id, LogCursor? Cursor = null);

internal sealed record LogWindow(
    string? FileId,
    long Size,
    long StartOffset,
    long EndOffset,
    string Text,
    int LineCount,
    bool StartsMidLine,
    bool EndsMidLine,
    int PendingBytes,
    bool Missing
)
{
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingDefault)]
    public long EarliestOffset { get; init; }

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        Encoder = JsonText.Encoder,
        TypeInfoResolver = MainJsonContext.Default,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    internal JsonObject Json() => JsonData.SerializeToNode(this, JsonOptions)!.AsObject();
}

// Source webuiLogs.ts: bounded byte windows, observed open-file lifetimes and a
// subscriber-owned, non-overlapping timer. No file index or whole-file reads.
internal sealed class WebUiLogFile(string filePath, int intervalMs = 250) : WebUiLogs(intervalMs)
{
    private readonly SemaphoreSlim reads = new(1);
    private string identity = "";
    private long generation;
    private long observedSize;
    private string Identify(OpenFileMetadata metadata)
    {
        if (metadata.Identity != identity || metadata.Size < observedSize)
            generation++;
        identity = metadata.Identity;
        observedSize = metadata.Size;
        return identity + ":" + generation.ToString(CultureInfo.InvariantCulture);
    }

    internal override async Task<LogWindow> Read(
        string direction = "latest",
        long? offset = null,
        string? fileId = null
    )
    {
        await reads.WaitAsync();
        try
        {
            return await ReadNow(direction, offset, fileId);
        }
        finally
        {
            reads.Release();
        }
    }

    private async Task<LogWindow> ReadNow(string direction, long? offset, string? fileId)
    {
        FileStream stream;
        try
        {
            stream = new FileStream(
                filePath,
                FileMode.Open,
                FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete,
                4096,
                FileOptions.Asynchronous | FileOptions.RandomAccess
            );
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            if (identity.Length > 0)
            {
                generation++;
                identity = "";
                observedSize = 0;
            }
            if (!string.IsNullOrEmpty(fileId))
                throw new LogFileResetException(
                    "The log file is no longer available. Return to latest logs."
                );
            return new(null, 0, 0, 0, "", 0, false, false, 0, true);
        }
        await using (stream)
        {
            var metadata = OpenFileMetadata.Read(stream.SafeFileHandle);
            var current = Identify(metadata);
            if (!string.IsNullOrEmpty(fileId) && current != fileId)
                throw new LogFileResetException("The log file changed. Return to latest logs.");
            var position = offset ?? metadata.Size;
            if (position < 0 || position > metadata.Size || position > 9007199254740991L)
                throw new LogFileResetException(
                    "The log position is no longer available. Return to latest logs."
                );
            var start =
                direction == "after"
                    ? position
                    : Math.Max(0, (direction == "before" ? position : metadata.Size) - WindowBytes);
            var end =
                direction == "after" ? Math.Min(metadata.Size, position + WindowBytes)
                : direction == "before" ? position
                : metadata.Size;
            var readStart = Math.Max(0, start - 1);
            var buffer = new byte[checked((int)(end - readStart))];
            var count = 0;
            while (count < buffer.Length)
            {
                var next = await RandomAccess.ReadAsync(
                    stream.SafeFileHandle,
                    buffer.AsMemory(count),
                    readStart + count
                );
                if (next == 0)
                    break;
                count += next;
            }
            var result = ByteWindow(current, metadata.Size, start, end, readStart, buffer, count);
            var after = OpenFileMetadata.Read(stream.SafeFileHandle);
            if (after.Size < metadata.Size || Identify(after) != current)
                throw new LogFileResetException(
                    "The log file changed during reading. Return to latest logs."
                );
            return result;
        }
    }

    internal static string Clean(string text) =>
        Regex.Replace(
            Regex.Replace(
                Regex.Replace(text, "\u001b\\][^\u0007\u001b]*(?:\u0007|\u001b\\\\)", ""),
                "\u001b\\[[0-?]*[ -/]*[@-~]",
                ""
            ),
            "[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]",
            ""
        );

    private static List<(double Time, long Offset)> Timestamps(LogWindow window)
    {
        List<(double, long)> records = [];
        var offset = window.StartOffset;
        var index = 0;
        foreach (var line in window.Text.Split('\n'))
        {
            if (!(index++ == 0 && window.StartsMidLine))
            {
                var text = Clean(line);
                var pretty = Regex.Match(
                    text,
                    @"^\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d{3}) ([+-]\d{4})\]"
                );
                double time = double.NaN;
                if (
                    pretty.Success
                    && DateTimeOffset.TryParseExact(
                        pretty.Groups[1].Value
                            + " "
                            + pretty.Groups[2].Value
                            + " "
                            + pretty.Groups[3].Value.Insert(3, ":"),
                        "yyyy-MM-dd HH:mm:ss.fff zzz",
                        CultureInfo.InvariantCulture,
                        DateTimeStyles.None,
                        out var date
                    )
                )
                    time = date.ToUnixTimeMilliseconds();
                else if (!pretty.Success && text.StartsWith('{'))
                {
                    try
                    {
                        if (
                            JsonNode.Parse(text)?["time"] is JsonValue value
                            && value.TryGetValue<double>(out var number)
                        )
                            time = number;
                    }
                    catch (JsonException) { }
                }
                if (double.IsFinite(time))
                    records.Add((time, offset));
            }
            offset += Encoding.UTF8.GetByteCount(line) + 1;
        }
        return records;
    }

    internal override async Task<JsonObject> Seek(double time, string fileId)
    {
        if (!double.IsFinite(time))
            throw new InvalidDataException("Choose a valid date and time.");
        var latest = await Read(fileId: fileId);
        (double Time, long Offset)? best = null;
        var earliest = double.PositiveInfinity;
        var latestTime = double.NegativeInfinity;
        void Consider(List<(double Time, long Offset)> records)
        {
            foreach (var record in records)
            {
                earliest = Math.Min(earliest, record.Time);
                latestTime = Math.Max(latestTime, record.Time);
                if (best is null || Math.Abs(record.Time - time) < Math.Abs(best.Value.Time - time))
                    best = record;
            }
        }
        Consider(Timestamps(latest));
        if (latest.StartOffset > 0)
            Consider(Timestamps(await Read("after", 0, fileId)));
        long low = 0,
            high = latest.Size;
        for (var probe = 0; probe < 20 && high - low > WindowBytes; probe++)
        {
            var middle = (low + high) / 2;
            var records = Timestamps(await Read("after", middle, fileId));
            Consider(records);
            if (records.Count == 0)
            {
                var nearby = Timestamps(await Read("before", middle, fileId));
                Consider(nearby);
                if (nearby.Count == 0)
                    break;
                if (nearby[^1].Time < time)
                    low = middle;
                else
                    high = middle;
            }
            else if (records[0].Time < time)
                low = middle;
            else
                high = middle;
        }
        if (best is null)
            throw new InvalidDataException(
                "No full dates were found near that time. Older entries without dates can still be browsed."
            );
        if (time < earliest || time > latestTime)
            throw new InvalidDataException(
                "That time is outside the dated logs we could find. Try another time or browse older logs."
            );
        Consider(
            Timestamps(
                await Read("after", Math.Max(0, best.Value.Offset - WindowBytes / 2), fileId)
            )
        );
        var window = await Read("after", best.Value.Offset, fileId);
        return new()
        {
            ["window"] = window.Json(),
            ["locatedTime"] = DateTimeOffset
                .FromUnixTimeMilliseconds((long)best.Value.Time)
                .ToUniversalTime()
                .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
            ["approximate"] = true,
        };
    }

}
