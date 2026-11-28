using System.Text;
using System.Text.Json.Nodes;

namespace Foxwarm.Channels.WebUi;

// Only a tenant-owned storage context supplies a diagnostic sink. The same journal serves
// history and the realtime topic; a replica's process log is never a tenant history source.
internal interface ITenantLogStorage
{
    WebUiLogs LogView { get; }
    void RecordLog(DateTimeOffset time, string line);
}

internal abstract class WebUiLogs(int intervalMs = 250, bool poll = true) : IDisposable
{
    internal abstract Task<LogWindow> Read(string direction = "latest", long? offset = null, string? fileId = null);
    internal abstract Task<JsonObject> Seek(double time, string fileId);

    internal const int WindowBytes = 100 * 1024;
    internal const int CatchupBytes = 2 * WindowBytes;
    internal const int SocketBufferBytes = 512 * 1024;
    private readonly object gate = new();
    private readonly HashSet<Subscriber> subscribers = [];
    private Timer? timer;
    private bool running;
    private bool changedDuringRead;
    private bool disposed;

    private static bool Continuation(byte value) => (value & 0xc0) == 0x80;

    private static int Utf8End(byte[] buffer, int end)
    {
        if (end == 0)
            return end;
        var lead = end - 1;
        while (lead > 0 && Continuation(buffer[lead]) && end - lead < 4)
            lead--;
        var value = buffer[lead];
        var length =
            value is >= 0xf0 and <= 0xf4 ? 4
            : value is >= 0xe0 and <= 0xef ? 3
            : value is >= 0xc2 and <= 0xdf ? 2
            : 1;
        return lead + length > end ? lead : end;
    }

    protected static LogWindow ByteWindow(string current, long size, long start, long end, long readStart,
        byte[] buffer, int count, long earliest = 0)
    {
        var from = (int)(start - readStart);
        while (from < count && Continuation(buffer[from]))
            from++;
        var to = Math.Max(from, Utf8End(buffer, count));
        var content = buffer.AsSpan(from, to - from);
        var lines = content.Count((byte)10) + (content.Length > 0 && content[^1] != 10 ? 1 : 0);
        return new LogWindow(
            current,
            size,
            readStart + from,
            readStart + to,
            Encoding.UTF8.GetString(content),
            lines,
            readStart + from > earliest && (from == 0 || buffer[from - 1] != 10),
            content.Length > 0 && content[^1] != 10,
            end == size ? Math.Max(0, count - to) : 0,
            false
        ) { EarliestOffset = earliest };
    }

    private sealed class Subscriber(
        LogSubscription request,
        Action<JsonObject> emit,
        Func<bool> canSend
    )
    {
        internal readonly LogSubscription Request = request;
        internal readonly Action<JsonObject> Emit = emit;
        internal readonly Func<bool> CanSend = canSend;
        internal LogCursor? Cursor = request.Cursor;
        internal bool Initial = true,
            Stopped,
            Gap;
        internal long? LastSize;
    }

    internal Action Subscribe(LogSubscription request, Action<JsonObject> emit, Func<bool> canSend)
    {
        var subscriber = new Subscriber(request, emit, canSend);
        lock (gate)
        {
            if (disposed)
                return () => { };
            subscribers.Add(subscriber);
            Schedule(0);
        }
        return () =>
        {
            lock (gate)
            {
                subscriber.Stopped = true;
                subscribers.Remove(subscriber);
                CancelIfIdle();
            }
        };
    }

    // A database view has one local writer for this generation. Wake on committed data;
    // an idle subscription needs neither a timer nor a database transaction.
    protected void NotifyCommitted()
    {
        lock (gate)
        {
            if (running) changedDuringRead = true;
            else Schedule(0);
        }
    }

    private void Schedule(int? delay = null)
    {
        if (disposed || timer is not null || running || subscribers.Count == 0)
            return;
        timer = new Timer(_ => _ = Tick(), null, delay ?? intervalMs, Timeout.Infinite);
    }

