using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Timers;

internal sealed class TimerStoreUnavailableException(string message) : IOException(message);

internal sealed class TimerCommittedException(string id, Exception error)
    : IOException(
        "Timer store committed, but a later durability step failed. Future registration reflects the committed store; an already started delivery is not reversed.",
        error
    )
{
    internal string TimerId { get; } = id;
}

internal sealed partial class MainTimers : IAsyncDisposable
{
    private readonly Foxwarm.Storage.IStateDocument file;
    private readonly Func<JsonObject, TimeZoneInfo, CancellationToken, Task<JsonObject?>> deliver;
    private readonly RuntimeTimeZone clock;
    private readonly CancellationTokenSource scriptShutdown = new();
    private readonly object gate = new();
    private readonly SemaphoreSlim saveLane = new(1, 1);
    private readonly Dictionary<string, TimerRecord> records = new(StringComparer.Ordinal);
    private readonly HashSet<Task> deliveries = [];
    private readonly Dictionary<string, Task> scriptInvocations = new(StringComparer.Ordinal);
    private readonly HashSet<Task> clocks = [];
    private JsonObject document = new() { ["timers"] = new JsonArray() };
    private volatile string? unavailable;
    private bool loaded;
    private volatile bool running,
        closed;
    internal Action<AtomicJsonWriteStage>? WriteStage { get; set; }
    internal Func<string, Task>? BeforeDelivery { get; set; }

    /// <summary>The key a stored model selection is reported under, such as its canonical key.</summary>
    internal Func<string, string>? ReportedModel { get; set; }
    internal Action<string, Exception?>? Diagnostic { get; set; }

