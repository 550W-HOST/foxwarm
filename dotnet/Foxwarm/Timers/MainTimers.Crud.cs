using System.Security.Cryptography;
using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Timers;

internal sealed partial class MainTimers
{
    internal JsonObject Get(string id, string owner, bool allowInternal = false)
    {
        RequireAvailable();
        JsonObject captured;
        lock (gate)
        {
            if (!records.TryGetValue(id, out var record) || record.Internal && !allowInternal)
                throw new InvalidDataException("Timer '" + id + "' not found.");
            if (record.Ambiguous)
                throw new InvalidDataException("Timer ID is ambiguous: " + id);
            if (Text(record.Row["sessionId"]) != owner)
                throw new InvalidDataException("Timer does not belong to Session '" + owner + "'.");
            captured = record.Row;
        }
        return (JsonObject)captured.DeepClone();
    }

    internal JsonArray List(string owner) =>
        ListWhere(candidate => candidate == owner, recentRuns: false);

    internal bool HasScheduledWork(string owner)
    {
        lock (gate)
            return records.Values.Any(record => !record.Internal && record.Ordinary && !record.Paused
                && record.Reason is null && Text(record.Row["sessionId"]) == owner);
    }

    /// <summary>Lists ordinary timers whose owner matches, with their recent run results.</summary>
    internal JsonArray ListAll(Func<string, bool> owner) => ListWhere(owner, recentRuns: true);

    /// <summary>
    /// Where each ordinary timer that sends a message, paused ones included, gets its model: the
    /// Session it runs in, or the saved selection of the new Session it creates. Script timers run
    /// without a model turn. Empty while the store is unavailable.
    /// </summary>
    internal IReadOnlyList<(string SessionId, bool NewSession, string? Model)> ModelSources()
    {
        if (!loaded || unavailable is not null || closed)
            return [];
        lock (gate)
            return records
                .Values.Where(record => !record.Internal && !record.Ambiguous && record.Ordinary && !TimerArguments.Script(record.Row))
                .Select(record => (Text(record.Row["sessionId"])!, Flag(record.Row["newSession"]), Text(record.Row["model"])))
                .ToArray();
    }

    /// <summary>Ordinary timers that are not paused, or null while the store is unavailable.</summary>
    internal int? ScheduledCount()
    {
        if (!loaded || unavailable is not null || closed)
            return null;
        lock (gate)
            return records.Values.Count(record =>
                !record.Internal && !record.Ambiguous && record.Ordinary && !record.Paused
            );
    }

    /// <summary>Returns one owned timer as shown in the timer list, with recent run results.</summary>
    internal JsonObject Detail(string id, string owner) => View(Get(id, owner), recentRuns: true);

    private JsonArray ListWhere(Func<string, bool> owner, bool recentRuns)
    {
        RequireAvailable();
        (JsonObject Row, JsonNode? Next)[] items;
        TimeZoneInfo? zone;
        lock (gate)
        {
            zone = clock.TenantZone;
            items = records
                .Values.Where(record =>
                    !record.Internal
                    && !record.Ambiguous
                    && record.Ordinary
                    && owner(Text(record.Row["sessionId"])!)
                )
                .Select(record => (record.Row, NextRun(record.Row, record)))
                .ToArray();
        }
        return new JsonArray(
            items
                .Select(item => View(item.Row, recentRuns, item.Next, zone))
                .OrderBy(row => Number(row["nextRunAt"]) ?? 9_007_199_254_740_991)
                .ThenBy(row => Number(row["createdAt"]) ?? 0)
                .Select(row => (JsonNode?)row)
                .ToArray()
        );
    }

    private static JsonNode? NextRun(JsonObject row, TimerRecord? current)
    {
        if (current is null || current.Reason is not null || Flag(row["paused"]))
            return null;
        if (Text(row["cron"]) is string expression && SessionGoal.Trim(expression).Length > 0)
            return JsonValue.Create(current.Next);
        return Number(row["at"]) is double at && at > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            ? JsonValue.Create(at) : null;
    }

    private JsonObject View(JsonObject row, bool recentRuns = false)
    {
        JsonNode? next;
        TimeZoneInfo? zone;
        lock (gate)
        {
            zone = clock.TenantZone;
            next = NextRun(row, records.GetValueOrDefault(Text(row["id"])!));
        }
        return View(row, recentRuns, next, zone);
    }

