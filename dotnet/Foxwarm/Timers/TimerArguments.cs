using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm.Timers;

internal static class TimerArguments
{
    internal readonly record struct Schedule(double? At, string? Cron, bool Provided);

    internal static string? Optional(JsonNode? node)
    {
        if (node is null)
            return null;
        var text =
            MainTimers.Text(node)
            ?? (
                node is JsonValue ? node.ToJsonText()
                : node is JsonArray array ? string.Join(',', array.Select(Optional))
                : "[object Object]"
            );
        text = SessionGoal.Trim(text);
        return text.Length == 0 ? null : text;
    }

    internal static string Prefix(JsonNode? node)
    {
        var value = Optional(node) ?? "timer";
        if (!Regex.IsMatch(value, "^[a-zA-Z0-9_-]+$", RegexOptions.CultureInvariant))
            throw new InvalidDataException(
                "sessionPrefix may only contain letters, numbers, hyphens, and underscores."
            );
        return value;
    }

    private static bool Present(JsonNode? node) => node is not null && MainTimers.Text(node) != "";

    private static double Coerce(JsonNode? node)
    {
        if (node is null)
            return 0;
        if (MainTimers.Number(node) is double number)
            return number;
        if (node is JsonValue scalar && scalar.TryGetValue<bool>(out var flag))
            return flag ? 1 : 0;
        return CronFields.Number(Optional(node) ?? "");
    }

    internal static Schedule Normalize(JsonObject args, bool required, TimeZoneInfo? zone = null)
    {
        var hasAt = Present(args["at"]);
        var rawAfter = Present(args["afterSeconds"]);
        var seconds = rawAfter ? Coerce(args["afterSeconds"]) : 0;
        var after = rawAfter && double.IsFinite(seconds) && seconds > 0;
        var cron = MainTimers.Text(args["cron"]);
        cron = cron is null ? null : SessionGoal.Trim(cron);
        if (cron == "")
            cron = null;
        if (rawAfter && !after && (seconds != 0 || required && !hasAt && cron is null))
            throw new InvalidDataException("afterSeconds must be a positive number.");
        var count = (hasAt ? 1 : 0) + (after ? 1 : 0) + (cron is null ? 0 : 1);
        if (required && count != 1)
            throw new InvalidDataException("Exactly one of at, afterSeconds, or cron is required.");
        if (!required && count > 1)
            throw new InvalidDataException("At most one schedule may be updated at a time.");
        if (count == 0)
            return new(null, null, false);
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        double? at = null;
        if (hasAt)
        {
            at = Absolute(args["at"]!, zone);
            if (at <= now)
                throw new InvalidDataException("at must be in the future.");
        }
        if (after)
            at = now + seconds * 1000;
        if (
            at is double absolute
            && (
                !double.IsFinite(absolute)
                || absolute > DateTimeOffset.MaxValue.ToUnixTimeMilliseconds()
                || absolute < DateTimeOffset.MinValue.ToUnixTimeMilliseconds()
            )
        )
            throw new InvalidDataException("Unsupported absolute timer date.");
        if (cron is not null)
            _ = new CronSchedule(cron, now, zone).Next();
        return new(at, cron, true);
    }

