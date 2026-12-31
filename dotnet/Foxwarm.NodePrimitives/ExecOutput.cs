using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Tools;

namespace Foxwarm.Tools;

internal static class ExecOutput
{
    private sealed record Capture(
        string Text,
        bool Empty,
        bool EndedWithLf,
        bool Truncated,
        bool Oversized = false,
        long? Size = null,
        bool Converted = false,
        string[]? Notes = null,
        int OmittedLines = 0
    );

    internal const string MissingStatusError = "Process exited but no status file was written.";

    internal static string? Text(JsonObject entry, string key) =>
        entry[key] is JsonValue scalar && scalar.TryGetValue<string>(out var text) ? text : null;

    internal static double Number(JsonNode? value) =>
        value is not JsonValue scalar ? double.NaN
        : scalar.TryGetValue<double>(out var number) ? number
        : scalar.TryGetValue<long>(out var integer) ? integer
        : scalar.TryGetValue<int>(out var small) ? small
        : double.NaN;

    private const int FullCaptureBytes = 1048576;
    private const string ConversionNote =
        "Foxwarm \\xNN placeholders above are display conversions, not literal command output.";

    internal static (double Seconds, string? Warning) Timeout(JsonNode? value)
    {
        if (value is null)
            return (15, null);
        var seconds = Number(value);
        if (!double.IsFinite(seconds))
            throw new InvalidDataException("timeout must be a number between 1 and 60 seconds");
        if (seconds < 1)
            throw new InvalidDataException("timeout must be between 1 and 60 seconds");
        return seconds > 60
            ? (
                60,
                $"WARNING: Requested timeout {seconds.ToString(CultureInfo.InvariantCulture)}s exceeds the 60s maximum; using 60s."
            )
            : (seconds, null);
    }

    internal sealed record Files(
        Func<string, Task<long>> Size,
        Func<string, long, int, Task<byte[]>> Read
    );