    private async Task Tick()
    {
        Subscriber[] current;
        lock (gate)
        {
            timer?.Dispose();
            timer = null;
            if (running || disposed)
                return;
            running = true;
            changedDuringRead = false;
            current = subscribers.ToArray();
        }
        try
        {
            foreach (var subscriber in current)
            {
                lock (gate)
                    if (subscriber.Stopped || disposed)
                        continue;
                if (!subscriber.CanSend())
                {
                    subscriber.Gap = true;
                    continue;
                }
                if (subscriber.Gap)
                {
                    Emit(
                        subscriber,
                        "logs-gap",
                        "Some logs were not displayed. Return to latest logs."
                    );
                    subscriber.Stopped = true;
                    continue;
                }
                try
                {
                    if (subscriber.Initial && subscriber.Cursor is null)
                    {
                        var window = await Read();
                        Emit(subscriber, "logs-snapshot", window: window);
                        if (window.FileId is not null)
                            subscriber.Cursor = new(window.FileId, window.EndOffset);
                        subscriber.LastSize = window.Size;
                        subscriber.Initial = false;
                        continue;
                    }
                    if (subscriber.Cursor is null)
                    {
                        if (!(await Read()).Missing)
                        {
                            Emit(
                                subscriber,
                                "logs-reset",
                                "The log file became available. Return to latest logs."
                            );
                            subscriber.Stopped = true;
                        }
                        continue;
                    }
                    var next = await Read(
                        "after",
                        subscriber.Cursor.Offset,
                        subscriber.Cursor.FileId
                    );
                    if (next.Size - subscriber.Cursor.Offset > CatchupBytes)
                    {
                        Emit(
                            subscriber,
                            "logs-gap",
                            "Some logs were not displayed. Return to latest logs."
                        );
                        subscriber.Stopped = true;
                        continue;
                    }
                    if (
                        next.EndOffset > subscriber.Cursor.Offset
                        || subscriber.Initial
                        || next.Size != subscriber.LastSize
                    )
                    {
                        Emit(subscriber, "logs-delta", window: next);
                        subscriber.Cursor = new(next.FileId!, next.EndOffset);
                    }
                    subscriber.LastSize = next.Size;
                    subscriber.Initial = false;
                }
                catch (Exception error)
                {
                    Emit(
                        subscriber,
                        error is LogFileResetException ? "logs-reset" : "logs-error",
                        error.Message
                    );
                    subscriber.Stopped = true;
                }
            }
        }
        finally
        {
            lock (gate)
            {
                running = false;
                subscribers.RemoveWhere(s => s.Stopped);
                if (poll || changedDuringRead || subscribers.Any(s => s.Initial || s.Gap || s.Cursor?.Offset < s.LastSize))
                    Schedule();
            }
        }
    }

    private void Emit(
        Subscriber subscriber,
        string type,
        string? message = null,
        LogWindow? window = null
    )
    {
        lock (gate)
        {
            if (disposed || subscriber.Stopped || !subscribers.Contains(subscriber))
                return;
            var frame = new JsonObject { ["type"] = type, ["logsId"] = subscriber.Request.Id };
            if (message is not null)
                frame["message"] = message;
            if (window is not null)
                frame["window"] = window.Json();
            subscriber.Emit(frame);
        }
    }

    private void CancelIfIdle()
    {
        if (subscribers.Count == 0)
        {
            timer?.Dispose();
            timer = null;
        }
    }

    internal int SubscriberCount
    {
        get
        {
            lock (gate)
                return subscribers.Count;
        }
    }

    public void Dispose()
    {
        lock (gate)
        {
            disposed = true;
            foreach (var subscriber in subscribers)
                subscriber.Stopped = true;
            subscribers.Clear();
            CancelIfIdle();
        }
    }
}
