using System.Globalization;
using System.Text;
using Foxwarm.Tools;

namespace Foxwarm.NodeApp;

// One UTF-8 file per day (`yyyy-MM-dd.log`), seven days kept, at most 5 MiB per file. Lines
// hold state transitions, error classes and call/exec IDs; callers never pass tokens,
// credential-bearing URLs, file contents or command output.
internal sealed class NodeAppLog : IDisposable
{
    internal const long FileLimit = 5 * 1024 * 1024;
    internal const int DaysKept = 7;

    private readonly string directory;
    private readonly Func<DateTimeOffset> clock;
    private readonly object gate = new();
    private Stream? file;
    private string? day;
    private bool limited;
    private bool disposed;

    internal NodeAppLog(string directory, Func<DateTimeOffset>? clock = null)
    {
        this.directory = directory;
        this.clock = clock ?? (() => DateTimeOffset.UtcNow);
    }

    internal void Write(string kind, string detail = "")
    {
        var now = clock();
        var line =
            now.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture)
            + " "
            + kind
            + (detail.Length == 0 ? "" : " " + detail.ReplaceLineEndings(" "))
            + "\n";
        lock (gate)
        {
            if (disposed)
                return;
            try
            {
                var today = now.UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
                if (today != day)
                    Open(today);
                if (file is null)
                    return;
                var bytes = Encoding.UTF8.GetBytes(line);
                if (file.Length + bytes.Length > FileLimit)
                {
                    if (!limited)
                    {
                        limited = true;
                        var notice = Encoding.UTF8.GetBytes(line[..24] + " log_limit_reached\n");
                        if (file.Length + notice.Length <= FileLimit + 64)
                            file.Write(notice);
                    }
                    return;
                }
                file.Write(bytes);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                // Logging never stops the app.
            }
        }
    }

    private void Open(string today)
    {
        file?.Dispose();
        file = null;
        day = today;
        limited = false;
        Directory.CreateDirectory(directory);
        Prune(today);
        file = AppendLogFile.Open(Path.Combine(directory, today + ".log"));
    }

    // Removes daily files older than DaysKept days.
    private void Prune(string today)
    {
        var oldest = DateTime.ParseExact(today, "yyyy-MM-dd", CultureInfo.InvariantCulture).AddDays(-(DaysKept - 1));
        foreach (var path in Directory.EnumerateFiles(directory, "????-??-??.log"))
            if (
                DateTime.TryParseExact(Path.GetFileNameWithoutExtension(path), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var date)
                && date < oldest
            )
                try
                {
                    File.Delete(path);
                }
                catch (IOException) { }
    }

    public void Dispose()
    {
        lock (gate)
        {
            disposed = true;
            file?.Dispose();
            file = null;
        }
    }
}