    internal static readonly Files NativeFiles = new(
        path => Task.FromResult(new FileInfo(path).Length),
        async (path, offset, count) =>
        {
            await using var file = new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.ReadWrite,
                65536,
                FileOptions.Asynchronous
            );
            file.Position = offset;
            var bytes = new byte[count];
            await file.ReadExactlyAsync(bytes);
            return bytes;
        }
    );

    // Reads the wrapper's cwd and status files. The Windows wrapper publishes each by renaming a
    // finished file, and the rename can still hold the file with delete access when the name
    // appears. A reader that doesn't share delete access then fails with a sharing violation.
    internal static async Task<string> ReadSidecarText(string path)
    {
        await using var file = new FileStream(
            path,
            FileMode.Open,
            FileAccess.Read,
            FileShare.ReadWrite | FileShare.Delete,
            4096,
            FileOptions.Asynchronous
        );
        using var reader = new StreamReader(file);
        return await reader.ReadToEndAsync();
    }

    private static string TrimSpace(string value) =>
        value.Trim(
            '\u0009',
            '\u000a',
            '\u000b',
            '\u000c',
            '\u000d',
            '\u0020',
            '\u00a0',
            '\u1680',
            '\u2000',
            '\u2001',
            '\u2002',
            '\u2003',
            '\u2004',
            '\u2005',
            '\u2006',
            '\u2007',
            '\u2008',
            '\u2009',
            '\u200a',
            '\u2028',
            '\u2029',
            '\u202f',
            '\u205f',
            '\u3000',
            '\ufeff'
        );

    private static async Task<Capture> CaptureLog(
        JsonObject entry,
        bool partial,
        Files? files = null
    )
    {
        try
        {
            files ??= NativeFiles;
            var path = Text(entry, "logPath")!;
            var size = await files.Size(path);
            async Task<byte[]> Read(long offset, int count)
            {
                var bytes = await files.Read(path, offset, count);
                if (bytes.Length != count)
                    throw new EndOfStreamException("Command output read was incomplete.");
                return bytes;
            }
            if (size == 0)
                return new(
                    partial ? "(Command started, no output yet)" : "(No output)",
                    true,
                    false,
                    false
                );
            var maximum = partial ? 4000 : 20000;
            string text;
            bool ended;
            var converted = false;
            if (size > FullCaptureBytes)
            {
                var head = await Read(0, 5000);
                var tail = await Read(size - 5000, 5000);
                ended = tail[^1] == 10;
                var sample = BoundedTextExcerpt.AnalyzeSamples(head, tail);
                if (sample.Binary)
                    return new(
                        BoundedTextExcerpt.BinaryPreview(head, tail, size, "oversized binary log")
                            + (partial ? "\n...(truncated)" : ""),
                        false,
                        ended,
                        true,
                        true,
                        size
                    );
                converted = sample.Escaped > 0;
                text =
                    sample.Head
                    + $"\n[foxwarm: oversized log middle omitted; showing bounded head and tail samples from a {size}-byte file{(converted ? $"; escaped {sample.Escaped} byte(s)" : "")}]\n"
                    + sample.Tail;
            }
            else
            {
                var bytes = await Read(0, (int)size);
                text = Encoding.UTF8.GetString(bytes);
                ended = text.EndsWith('\n');
            }
            var excerpt = ExecDisplay.Truncate(
                text,
                maximum,
                text.Length > maximum,
                size > FullCaptureBytes
                    ? "this oversized log sample is too long"
                    : "this file is too long"
            );
            if (
                !partial
                && size <= FullCaptureBytes
                && !excerpt.Truncated
                && Math.Ceiling(text.Sum(character => character < 128 ? 0.33 : 1)) > 10000
            )
                excerpt = ExecDisplay.Truncate(text, 10000, true);
            text = excerpt.Text;
            var truncated = excerpt.Truncated || size > FullCaptureBytes;
            if (partial && truncated)
                text += (text.EndsWith('\n') ? "" : "\n") + "...(truncated)";
            return new(
                text,
                false,
                ended,
                truncated,
                size > FullCaptureBytes,
                size,
                converted,
                excerpt.Notes,
                excerpt.OmittedLines
            );
        }
        catch (Exception error)
            when (files is not null
                && !ReferenceEquals(files, NativeFiles)
                && error
                    is IOException
                        or InvalidOperationException
                        or OperationCanceledException
                        or System.Text.Json.JsonException
            )
        {
            return new("(Command output unavailable)", true, false, true);
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            return new(
                partial ? "(Command started, no output yet)" : "(No output)",
                true,
                false,
                false
            );
        }
    }

    // The completion time a Unix exec wrapper wrote to its status file. BSD date, as on
    // macOS, has no sub-second format, so there the wrapper writes whole seconds; the status
    // file's modification time, set by that same write, then supplies the milliseconds.
    // Without them a sub-second command would appear to finish before it started.
    internal static string WrapperFinishedAt(string written, string statusPath)
    {
        if (
            written.Length != 20
            || !DateTimeOffset.TryParseExact(
                written,
                "yyyy-MM-dd'T'HH:mm:ss'Z'",
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal,
                out var seconds
            )
        )
            return written;
        DateTime modified;
        try
        {
            modified = File.GetLastWriteTimeUtc(statusPath);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return written;
        }
        var offset = modified - seconds.UtcDateTime;
        return offset >= TimeSpan.Zero && offset < TimeSpan.FromSeconds(2)
            ? new DateTimeOffset(modified, TimeSpan.Zero).ToString(
                "yyyy-MM-dd'T'HH:mm:ss.fff'Z'",
                CultureInfo.InvariantCulture
            )
            : written;
    }

    internal static string CompletedDuration(JsonObject entry, JsonObject status)
    {
        var duration = Number(status["durationMs"]);
        if (status.ContainsKey("durationMs"))
            return ExecDuration.Format(duration) ?? "unknown";
        if (
            status["finishedAtIsEstimated"]?.GetValue<bool>() == true
            || Text(status, "error") == MissingStatusError
        )
            return "unknown";
        return DateTimeOffset.TryParse(
            Text(status, "finishedAt"),
            CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal,
            out var finished
        )
            ? ExecDuration.Format(finished.ToUnixTimeMilliseconds() - Number(entry["startedAt"]))
                ?? "unknown"
            : "unknown";
    }

    // `outcome` receives the display facts of ExecPlacement.AddOutcome beside the model's text.
    internal static async Task<string> Foreground(
        JsonObject entry,
        JsonObject status,
        string? warning,
        Files? files = null,
        JsonObject? outcome = null
    )
    {
        var output = await CaptureLog(entry, false, files);
        if (outcome is not null)
        {
            outcome["state"] = entry["stopRequestedAt"] is not null ? "stopped" : "completed";
            outcome["exitCode"] = status["exitCode"]?.DeepClone();
            outcome["outputTruncated"] = output.Truncated && !output.Empty;
            outcome["omittedLines"] = output.OmittedLines;
        }
        var lines = new List<string>
        {
            "---",
            "Exit code: " + (status["exitCode"]?.ToJsonText() ?? "unknown"),
            "Duration: " + CompletedDuration(entry, status),
        };
        if (StoppedLocally(entry))
            lines.Add(StoppedLocallyText + ".");
        if (Text(status, "error") is { } error)
            lines.Add("Error: " + error);
        if (warning is not null)
            lines.Add(warning);
        if (output.Truncated)
        {
            lines.Add("Command output saved to: " + Text(entry, "logPath"));
            lines.Add("Output was shortened for inline display.");
        }
        if (output.Oversized)
            lines.Add($"Original log size: {output.Size} bytes.");
        else if (output.Notes is not null)
            lines.AddRange(output.Notes);
        if (!output.Empty && !output.EndedWithLf)
            lines.Add("Original command output had no trailing newline.");
        if (output.Converted)
            lines.Add(ConversionNote);
        return output.Text + (output.Text.EndsWith('\n') ? "" : "\n") + string.Join('\n', lines);
    }

    // The receipt's first line names the execId, because a collapsed WebUI card shows only its
    // first lines; the partial output follows directly, then the metadata footer.
    internal static async Task<string> BackgroundOutput(
        JsonObject entry,
        double seconds,
        string? warning,
        bool stopped,
        long? now = null,
        string? waitEndedBy = null,
        Files? files = null,
        JsonObject? outcome = null
    )
    {
        var output = await CaptureLog(entry, true, files);
        if (outcome is not null)
        {
            // The log still grows, so the lines left out aren't counted.
            outcome["state"] = "background";
            outcome["outputTruncated"] = output.Truncated && !output.Empty;
        }
        var elapsed =
            ExecDuration.Format(
                (now ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
                    - Number(entry["startedAt"])
            ) ?? "an unknown time";
        var external = entry["externalOwner"] is JsonObject;
        var header =
            $"[{Text(entry, "id")}] "
            + (
                stopped && !external
                    ? $"{waitEndedBy ?? "Stop or Run queued"} ended the wait after {elapsed}; the command is still running in the background."
                    : $"Still running after {elapsed}, moved to background."
            )
            + (
                !output.Empty ? " Output so far:"
                : output.Truncated ? " Output so far is unavailable."
                : " No output yet."
            );
        var notice = external
            ? "Use foxwarm_exec_result within this same MCP context to retrieve results."
            : stopped
                ? "The command was already started and was not killed. Completion will be reported separately."
            : "Its completion will be reported in a later message. Avoid busy-polling it with repeated status checks or sleep commands; do other work meanwhile, or wait for that message.";
        var lines = new List<string> { "---", notice };
        if (!output.Empty && !output.EndedWithLf)
            lines.Add("Partial output captured so far had no trailing newline.");
        if (warning is not null)
            lines.Add(warning);
        if (Text(entry, "nodeId") is { Length: > 0 } node && node != "master")
            lines.Add($"Node: `{node}`");
        if (!entry.ContainsKey("backend") && entry["pid"] is not null)
        {
            lines.Add("PID: " + Number(entry["pid"]).ToString(CultureInfo.InvariantCulture));
            lines.Add(await ProcessTree((int)Number(entry["pid"])));
        }
        lines.Add("Log file: " + Text(entry, "logPath"));
        if (output.Oversized)
            lines.Add($"Original log size: {output.Size} bytes.");
        if (output.Converted)
            lines.Add(ConversionNote);
        var body = output.Empty
            ? ""
            : output.Text + (output.Text.EndsWith('\n') ? "" : "\n");
        return header + "\n" + body + string.Join('\n', lines);
    }

    internal static async Task<string> ResolvedCwd(JsonObject entry)
    {
        try
        {
            var cwd = TrimSpace(await ReadSidecarText(Text(entry, "cwdPath")!));
            return cwd.Length > 0 ? cwd : Text(entry, "initialCwd")!;
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            return Text(entry, "initialCwd")!;
        }
    }

    internal static async Task<JsonObject> Result(
        JsonObject entry,
        JsonObject? status,
        string output,
        bool programmatic,
        Files? files = null,
        Action<long>? charge = null
    )
    {
        var result = new JsonObject { ["output"] = output };
        if (!programmatic)
            return result;
        result["status"] = status is null ? "running" : "completed";
        if (status is not null)
            result["exitCode"] = status["exitCode"]?.DeepClone();
        result["execId"] = Text(entry, "id");
        result["logPath"] = Text(entry, "logPath");
        var charging = false;
        try
        {
            files ??= NativeFiles;
            var path = Text(entry, "logPath")!;
            var size = await files.Size(path);
            result["sizeBytes"] = size;
            result["truncated"] = size > FullCaptureBytes;
            if (size <= FullCaptureBytes)
            {
                try
                {
                    charging = true;
                    charge?.Invoke(checked(8 * size + 65536));
                    charging = false;
                    var bytes = await files.Read(path, 0, (int)size);
                    if (bytes.Length != size)
                        throw new EndOfStreamException("Command output read was incomplete.");
                    result["content"] = Encoding.UTF8.GetString(bytes);
                }
                catch (EndOfStreamException)
                {
                    result["truncated"] = true;
                }
            }
        }
        catch (Exception error)
            when (!charging
                && files is not null
                && !ReferenceEquals(files, NativeFiles)
                && error
                    is IOException
                        or InvalidOperationException
                        or OperationCanceledException
                        or System.Text.Json.JsonException
            )
        {
            result["truncated"] = true;
        }
        catch (Exception error)
            when (!charging && error is FileNotFoundException or DirectoryNotFoundException)
        {
            result["truncated"] = true;
        }
        return result;
    }

    private static string Compact(string value) => Regex.Replace(value, "\\s+", " ").Trim();

    // A Node host's local Stop marks its entry with stopSource "local"; Main's records never do.
    internal const string StoppedLocallyText = "Stopped on this computer";

    private static bool StoppedLocally(JsonObject entry) =>
        entry["stopRequestedAt"] is not null && Text(entry, "stopSource") == "local";

    internal static string CommandPreview(string? value)
    {
        var command = Compact(value ?? "");
        if (command.Length > 100)
        {
            const string marker = "...[foxwarm: command middle omitted]...";
            var head = (int)Math.Ceiling((100 - marker.Length) * 0.6);
            command = command[..head] + marker + command[^(100 - marker.Length - head)..];
        }
        return command.Replace("`", "\\`", StringComparison.Ordinal);
    }

    // A completion event stays in history as ordinary input, so its output excerpt is much
    // smaller than a foreground result: one ranged read of the log's last 4,096 bytes, of
    // which at most the last 40 lines are shown (roughly 1k tokens per event at most). That
    // covers typical test summaries, compiler errors and stack-trace ends; the log keeps the rest.
    internal const int CompletionTailBytes = 4096;
    internal const int CompletionTailLines = 40;
    private const int LongLineCharacters = 550;
    private const int LongLineKeep = 250;

    // The event's first line names the execId and outcome, matching the background receipt.
    internal static async Task<string> Completion(
        JsonObject entry,
        JsonObject status,
        Files? files = null
    )
    {
        var node = Text(entry, "nodeId");
        var error = Text(status, "error");
        var duration = CompletedDuration(entry, status);
        var state =
            StoppedLocally(entry) ? StoppedLocallyText
            : entry["stopRequestedAt"] is not null ? "Stopped on request"
            : error?.StartsWith("Execution lost:", StringComparison.Ordinal) == true ? "Lost"
            : "Finished";
        var lines = new List<string>
        {
            $"[{Text(entry, "id")}] {state}: exit code {status["exitCode"]?.ToJsonText() ?? "unknown"}, {(duration == "unknown" ? "duration unknown" : duration)}",
        };
        if (error is not null)
            lines.Add("Error: " + error);
        lines.Add($"command: `{CommandPreview(Text(entry, "command"))}`");
        if (node is not null && node != "master")
            lines.Add($"Node: `{node}`");
        var tail = await CompletionTail(entry, files ?? NativeFiles);
        var body = tail.Body ?? tail.Placeholder + "\n";
        var footer = new List<string> { "---" };
        footer.AddRange(tail.Notes);
        footer.Add("Log file: " + Text(entry, "logPath"));
        return string.Join('\n', lines)
            + "\n"
            + body
            + (body.EndsWith('\n') ? "" : "\n")
            + string.Join('\n', footer);
    }

    private sealed record Tail(
        string? Body,
        string? Placeholder,
        bool Partial,
        IReadOnlyList<string> Notes
    );

    private static async Task<Tail> CompletionTail(JsonObject entry, Files files)
    {
        long size;
        byte[] window;
        try
        {
            var path = Text(entry, "logPath") ?? throw new IOException("No command log.");
            size = await files.Size(path);
            if (size == 0)
                return new(null, "(No output)", false, []);
            var count = (int)Math.Min(size, CompletionTailBytes);
            window = await files.Read(path, size - count, count);
            if (window.Length != count)
                throw new EndOfStreamException("Command output read was incomplete.");
        }
        catch (Exception error)
            when (error
                    is IOException
                        or UnauthorizedAccessException
                        or InvalidOperationException
                        or OperationCanceledException
                        or System.Text.Json.JsonException
            )
        {
            // A missing or unreadable log is not evidence of empty output.
            return new(null, "(Command output unavailable)", true, []);
        }
        var start = 0;
        var cut = size > window.Length;
        if (cut)
        {
            // The window starts inside a line; drop that fragment when a whole line follows.
            var first = Array.IndexOf(window, (byte)'\n');
            if (first >= 0 && first < window.Length - 1)
                start = first + 1;
        }
        var endsWithLf = window[^1] == '\n';
        var found = 0;
        for (var index = window.Length - (endsWithLf ? 2 : 1); index >= start; index--)
        {
            if (window[index] != '\n')
                continue;
            if (++found == CompletionTailLines)
            {
                start = index + 1;
                break;
            }
        }
        if (start == 0 && cut)
            // One line longer than the window: skip a split UTF-8 sequence at its start.
            while (start < Math.Min(3, window.Length) && window[start] is >= 0x80 and <= 0xbf)
                start++;
        var selected = window[start..];
        var partial = selected.Length < size;
        var notes = new List<string>();
        var sample = BoundedTextExcerpt.AnalyzeSamples(selected, []);
        if (sample.Binary)
        {
            var preview = selected.AsSpan(Math.Max(0, selected.Length - 64));
            return new(
                $"[foxwarm: command output appears binary; showing a hexadecimal preview of its last {preview.Length} bytes from a {size}-byte log]\nTail ({preview.Length} bytes): {Convert.ToHexStringLower(preview)}\n[foxwarm: raw binary content omitted; the log file is unchanged]\n",
                null,
                true,
                [$"Original log size: {size} bytes."]
            );
        }
        var (text, shortened) = ShortenLongLines(sample.Head);
        if (partial)
        {
            var shown = text.Length == 0 ? 0 : text.Split('\n').Length - (endsWithLf ? 1 : 0);
            notes.Add(
                $"Output above is the last {shown} line(s), {selected.Length} of {size} bytes; earlier output is omitted."
            );
        }
        if (shortened > 0)
            notes.Add(
                "Foxwarm placeholders above (line-too-long placeholders) are not original output content."
            );
        if (!endsWithLf)
            notes.Add("Original command output had no trailing newline.");
        if (sample.Escaped > 0)
            notes.Add(ConversionNote);
        return new(text, null, partial, notes);
    }

    private static (string Text, int Shortened) ShortenLongLines(string text)
    {
        var lines = text.Split('\n');
        var shortened = 0;
        for (var index = 0; index < lines.Length; index++)
        {
            var info = new System.Globalization.StringInfo(lines[index]);
            if (info.LengthInTextElements <= LongLineCharacters)
                continue;
            shortened++;
            var length = info.LengthInTextElements;
            lines[index] =
                info.SubstringByTextElements(0, LongLineKeep)
                + $"...[foxwarm: line too long ({length} chars)]..."
                + info.SubstringByTextElements(length - LongLineKeep);
        }
        return (string.Join('\n', lines), shortened);
    }

    private static async Task<string> ProcessTree(int root)
    {
        var heading =
            $"Process tree (best-effort live snapshot; managed shell-script root PID {root}):";
        try
        {
            var start = new ProcessStartInfo(OperatingSystem.IsWindows() ? "powershell.exe" : "ps")
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
            };
            foreach (
                var argument in OperatingSystem.IsWindows()
                    ? new[]
                    {
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $items = @(Get-CimInstance Win32_Process | ForEach-Object { [PSCustomObject]@{pid=[int]$_.ProcessId;parentPid=[int]$_.ParentProcessId;cmdline=$(if ($_.CommandLine) {[string]$_.CommandLine} else {[string]$_.Name})} }); ConvertTo-Json -InputObject $items -Compress",
                    }
                    : new[] { "-A", "-o", "pid=", "-o", "ppid=", "-o", "command=" }
            )
                start.ArgumentList.Add(argument);
            using var process =
                Process.Start(start) ?? throw new IOException("Process inspection failed");
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            string output;
            try
            {
                var buffer = new char[1048577];
                var count = 0;
                var errors = process.StandardError.ReadToEndAsync(timeout.Token);
                while (count < buffer.Length)
                {
                    var read = await process.StandardOutput.ReadAsync(
                        buffer.AsMemory(count),
                        timeout.Token
                    );
                    if (read == 0)
                        break;
                    count += read;
                }
                if (count > 1048576)
                    throw new IOException("Process snapshot exceeded limit");
                await process.WaitForExitAsync(timeout.Token);
                await errors;
                if (process.ExitCode != 0)
                    throw new IOException("Process inspection failed");
                output = new string(buffer, 0, count);
            }
            finally
            {
                if (!process.HasExited)
                    process.Kill(true);
            }
            var items = new Dictionary<int, (int Parent, string Command)>();
            if (OperatingSystem.IsWindows())
            {
                var parsed = JsonNode.Parse(output);
                foreach (
                    var item in (parsed as JsonArray ?? new JsonArray(parsed)).OfType<JsonObject>()
                )
                    items.TryAdd(
                        (int)Number(item["pid"]),
                        ((int)Number(item["parentPid"]), Text(item, "cmdline") ?? "")
                    );
            }
            else
                foreach (var line in output.Split('\n'))
                {
                    var match = Regex.Match(line, "^\\s*(\\d+)\\s+(\\d+)\\s*(.*)$");
                    if (match.Success)
                        items.TryAdd(
                            int.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture),
                            (
                                int.Parse(match.Groups[2].Value, CultureInfo.InvariantCulture),
                                match.Groups[3].Value
                            )
                        );
                }
            if (!items.ContainsKey(root))
                return heading
                    + "\n(Process tree unavailable: the root process was no longer visible during inspection.)";
            var lines = new List<string>();
            var visited = new HashSet<int>();
            var pending = new Stack<(int Pid, int Depth)>();
            pending.Push((root, 0));
            while (pending.TryPop(out var current))
            {
                if (!visited.Add(current.Pid))
                    continue;
                if (lines.Count < 40)
                {
                    var command = Compact(items[current.Pid].Command);
                    if (command.Length == 0)
                        command = "[cmdline unavailable]";
                    var characters = command.EnumerateRunes().ToArray();
                    if (characters.Length > 100)
                        command =
                            string.Concat(characters.Take(99).Select(value => value.ToString()))
                            + "…";
                    lines.Add(
                        new string(' ', Math.Min(current.Depth * 2, 20))
                            + $"PID {current.Pid}: {command}"
                    );
                }
                foreach (
                    var child in items
                        .Where(pair => pair.Value.Parent == current.Pid)
                        .OrderByDescending(pair => pair.Key)
                )
                    pending.Push((child.Key, current.Depth + 1));
            }
            if (visited.Count > 40)
                lines.Add(
                    $"[foxwarm: {visited.Count - 40} additional descendant process(es) omitted]"
                );
            return heading + "\n" + string.Join('\n', lines);
        }
        catch (Exception)
        {
            return heading
                + "\n(Process tree unavailable: process inspection failed or is unsupported on this platform.)";
        }
    }
}
