using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.ToolScript;

namespace Foxwarm.Timers;

internal sealed partial class MainTimers
{
    internal static void ValidatePausedMessage(JsonObject row)
    {
        var record = Classify(row, false, TimeZoneInfo.Local, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        record.StopSource.Dispose();
        if (record.Reason is not null || !record.Ordinary || !record.Paused || record.Internal || TimerArguments.Script(row))
            throw new InvalidDataException("Invalid paused message timer.");
    }

    private static TimerRecord Classify(JsonObject row, bool schedulesWakeups, TimeZoneInfo zone, long now)
    {
        string? reason = null;
        var at = Number(row["at"]);
        var cron = Text(row["cron"]);
        var hasCron = cron is not null && SessionGoal.Trim(cron).Length > 0;
        if (
            Text(row["sessionId"]) is null
            || !TimerArguments.Script(row) && Text(row["message"]) is null
        )
            reason = "Unrecognized timer owner or message.";
        else if (
            row.ContainsKey("action") && Text(row["action"]) is not ("message" or "toolscript")
        )
            reason = "Unrecognized timer action.";
        else if ((at is not null) == hasCron)
            reason = "Unrecognized timer schedule.";
        else if (
            at is double absolute
            && (
                !double.IsFinite(absolute)
                || absolute < DateTimeOffset.MinValue.ToUnixTimeMilliseconds()
                || absolute > DateTimeOffset.MaxValue.ToUnixTimeMilliseconds()
            )
        )
            reason = "Unsupported absolute timer date.";
        if (reason is null && TimerArguments.Script(row))
        {
            try
            {
                if (row.ContainsKey("waitTimeoutId") || row.ContainsKey("waitTimeoutSeconds"))
                    throw new InvalidDataException("A wait timeout cannot execute ToolScript.");
                var normalized = new JsonObject();
                TimerArguments.PutAction(normalized, row);
            }
            catch (Exception error)
                when (error
                        is InvalidDataException
                            or ArgumentException
                            or System.Text.Json.JsonException
                            or Foxwarm.ToolScript.ToolScriptDataLimitException
                )
            {
                reason = "Unsupported ToolScript timer: " + error.Message;
            }
        }
        var record = new TimerRecord(row, reason);
        if (record.Internal)
        {
            if (
                hasCron
                || Flag(row["newSession"])
                || Text(row["waitTimeoutId"]) is not { Length: > 0 }
                || Number(row["waitTimeoutSeconds"]) is not double seconds
                || !double.IsFinite(seconds)
                || seconds <= 0
            )
                record.Reason = "Unrecognized internal wait relationship.";
            return record;
        }
        if (schedulesWakeups && at is double instant && record.Reason is null)
            record.Next = (long)Math.Truncate(instant);
        if (record.Reason is null && hasCron)
        {
            try
            {
                var next = new CronSchedule(cron!, now, zone).Next();
                // An edit already in the save lane may publish after StopFuture. Its durable
                // replacement then supplies the release deadline without starting a clock.
                if (schedulesWakeups)
                    record.Next = next;
            }
            catch (Exception error)
                when (error is InvalidDataException or ArgumentException or OverflowException)
            {
                record.Reason = "Unsupported cron schedule: " + error.Message;
            }
        }
        return record;
    }

    internal void Start()
    {
        TimerRecord[] items;
        lock (gate)
        {
            if (closed || running)
                return;
            if (unavailable is not null)
            {
                Console.Error.WriteLine("Timer startup: store unavailable; scheduling disabled.");
                return;
            }
            running = true;
            items = records.Values.ToArray();
        }
        foreach (var record in items)
            if (!record.Internal && record.Reason is null)
                Start(record);
        lock (gate)
        {
            // Edits, removal, pause, and an already-settled nomination are reconciled. A
            // matching record that could not arm is not: preserve its row for recovery.
            reconciled = !(carried is { } pending && records.TryGetValue(pending.TimerId, out var clock)
                && !clock.Paused && ScheduleGeneration(clock.Row) == pending.Generation && clock.Clock is null);
            carried = null;
        }
        Console.WriteLine(
            $"Timer startup: loaded={items.Length}, scheduled={items.Count(record => !record.Internal && record.Reason is null && !record.Paused)}, paused={items.Count(record => !record.Internal && record.Reason is null && record.Paused)}, inactive={items.Count(record => record.Internal || record.Reason is not null)}."
        );
    }

    private void Start(TimerRecord record)
    {
        var completion = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        long first;
        TimeZoneInfo zone;
        lock (gate)
        {
            // A paused timer keeps its record but has no clock. Resume replaces the record,
            // whose new clock starts from the next occurrence.
            if (
                !running
                || closed
                || record.Paused
                || record.Clock is not null
                || !records.TryGetValue(record.Id, out var current)
                || !ReferenceEquals(record, current)
            )
                return;
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            zone = clock.Zone;
            if (record.Cron && carried is { } occurrence && occurrence.TimerId == record.Id
                && occurrence.Generation == ScheduleGeneration(record.Row)
                && Number(record.Row["settledNomination"]) != occurrence.ScheduledAt)
            {
                first = occurrence.ScheduledAt;
                record.NominatedAt = first;
                carried = null;
            }
            else
                first = record.Cron
                    ? new CronSchedule(Text(record.Row["cron"])!, now, zone).Next()
                    : checked((long)Math.Truncate(Number(record.Row["at"])!.Value));
            record.Next = first;
            record.Clock = completion.Task;
            clocks.Add(completion.Task);
        }
        // Neither registration's model turn nor its mutation/authorization scopes
        // belong to an independently scheduled invocation.
        MainLog.Detached(() => _ = Task.Run(() => RunClockAsync(record, completion, first, zone)));
    }

    // Message timers already have a durable queue. A script clock waits before
    // advancing its instant, just as it does when its predecessor is still live.
    private TaskCompletionSource? scriptHold;

    internal bool HasScriptDelivery { get { lock (gate) return scriptInvocations.Count != 0; } }

    internal void HoldScriptClocks()
    {
        lock (gate)
            scriptHold = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    internal void ResumeScriptClocks()
    {
        lock (gate)
        {
            scriptHold?.TrySetResult();
            scriptHold = null;
        }
    }

    private async Task RunClockAsync(
        TimerRecord record,
        TaskCompletionSource completion,
        long first,
        TimeZoneInfo zone
    )
    {
        try
        {
            var row = record.Row;
            var cron = record.Cron;
            var next = first;
            while (!record.StopSource.IsCancellationRequested)
            {
                lock (gate)
                    record.Next = next;
                var remaining = next - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                while (remaining > 0)
                {
                    await Task.Delay(
                        TimeSpan.FromMilliseconds(Math.Min(remaining, 86_400_000)),
                        record.StopSource.Token
                    );
                    remaining = next - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                }
                Task? predecessor;
                lock (gate)
                    predecessor =
                        TimerArguments.Script(row) && !cron
                            ? scriptInvocations.GetValueOrDefault(record.Id)
                            : null;
                if (predecessor is not null)
                {
                    // An overdue once replacement waits for release, not a dropped clock.
                    await predecessor.WaitAsync(record.StopSource.Token);
                    continue;
                }
                var scheduledAt = next;
                var exhausted = false;
                if (cron)
                {
                    try
                    {
                        next = new CronSchedule(
                            Text(row["cron"])!,
                            DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                            zone
                        ).Next();
                    }
                    catch (Exception error)
                        when (error
                                is InvalidDataException
                                    or ArgumentException
                                    or OverflowException
                        )
                    {
                        exhausted = true;
                        Report("Timer recurrence has no further occurrence: " + record.Id, error);
                    }
                }
                TaskCompletionSource? accepted = null;
                JsonObject? captured = null;
                TimeZoneInfo? deliveryZone = null;
                var overlapped = false;
                // Acquire outside the timer lock: the idle latch checks timer activity while
                // it holds the generation gate. A refused clock leaves its instant pending.
                var producer = producerAdmission?.TryEnterProducer();
                if (producerAdmission is not null && producer is null)
                    break;
                Task? resume;
                lock (gate)
                {
                    resume = TimerArguments.Script(row) ? scriptHold?.Task : null;
                    var eligible =
                        resume is null
                        && running
                        && !closed
                        && records.TryGetValue(record.Id, out var current)
                        && ReferenceEquals(current, record)
                        && !record.StopSource.IsCancellationRequested;
                    overlapped =
                        eligible
                        && TimerArguments.Script(row)
                        && scriptInvocations.ContainsKey(record.Id);
                    if (eligible && !overlapped)
                    {
                        accepted = new(TaskCreationOptions.RunContinuationsAsynchronously);
                        deliveries.Add(accepted.Task);
                        if (TimerArguments.Script(row))
                            scriptInvocations.Add(record.Id, accepted.Task);
                        captured = record.Row;
                        deliveryZone = clock.Zone;
                        record.Next = !cron || exhausted ? null : next;
                    }
                }
                if (resume is not null)
                {
                    producer?.Dispose();
                    next = scheduledAt;
                    await resume.WaitAsync(record.StopSource.Token);
                    continue;
                }
                if (accepted is not null)
                    _ = FireAsync(record, captured!, deliveryZone!, accepted, producer,
                        record.NominatedAt == scheduledAt ? scheduledAt : null);
                else
                {
                    using (producer)
                        if (overlapped)
                            await RecordSkippedAsync(record);
                }
                if (!cron || exhausted)
                    break;
            }
        }
        catch (OperationCanceledException) when (record.StopSource.IsCancellationRequested) { }
        catch (Exception error)
        {
            Report("Timer clock failed: " + record.Id, error);
        }
        finally
        {
            lock (gate)
                clocks.Remove(completion.Task);
            completion.TrySetResult();
        }
    }

    private async Task FireAsync(
        TimerRecord record,
        JsonObject captured,
        TimeZoneInfo zone,
        TaskCompletionSource accepted, IDisposable? producer, long? nominatedAt
    )
    {
        var firedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var delivered = false;
        JsonObject? outcome = null;
        string? failure = null;
        var shutdown = TimerArguments.Script(captured)
            ? scriptShutdown.Token
            : CancellationToken.None;
        try
        {
            try
            {
                if (BeforeDelivery is { } before)
                    await before(record.Id);
                producerAdmission?.StartupAborted.ThrowIfCancellationRequested();
                var payload = (JsonObject)captured.DeepClone();
                payload["__timerFiredAt"] = firedAt;
                shutdown.ThrowIfCancellationRequested();
                outcome = await deliver(payload, zone, shutdown);
                delivered = true;
            }
            catch (OperationCanceledException) when (producerAdmission?.StartupAborted.IsCancellationRequested == true)
            {
                // Startup did not publish. Keep an undelivered one-shot for the next owner.
                return;
            }
            catch (OperationCanceledException) when (shutdown.IsCancellationRequested)
            {
                outcome = new JsonObject { ["status"] = "interrupted" };
            }
            catch (Exception error)
            {
                failure = error.Message;
                Report("Timer delivery failed: " + record.Id, error);
            }
            var run = RunEntry(firedAt, captured, delivered, outcome, failure);
            await ChangeAsync(
                null,
                null,
                candidate =>
                {
                    TimerRecord? current;
                    lock (gate)
                        records.TryGetValue(record.Id, out current);
                    if (current is null || current.Ambiguous)
                        return null;
                    var rows = candidate["timers"]!.AsArray();
                    var index = rows.Select((row, position) => (row, position))
                        .First(pair => pair.row is JsonObject item && Text(item["id"]) == record.Id)
                        .position;
                    var row = rows[index]!.AsObject();
                    var sameClock = ReferenceEquals(current, record);
                    if (sameClock)
                    {
                        if (!record.Cron)
                        {
                            rows.RemoveAt(index);
                            return null;
                        }
                        if (nominatedAt is long settled)
                            row["settledNomination"] = settled;
                    }
                    // A zone change replaces the cron clock without editing its schedule.
                    // Keep the firing time, but never settle a nomination on a new clock.
                    if ((delivered || TimerArguments.Script(captured))
                        && (sameClock || schedulesWakeups && record.Cron && current.Cron
                            && ScheduleGeneration(captured) == ScheduleGeneration(row)))
                        row["lastTriggeredAt"] = firedAt;
                    // An accepted replacement keeps its own schedule but still records
                    // what the earlier invocation did.
                    AppendRun(row, run);
                    return null;
                },
                acceptedCompletion: true,
                preserveCurrent: record.Id
            );
        }
        catch (Exception error)
        {
            Report("Timer completion save failed: " + record.Id, error);
            if (Text(outcome?["status"]) == "interrupted")
                accepted.TrySetException(error);
        }
        finally
        {
            lock (gate)
            {
                deliveries.Remove(accepted.Task);
                if (scriptInvocations.GetValueOrDefault(record.Id) == accepted.Task)
                    scriptInvocations.Remove(record.Id);
            }
            producer?.Dispose();
            accepted.TrySetResult();
        }
    }

    /// <summary>Recent results kept on each timer record, newest first.</summary>
    internal const int RecentRunLimit = 10;
    private const int RunErrorLimit = 500;

    private static JsonObject RunEntry(
        long firedAt,
        JsonObject captured,
        bool delivered,
        JsonObject? outcome,
        string? failure
    )
    {
        var entry = new JsonObject { ["at"] = firedAt };
        if (!TimerArguments.Script(captured))
        {
            entry["outcome"] = delivered ? "delivered" : "failed";
            // The Session that got the message; a new-Session timer creates one per run.
            if (Text(outcome?["sessionId"]) is { } sessionId)
                entry["sessionId"] = sessionId;
        }
        else
        {
            var status = Text(outcome?["status"]);
            entry["outcome"] =
                status == "interrupted" ? "interrupted"
                : !delivered ? "failed"
                : outcome is null ? "completed"
                : status switch
                {
                    "completed" => "completed",
                    "waiting" => "paused",
                    _ => "failed",
                };
            if (Text(outcome?["runId"]) is { Length: > 0 } runId)
                entry["runId"] = runId;
            failure ??= Text(outcome?["error"]) ?? Text(outcome?["error"]?["message"]);
        }
        if (Text(entry["outcome"]) == "failed" && failure is { Length: > 0 })
            entry["error"] = failure.Length > RunErrorLimit ? failure[..RunErrorLimit] : failure;
        return entry;
    }

    /// <summary>Reads the bounded run list tolerantly: rows written before it existed,
    /// or with an unrecognized value, have no recent runs.</summary>
    internal static JsonArray RecentRuns(JsonObject row) =>
        new(
            (row["recentRuns"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Where(entry =>
                    Number(entry["at"]) is not null && Text(entry["outcome"]) is not null
                )
                .Take(RecentRunLimit)
                .Select(entry => (JsonNode?)entry.DeepClone())
                .ToArray()
        );

    private static void AppendRun(JsonObject row, JsonObject entry)
    {
        var runs = RecentRuns(row);
        runs.Insert(0, entry);
        while (runs.Count > RecentRunLimit)
            runs.RemoveAt(runs.Count - 1);
        row["recentRuns"] = runs;
    }

    private async Task RecordSkippedAsync(TimerRecord record)
    {
        var entry = new JsonObject
        {
            ["at"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            ["outcome"] = "skipped",
        };
        try
        {
            await ChangeAsync(
                null,
                null,
                candidate =>
                {
                    lock (gate)
                        if (
                            !records.TryGetValue(record.Id, out var current)
                            || !ReferenceEquals(current, record)
                        )
                            return null;
                    var row = candidate["timers"]!
                        .AsArray()
                        .OfType<JsonObject>()
                        .First(item => Text(item["id"]) == record.Id);
                    AppendRun(row, entry);
                    return null;
                },
                preserveCurrent: record.Id
            );
        }
        catch (Exception error)
            when (error is IOException or InvalidOperationException or OperationCanceledException)
        {
            Report("Timer skipped-run record failed: " + record.Id, error);
        }
    }

    internal string[] InternalOwners()
    {
        lock (gate)
            return records
                .Values.Where(record => record.Internal && record.Reason is null)
                .Select(record => Text(record.Row["sessionId"])!)
                .Distinct(StringComparer.Ordinal)
                .ToArray();
    }

    internal async Task ConsumeValidatedWaitAsync(string sessionId, string? waitId)
    {
        TimerRecord[] candidates;
        lock (gate)
            candidates = records
                .Values.Where(record =>
                    record.Internal
                    && record.Reason is null
                    && Text(record.Row["sessionId"]) == sessionId
                )
                .ToArray();
        foreach (var record in candidates)
        {
            // Matching, no canonical wait, and a different canonical wait ID are all
            // proven redundant/stale. No timer is armed; the canonical deadline wins.
            _ = waitId;
            try
            {
                await ChangeAsync(
                    null,
                    null,
                    candidate =>
                    {
                        lock (gate)
                            if (
                                !records.TryGetValue(record.Id, out var current)
                                || !ReferenceEquals(current, record)
                            )
                                return null;
                        var rows = candidate["timers"]!.AsArray();
                        for (var index = rows.Count - 1; index >= 0; index--)
                            if (rows[index] is JsonObject item && Text(item["id"]) == record.Id)
                                rows.RemoveAt(index);
                        return null;
                    }
                );
            }
            catch (Exception error)
            {
                Report("Legacy wait timer reconciliation failed: " + record.Id, error);
            }
        }
    }

    internal void StopFuture()
    {
        TimerRecord[] clocks;
        lock (gate)
        {
            closed = true;
            running = false;
            clocks = records.Values.ToArray();
        }
        foreach (var record in clocks)
            record.Stop();
    }

    public async ValueTask DisposeAsync()
    {
        StopFuture();
        Task scripts;
        Task all;
        lock (gate)
        {
            scripts = Task.WhenAll(scriptInvocations.Values);
            all = Task.WhenAll(clocks.Concat(deliveries));
        }
        await MainToolScript.DrainUnattendedAsync(scripts, scriptShutdown);
        await all;
        scriptShutdown.Dispose();
        await saveLane.WaitAsync();
        saveLane.Release();
    }

    internal static string TriggeredMessage(JsonObject timer, TimeZoneInfo zone)
    {
        static string Escape(string value) =>
            value
                .Replace("&", "&amp;", StringComparison.Ordinal)
                .Replace("\"", "&quot;", StringComparison.Ordinal)
                .Replace("<", "&lt;", StringComparison.Ordinal)
                .Replace(">", "&gt;", StringComparison.Ordinal);
        var fired = DateTimeOffset.FromUnixTimeMilliseconds(
            (long)Number(timer["__timerFiredAt"])!.Value
        );
        var cron =
            Text(timer["cron"]) is string expression && SessionGoal.Trim(expression).Length > 0;
        var body = Text(timer["message"]) ?? "";
        var time = RuntimeTimeZone.Timestamp(zone, fired);
        var open =
            $"<foxwarm-message type=\"timer\" timerId=\"{Escape(Text(timer["id"])!)}\" mode=\"{(cron ? "cron" : "once")}\" firedAt=\"{fired.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture)}\" time=\"{time}\" hint=\"{(cron ? "Scheduled timer fired" : "Timer fired")}\">";
        return open + "\n" + (body.Length == 0 ? "" : body + "\n") + "</foxwarm-message>";
    }
}