    /// <summary>Raised after a committed store change, including recorded run results.</summary>
    internal event Action? Changed;
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        Encoder = JsonText.Encoder,
        MaxDepth = int.MaxValue,
    };
    private static readonly JsonDocumentOptions ReadOptions = new() { MaxDepth = int.MaxValue };

    internal MainTimers(string root, Func<JsonObject, Task> deliver, RuntimeTimeZone? clock = null)
        : this(
            new Foxwarm.Storage.FileStateDocuments(root),
            async (row, _, _) =>
            {
                await deliver(row);
                return null;
            },
            clock ?? new()
        ) { }

    internal MainTimers(
        Foxwarm.Storage.IStateDocuments documents,
        Func<JsonObject, TimeZoneInfo, CancellationToken, Task<JsonObject?>> reporting,
        RuntimeTimeZone clock
    )
    {
        file = documents.Open(
            Foxwarm.Storage.StateDocumentName.Timers,
            new(stage => WriteStage?.Invoke(stage))
        );
        deliver = reporting;
        this.clock = clock;
    }

    internal string? Unavailable => unavailable;

    internal async Task LoadAsync()
    {
        await saveLane.WaitAsync();
        try
        {
            if (loaded)
                return;
            loaded = true;
            try
            {
                if (await file.ReadTextAsync() is { } text)
                {
                    var payload = JsonNode.Parse(text, documentOptions: ReadOptions);
                    if (payload is not JsonObject root || root["timers"] is not JsonArray)
                        throw new InvalidDataException(
                            "Unrecognized timers root or timers container."
                        );
                    document = root;
                }
                Publish(document, null, null);
            }
            catch (Exception error)
                when (error
                        is IOException
                            or UnauthorizedAccessException
                            or JsonException
                            or InvalidDataException
                )
            {
                unavailable = "Timer store unavailable: " + error.Message;
                Report(unavailable, error);
            }
        }
        finally
        {
            saveLane.Release();
        }
    }

    private void RequireAvailable()
    {
        if (!loaded)
            throw new TimerStoreUnavailableException("Timer store has not been loaded.");
        if (unavailable is string reason)
            throw new TimerStoreUnavailableException(reason);
        if (closed)
            throw new InvalidOperationException("Timer subsystem is shutting down.");
    }

    private void Report(string message, Exception? error = null)
    {
        if (Diagnostic is { } diagnostic)
            diagnostic(message, error);
        else
            Console.Error.WriteLine(message + (error is null ? "" : " " + error));
    }

    private async Task<JsonNode?> ChangeAsync(
        string? replacement,
        TimerRecord? preserve,
        Func<JsonObject, JsonNode?> change,
        CancellationToken token = default,
        bool acceptedCompletion = false,
        Func<Task>? prepare = null,
        bool forceReplacement = false,
        string? preserveCurrent = null
    )
    {
        await saveLane.WaitAsync(token);
        try
        {
            // Records change only inside this lane, so the current record stays current
            // while the candidate is edited and published.
            if (preserveCurrent is not null)
                lock (gate)
                    preserve = records.GetValueOrDefault(preserveCurrent);
            if (!acceptedCompletion)
                RequireAvailable();
            else if (unavailable is not null)
                throw new TimerStoreUnavailableException(unavailable);
            token.ThrowIfCancellationRequested();
            if (prepare is not null)
                await prepare();
            var next = (JsonObject)document.DeepClone();
            var result = change(next); // No I/O in the candidate editor.
            if (JsonNode.DeepEquals(next, document) && !forceReplacement)
                return result?.DeepClone();
            AuthorityCommittedException? partial = null;
            try
            {
                var payload = next.ToJsonString(JsonOptions);
                await Task.Run(() => file.ReplaceText(payload, token));
            }
            catch (AuthorityCommittedException error)
            {
                partial = error;
            }
            document = next;
            Publish(next, replacement, preserve);
            NotifyChanged();
            if (partial is not null)
                throw new TimerCommittedException(
                    replacement
                        ?? preserve?.Id
                        ?? (result is JsonObject row ? Text(row["id"]) : null)
                        ?? "",
                    partial
                );
            return result?.DeepClone();
        }
        finally
        {
            saveLane.Release();
        }
    }

    internal async Task ChangeTimeZoneAsync(TimeZoneInfo zone)
    {
        await saveLane.WaitAsync();
        try
        {
            if (loaded && unavailable is null)
                Publish(document, null, null, zone);
            else
                clock.Publish(zone);
            NotifyChanged();
        }
        finally
        {
            saveLane.Release();
        }
    }

    private void Publish(JsonObject next, string? replacement, TimerRecord? preserve, TimeZoneInfo? newZone = null)
    {
        Dictionary<string, TimerRecord> previous;
        bool arm;
        lock (gate)
        {
            previous = new(records, StringComparer.Ordinal);
            arm = running && !closed;
        }
        var groups = next["timers"]!
            .AsArray()
            .OfType<JsonObject>()
            .Where(row => Text(row["id"]) is { Length: > 0 })
            .GroupBy(row => Text(row["id"])!, StringComparer.Ordinal);
        var updated = new Dictionary<string, TimerRecord>(StringComparer.Ordinal);
        var zone = newZone ?? clock.Zone;
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        foreach (var group in groups)
        {
            var row = group.First();
            TimerRecord record;
            if (group.Count() > 1)
                record = new(row, "Timer ID is ambiguous.", ambiguous: true);
            else if (
                group.Key != replacement
                && previous.TryGetValue(group.Key, out var old)
                && (newZone is null || !old.Cron)
                && (ReferenceEquals(old, preserve) || JsonNode.DeepEquals(old.Row, row))
            )
            {
                record = old;
                record.Row = row;
            }
            else
                record = Classify(row, schedulesWakeups, zone, now);
            updated.Add(group.Key, record);
        }
        TimerRecord[] removed,
            added;
        lock (gate)
        {
            // Starting and accepting deliveries use the same lock. A stale cron clock
            // loses its record identity here; an accepted delivery keeps its captured zone.
            if (newZone is not null)
                clock.Publish(newZone);
            removed = records
                .Values.Where(old =>
                    !updated.TryGetValue(old.Id, out var item) || !ReferenceEquals(old, item)
                )
                .ToArray();
            added = updated
                .Values.Where(item =>
                    !records.TryGetValue(item.Id, out var old) || !ReferenceEquals(old, item)
                )
                .ToArray();
            records.Clear();
            foreach (var pair in updated)
                records.Add(pair.Key, pair.Value);
        }
        foreach (var record in removed)
            record.Stop();
        foreach (var record in added)
        {
            if (record.Reason is string reason)
                Report("Timer '" + record.Id + "' retained unarmed: " + reason);
            else if (arm && !record.Internal)
                Start(record);
        }
    }

    private void NotifyChanged()
    {
        try
        {
            Changed?.Invoke();
        }
        catch (Exception error)
        {
            Report("Timer change notification failed.", error);
        }
    }

    internal static string? Text(JsonNode? value) => SessionWait.Text(value);

    internal static double? Number(JsonNode? value) => SessionWait.Number(value);

    internal static bool Flag(JsonNode? value) =>
        value is JsonValue scalar && scalar.TryGetValue<bool>(out var flag) && flag;

    private sealed class TimerRecord(JsonObject row, string? reason = null, bool ambiguous = false)
    {
        internal volatile JsonObject Row = row;
        internal string Id => Text(Row["id"])!;
        internal string? Reason = reason;
        internal bool Ambiguous = ambiguous;
        internal bool Internal =>
            Row.ContainsKey("waitTimeoutId") || Row.ContainsKey("waitTimeoutSeconds");
        internal bool Ordinary =>
            Text(Row["sessionId"]) is not null
            && (TimerArguments.Script(Row) || Text(Row["message"]) is not null)
            && (Number(Row["at"]) is not null) != Cron;
        internal bool Cron => Text(Row["cron"]) is string cron && SessionGoal.Trim(cron).Length > 0;
        internal bool Paused => Flag(Row["paused"]);
        internal CancellationTokenSource StopSource = new();
        internal Task? Clock;
        internal long? Next;
        internal long? NominatedAt;

        internal void Stop() => StopSource.Cancel();
    }
}
