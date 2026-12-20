using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Timers;

namespace Foxwarm.Tests;

public sealed class CronScheduleTests
{
    private static long Stamp(string time) =>
        DateTimeOffset.Parse(time, CultureInfo.InvariantCulture).ToUnixTimeMilliseconds();

    // Representative expected times from the former pinned cron-parser 4.9.0 oracle.
    [Theory]
    [InlineData("0 0 L * *", "UTC", "2024-01-01T00:00:00Z", "2024-01-31T00:00:00Z", "2024-02-29T00:00:00Z")]
    [InlineData("0 0 * * 2#3", "UTC", "2024-01-01T00:00:00Z", "2024-01-16T00:00:00Z", "2024-02-20T00:00:00Z")]
    [InlineData("*/10 * * * * *", "UTC", "2024-01-01T00:00:09.900Z", "2024-01-01T00:00:10Z", "2024-01-01T00:00:20Z")]
    [InlineData("30 2 * * *", "America/New_York", "2024-03-10T05:00:00Z", "2024-03-10T07:30:00Z", "2024-03-11T06:30:00Z")]
    [InlineData("30 1 * * *", "America/New_York", "2024-11-03T04:00:00Z", "2024-11-03T05:30:00Z", "2024-11-04T06:30:00Z")]
    [InlineData("15 2 * * *", "Australia/Lord_Howe", "2024-10-05T13:00:00Z", "2024-10-06T15:15:00Z", "2024-10-07T15:15:00Z")]
    [InlineData("30 2 * * *", "Africa/Casablanca", "2024-03-10T00:00:00Z", "2024-03-10T01:30:00Z", "2024-03-11T02:30:00Z")]
    public void Next_occurrences_match_the_pinned_Source_schedule(
        string cron, string zone, string from, string first, string second
    )
    {
        var timeZone = TimeZoneInfo.FindSystemTimeZoneById(zone);
        var schedule = new CronSchedule(cron, Stamp(from), timeZone);
        Assert.Equal(Stamp(first), schedule.Next());
        Assert.Equal(Stamp(second), schedule.Next());
        Assert.Equal(Stamp(second), new CronSchedule(cron, Stamp(first), timeZone).Next());
    }

    [Theory]
    [InlineData("0 0 15W * *")]
    [InlineData("0 0 31 2 *")]
    [InlineData("*/0 * * * *")]
    public async Task Unsupported_or_impossible_schedule_fails_within_the_search_bound(string cron)
    {
        await Assert.ThrowsAsync<InvalidDataException>(() => Task.Run(() =>
            new CronSchedule(cron, Stamp("2024-01-01T00:00:00Z"), TimeZoneInfo.Utc).Next()
        ).WaitAsync(TimeSpan.FromSeconds(5)));
    }

    [Theory]
    [InlineData("America/New_York", "2027-03-14T02:30:00", "2027-03-14T07:30:00Z")]
    [InlineData("America/New_York", "2026-11-01T01:30:00", "2026-11-01T05:30:00Z")]
    [InlineData("America/New_York", "2026-11-01 01:30:00", "2026-11-01T05:30:00Z")]
    [InlineData("America/New_York", "2026-11-01 01:30:00 -0500", "2026-11-01T06:30:00Z")]
    [InlineData("America/New_York", "2027-03-14 02:30:00", "2027-03-14T07:30:00Z")]
    [InlineData("Asia/Shanghai", "2027-01-01", "2026-12-31T16:00:00Z")]
    [InlineData("UTC", "2027-02-30T12:30:45.123456Z", "2027-03-02T12:30:45.123Z")]
    [InlineData("UTC", "2027-01-01T12:00:00+05:45", "2027-01-01T06:15:00Z")]
    public void Absolute_times_follow_Source_date_parsing(string zone, string text, string expected)
    {
        var timeZone = TimeZoneInfo.FindSystemTimeZoneById(zone);
        Assert.Equal((double)Stamp(expected), TimerArguments.Absolute(JsonValue.Create(text)!, timeZone));
    }

    [Fact]
    public void File_mode_keeps_date_only_at_UTC_and_wall_time_on_the_system_clock()
    {
        Assert.Equal((double)Stamp("2027-01-01T00:00:00Z"), TimerArguments.Absolute(JsonValue.Create("2027-01-01")!));
        var local = new DateTimeOffset(new DateTime(2027, 1, 1, 10, 0, 0, DateTimeKind.Local));
        Assert.Equal((double)local.ToUnixTimeMilliseconds(), TimerArguments.Absolute(JsonValue.Create("2027-01-01T10:00")!));
    }
}