    /// <summary>Tool results show only the latest run; the WebUI list shows recent runs.</summary>
    private JsonObject View(JsonObject row, bool recentRuns, JsonNode? next, TimeZoneInfo? zone)
    {
        var view = (JsonObject)row.DeepClone();
        if (schedulesWakeups)
        {
            view.Remove("scheduleGeneration");
            view.Remove("settledNomination");
        }
        if (ReportedModel is not null && Text(row["model"]) is { } model)
            view["model"] = ReportedModel(model);
        var runs = RecentRuns(row);
        view.Remove("recentRuns");
        if (recentRuns)
            view["recentRuns"] = runs;
        else if (runs.Count > 0)
            view["lastRun"] = runs[0]!.DeepClone();
        var paused = Flag(row["paused"]);
        view["paused"] = paused;
        var cron =
            Text(row["cron"]) is string expression && SessionGoal.Trim(expression).Length > 0;
        if (zone is not null)
        {
            view["timeZone"] = zone.Id;
            if (!recentRuns && Number(next) is double stamp)
                view["nextRunLocal"] = LocalDate((long)stamp, zone);
        }
        view["mode"] = cron ? "cron" : "once";
        view["nextRunAt"] = next;
        return view;
    }

    internal async Task<JsonObject> CreateAsync(
        JsonObject row,
        CancellationToken token,
        Func<Task>? prepare = null
    )
    {
        var saved = await ChangeAsync(
            null,
            null,
            candidate =>
            {
                var rows = candidate["timers"]!.AsArray();
                string id;
                do
                {
                    id = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(4));
                } while (rows.OfType<JsonObject>().Any(item => Text(item["id"]) == id));
                row = (JsonObject)row.DeepClone();
                row["id"] = id;
                rows.Add(row);
                return row;
            },
            token,
            prepare: prepare
        );
        return View(saved!.AsObject());
    }

    internal async Task<JsonObject> UpdateAsync(
        string id,
        JsonObject updated,
        CancellationToken token,
        Func<Task>? prepare = null
    )
    {
        var saved = await ChangeAsync(
            id,
            null,
            candidate =>
            {
                var rows = candidate["timers"]!.AsArray();
                var index = -1;
                for (var position = 0; position < rows.Count; position++)
                    if (rows[position] is JsonObject item && Text(item["id"]) == id)
                    {
                        if (index >= 0)
                            throw new InvalidDataException("Timer ID is ambiguous.");
                        index = position;
                    }
                if (schedulesWakeups)
                {
                    updated["scheduleGeneration"] = checked((index < 0 ? 0 : ScheduleGeneration(rows[index]!.AsObject())) + 1);
                    updated.Remove("settledNomination");
                }
                if (index < 0)
                    rows.Add(updated.DeepClone());
                else
                    rows[index] = updated.DeepClone();
                return updated;
            },
            token,
            prepare: prepare,
            forceReplacement: true
        );
        return View(saved!.AsObject());
    }

    internal async Task<bool> DeleteAsync(
        string id,
        string owner,
        CancellationToken token,
        Func<Task>? prepare = null
    )
    {
        var result = await ChangeAsync(
            id,
            null,
            candidate =>
            {
                TimerRecord? record;
                lock (gate)
                    records.TryGetValue(id, out record);
                if (record is null)
                    return JsonValue.Create(false);
                if (record.Ambiguous)
                    throw new InvalidDataException("Timer ID is ambiguous.");
                if (Text(record.Row["sessionId"]) != owner)
                    throw new InvalidDataException("Timer does not belong to this Session.");
                var rows = candidate["timers"]!.AsArray();
                for (var index = rows.Count - 1; index >= 0; index--)
                    if (rows[index] is JsonObject row && Text(row["id"]) == id)
                        rows.RemoveAt(index);
                return JsonValue.Create(true);
            },
            token,
            prepare: prepare
        );
        return result!.GetValue<bool>();
    }

    internal static string LocalDate(long stamp, TimeZoneInfo zone) =>
        RuntimeTimeZone.Local(DateTimeOffset.FromUnixTimeMilliseconds(stamp), zone)
            .ToString("yyyy-MM-dd'T'HH:mm:ss.FFFzzz", CultureInfo.InvariantCulture);

    internal static JsonObject CreateRow(string owner, JsonObject args, JsonObject target, TimeZoneInfo? zone = null)
    {
        var schedule = TimerArguments.Normalize(args, required: true, zone);
        var fresh = Flag(args["newSession"]);
        var prefix = args.ContainsKey("sessionPrefix")
            ? TimerArguments.Prefix(args["sessionPrefix"])
            : "timer";
        var row = new JsonObject
        {
            ["sessionId"] = owner,
            ["createdAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            ["newSession"] = fresh,
        };
        TimerArguments.PutAction(row, args);
        PutSchedule(row, schedule);
        if (fresh)
        {
            row["sessionPrefix"] = prefix;
            row["agentName"] =
                TimerArguments.Optional(args["agentName"]) ?? Text(target["agent"]) ?? "main";
            foreach (var key in new[] { "currentNode", "model", "effort" })
                if (target[key] is not null)
                    row[key] = target[key]!.DeepClone();
        }
        return row;
    }

    internal static JsonObject UpdateRow(JsonObject existing, JsonObject args, JsonObject owner, TimeZoneInfo? zone = null)
    {
        var schedule = TimerArguments.Normalize(args, required: false, zone);
        bool? paused = null;
        if (args.ContainsKey("paused"))
            paused =
                args["paused"] is JsonValue flag && flag.TryGetValue<bool>(out var value)
                    ? value
                    : throw new InvalidDataException("paused must be true or false.");
        var message = args.ContainsKey("message");
        var newSession = args["newSession"] is not null;
        var changedTarget =
            TimerArguments.Optional(args["sessionPrefix"]) is not null
            || TimerArguments.Optional(args["agentName"]) is not null;
        if (
            !schedule.Provided
            && !message
            && !newSession
            && !changedTarget
            && !args.ContainsKey("action")
            && !args.ContainsKey("script")
            && paused is null
        )
            throw new InvalidDataException("At least one timer field must be supplied to update.");
        var updated = (JsonObject)existing.DeepClone();
        // A paused timer keeps its schedule. Resume arms a fresh clock from the next
        // occurrence; an overdue one-time timer fires once, as after a restart.
        if (paused == true)
            updated["paused"] = true;
        else if (paused == false)
            updated.Remove("paused");
        var action = args.ContainsKey("action")
            ? args["action"]
            : existing["action"] ?? JsonValue.Create("message");
        var switched =
            MainTimers.Text(action) != (MainTimers.Text(existing["action"]) ?? "message");
        var payload = (JsonObject)args.DeepClone();
        payload["action"] = action?.DeepClone();
        if (!args.ContainsKey("message") && !switched)
            payload["message"] =
                existing["message"]?.DeepClone()
                ?? (TimerArguments.Script(existing) ? JsonValue.Create("") : null);
        if (!args.ContainsKey("script") && !switched && existing.ContainsKey("script"))
            payload["script"] = existing["script"]?.DeepClone();
        TimerArguments.PutAction(updated, payload);
        if (switched || TimerArguments.Script(updated))
        {
            updated["newSession"] = false;
            foreach (
                var key in new[] { "sessionPrefix", "agentName", "currentNode", "model", "effort" }
            )
                updated.Remove(key);
        }
        if (schedule.Provided)
        {
            PutSchedule(updated, schedule);
            updated.Remove("lastTriggeredAt");
        }
        if (TimerArguments.Script(updated))
            return updated;
        var fresh = newSession
            ? Flag(args["newSession"])
            : !switched && Flag(existing["newSession"]);
        updated["newSession"] = fresh;
        if (!fresh)
        {
            if (changedTarget)
                throw new InvalidDataException(
                    "sessionPrefix and agentName may only be supplied when newSession=true."
                );
            foreach (
                var key in new[] { "sessionPrefix", "agentName", "currentNode", "model", "effort" }
            )
                updated.Remove(key);
            return updated;
        }
        updated["sessionPrefix"] = TimerArguments.Optional(args["sessionPrefix"]) is null
            ? Text(existing["sessionPrefix"]) ?? "timer"
            : TimerArguments.Prefix(args["sessionPrefix"]);
        updated["agentName"] =
            TimerArguments.Optional(args["agentName"])
            ?? Text(existing["agentName"])
            ?? Text(owner["agent"])
            ?? "main";
        foreach (var key in new[] { "currentNode", "model", "effort" })
            if (existing[key] is null && owner[key] is not null)
                updated[key] = owner[key]!.DeepClone();
        return updated;
    }

    private static void PutSchedule(JsonObject row, TimerArguments.Schedule schedule)
    {
        row.Remove("at");
        row.Remove("cron");
        if (schedule.At is double at)
            row["at"] = at;
        if (schedule.Cron is string cron)
            row["cron"] = cron;
    }
}