    internal static double Absolute(JsonNode node, TimeZoneInfo? timezone = null)
    {
        if (MainTimers.Number(node) is double value)
            return value;
        var text = MainTimers.Text(node);
        if (text is null || SessionGoal.Trim(text).Length == 0)
            throw new InvalidDataException(
                "at must be an ISO date-time string or Unix epoch milliseconds."
            );
        var match = Regex.Match(
            text,
            "^(?<year>[0-9]{4})-(?<month>[0-9]{2})-(?<day>[0-9]{2})(?:T(?<hour>[0-9]{2}):(?<minute>[0-9]{2})(?::(?<second>[0-9]{2})(?:\\.(?<fraction>[0-9]+))?)?(?<zone>Z|[+-][0-9]{2}:?[0-9]{2})?)?$",
            RegexOptions.CultureInvariant
        );
        if (match.Success)
        {
            int Part(string name) =>
                match.Groups[name].Success
                    ? int.Parse(match.Groups[name].Value, CultureInfo.InvariantCulture)
                    : 0;
            var year = Part("year");
            var month = Part("month");
            var day = Part("day");
            var hour = Part("hour");
            var minute = Part("minute");
            var second = Part("second");
            var fraction = match.Groups["fraction"].Value;
            var milliseconds =
                fraction.Length == 0
                    ? 0
                    : int.Parse((fraction + "000")[..3], CultureInfo.InvariantCulture);
            if (
                year < 1
                || month is < 1 or > 12
                || day is < 1 or > 31
                || hour > 24
                || minute > 59
                || second > 59
                || hour == 24 && (minute != 0 || second != 0 || milliseconds != 0)
            )
                throw new InvalidDataException("Invalid absolute time.");
            var wall = new DateTime(year, month, 1, 0, 0, 0, DateTimeKind.Unspecified)
                .AddDays(day - 1)
                .AddHours(hour)
                .AddMinutes(minute)
                .AddSeconds(second)
                .AddMilliseconds(milliseconds);
            var localStamp = new DateTimeOffset(
                DateTime.SpecifyKind(wall, DateTimeKind.Utc)
            ).ToUnixTimeMilliseconds();
            var zone = match.Groups["zone"].Value;
            if (zone == "Z" || timezone is null && !match.Groups["hour"].Success)
                return localStamp;
            if (zone.Length > 0)
            {
                var digits = zone[1..].Replace(":", "", StringComparison.Ordinal);
                var hours = int.Parse(digits[..2], CultureInfo.InvariantCulture);
                var minutes = int.Parse(digits[2..], CultureInfo.InvariantCulture);
                if (hours > 23 || minutes > 59)
                    throw new InvalidDataException("Invalid absolute time offset.");
                return localStamp - (zone[0] == '+' ? 1 : -1) * (hours * 60L + minutes) * 60_000;
            }
            return WallTime(localStamp, timezone ?? TimeZoneInfo.Local);
        }
        // The permissive parser also accepts e.g. a space instead of T. Detect a
        // missing offset before DateTimeOffset.TryParse supplies the host offset.
        if (timezone is not null)
        {
            if (!DateTime.TryParse(text, CultureInfo.InvariantCulture,
                DateTimeStyles.AllowWhiteSpaces | DateTimeStyles.RoundtripKind | DateTimeStyles.NoCurrentDateDefault,
                out var date))
                throw new InvalidDataException("Invalid absolute time.");
            if (date.Kind == DateTimeKind.Unspecified)
            {
                if (date.Date == DateTime.MinValue)
                    date = RuntimeTimeZone.Local(DateTimeOffset.UtcNow, timezone).Date + date.TimeOfDay;
                return WallTime(new DateTimeOffset(date, TimeSpan.Zero).ToUnixTimeMilliseconds(), timezone);
            }
        }
        if (
            DateTimeOffset.TryParse(
                text,
                CultureInfo.InvariantCulture,
                DateTimeStyles.AllowWhiteSpaces,
                out var parsed
            )
        )
            return parsed.ToUnixTimeMilliseconds();
        throw new InvalidDataException("Invalid absolute time.");
    }

    // Date.parse compatible disambiguation: first fold, forward gap.
    private static long WallTime(long localStamp, TimeZoneInfo zone)
    {
        long Offset(long stamp) =>
            (long)zone.GetUtcOffset(DateTimeOffset.FromUnixTimeMilliseconds(stamp)).TotalMilliseconds;
        var candidates = new[] { localStamp - 172_800_000, localStamp, localStamp + 172_800_000 }
            .Select(stamp => localStamp - Offset(stamp))
            .Distinct()
            .ToArray();
        var valid = candidates.Where(stamp => stamp + Offset(stamp) == localStamp).ToArray();
        return valid.Length > 0 ? valid.Min() : candidates.Max();
    }

    internal static bool Script(JsonObject row) => MainTimers.Text(row["action"]) == "toolscript";

    internal static void PutAction(JsonObject row, JsonObject args)
    {
        var action = args.ContainsKey("action") ? MainTimers.Text(args["action"]) : "message";
        if (action is not ("message" or "toolscript"))
            throw new InvalidDataException("action must be message or toolscript.");
        row["action"] = action;
        row.Remove("script");
        if (action == "message")
        {
            if (args.ContainsKey("script"))
                throw new InvalidDataException("script requires action=toolscript.");
            row["message"] = Message(args["message"]);
            return;
        }
        if (args.ContainsKey("message") && MainTimers.Text(args["message"]) != "")
            throw new InvalidDataException("message requires action=message.");
        if (
            MainTimers.Flag(args["newSession"])
            || new[] { "sessionPrefix", "agentName", "currentNode", "model" }.Any(key =>
                Optional(args[key]) is not null
            )
        )
            throw new InvalidDataException(
                "ToolScript timers run in their owner Session; new-session settings require action=message."
            );
        if (args["script"] is not JsonObject script)
            throw new InvalidDataException("script must be a ToolScript specification.");
        Foxwarm.Tools.ToolRegistry.Keys(
            script,
            ["code", "filePath", "node", "args", "argsJson", "mode", "timeoutSecs"]
        );
        row["script"] = Foxwarm.ToolScript.MainToolScript.NormalizeStartArgs(script);
        row["message"] = "";
    }

    internal static string Message(JsonNode? node)
    {
        var value = MainTimers.Text(node);
        if (value is null || SessionGoal.Trim(value).Length == 0)
            throw new InvalidDataException("message must be a non-empty string.");
        return SessionGoal.Trim(value);
    }
}
