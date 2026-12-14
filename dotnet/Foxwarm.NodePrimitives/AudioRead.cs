using System.Text.Json.Nodes;

namespace Foxwarm.Audio;

/// <summary>
/// The `read` tool's answer for an audio file: the clip as inline audio when it is within the
/// per-clip limits, otherwise its size and duration with a hint to cut a segment. Shared by
/// Main's workspace and target reads and the .NET Node's file tools.
/// </summary>
internal static class AudioRead
{
    /// <summary>Returns null when the file is not a supported audio clip.</summary>
    /// <param name="readAt">Reads up to <c>count</c> bytes at an offset (one window at most).</param>
    /// <param name="readAll">Reads the whole file; called only for a clip within the limits.</param>
    internal static async Task<JsonObject?> TryAsync(
        string display,
        long size,
        Func<long, int, Task<byte[]>> readAt,
        Func<Task<byte[]>> readAll
    )
    {
        // Other files cost no read beyond the header the caller already has.
        if (
            size < AudioClip.HeaderBytes
            || !AudioClip.MaybeAudio(await readAt(0, AudioClip.HeaderBytes))
        )
            return null;
        var head = await readAt(0, (int)Math.Min(size, AudioClip.WindowBytes));
        var tail =
            size <= head.Length
                ? head
                : await readAt(size - AudioClip.WindowBytes, AudioClip.WindowBytes);
        var probe = AudioClip.Inspect(head, tail, size);
        if (probe is null)
            return null;
        // Some durations (MP3 without a frame count) need the whole clip; read it when it is
        // within the byte limit.
        byte[]? all = null;
        if (probe.DurationMs is null && size > head.Length && size <= AudioClip.MaxClipBytes)
        {
            all = await readAll();
            probe = AudioClip.Inspect(all) ?? probe;
        }
        var duration = probe.DurationMs ?? AudioClip.EstimateMs(size);
        var shown = (probe.DurationMs is null ? "about " : "") + AudioClip.FormatDuration(duration);
        if (AudioClip.LimitProblem(size, probe.DurationMs) is { } problem)
            return new JsonObject
            {
                ["output"] =
                    $"Audio file {display} ({probe.MimeType}, {AudioClip.FormatSize(size)}, {shown}) was not loaded: {problem}. "
                    + "Cut a shorter segment and read that instead, for example "
                    + $"`ffmpeg -ss 0 -t 600 -i {Quote(display)} -c copy segment{Extension(probe.MimeType)}`.",
            };
        var bytes = all ?? (size <= head.Length ? head : await readAll());
        return new JsonObject
        {
            ["output"] = $"[Audio loaded: {display}, {shown}]",
            ["mimeType"] = probe.MimeType,
            ["sizeBytes"] = bytes.LongLength,
            ["inlineData"] = new JsonObject
            {
                ["mimeType"] = probe.MimeType,
                ["data"] = Convert.ToBase64String(bytes),
                ["name"] = Path.GetFileName(display.Replace('\\', '/')),
                ["path"] = display,
            },
        };
    }

    /// <summary>The same answer for a local file.</summary>
    internal static async Task<JsonObject?> TryFileAsync(
        string path,
        string display,
        CancellationToken token
    )
    {
        await using var stream = new FileStream(
            path,
            FileMode.Open,
            FileAccess.Read,
            FileShare.ReadWrite | FileShare.Delete,
            65536,
            FileOptions.Asynchronous
        );
        var size = stream.Length;
        return await TryAsync(
            display,
            size,
            async (offset, count) =>
            {
                var buffer = new byte[count];
                stream.Position = offset;
                var read = await stream.ReadAtLeastAsync(buffer, count, false, token);
                return read == count ? buffer : buffer[..read];
            },
            async () =>
            {
                stream.Position = 0;
                using var all = new MemoryStream();
                await stream.CopyToAsync(all, token);
                return all.ToArray();
            }
        );
    }

    private static string Quote(string path) =>
        path.Any(character => char.IsWhiteSpace(character) || "'\"$`\\".Contains(character))
            ? "'" + path.Replace("'", "'\\''") + "'"
            : path;

    private static string Extension(string mime) =>
        mime switch
        {
            "audio/wav" => ".wav",
            "audio/mpeg" => ".mp3",
            "audio/mp4" => ".m4a",
            "audio/webm" => ".webm",
            _ => ".ogg",
        };
}
