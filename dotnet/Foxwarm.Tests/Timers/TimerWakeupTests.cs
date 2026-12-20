using System.Text.Json.Nodes;
using Foxwarm.Timers;

namespace Foxwarm.Tests;

public sealed class TimerWakeupTests
{
    private static async Task<MainTimers> Open(string root, TimerOccurrence? carried, Func<JsonObject, Task> deliver)
    {
        var clock = new MainTimers(root, deliver);
        clock.EnableWakeups(carried);
        await clock.LoadAsync();
        clock.Start();
        return clock;
    }

    [Fact]
    public async Task Replanning_updates_the_release_deadline_and_drops_cross_zone_nominations()
    {
        using var temp = new TempDirectory();
        var zone = TimeZoneInfo.FindSystemTimeZoneById("Asia/Shanghai");
        TimerOccurrence first;
        static Task Deliver(JsonObject row) => Task.CompletedTask;
        await using (var timers = new MainTimers(temp.Path, Deliver, new(TimeZoneInfo.Utc)))
        {
            timers.EnableWakeups(null);
            await timers.LoadAsync();
            timers.Start();
            var hour = (DateTimeOffset.UtcNow.Hour + 12) % 24;
            var cron = $"0 {hour} * * *";
            await timers.CreateAsync(new() { ["sessionId"] = "main", ["message"] = "daily", ["cron"] = cron }, default);
            first = timers.NextWakeup()!.Value.Cron!;
            var legacy = first.ToJson();
            legacy.Remove("timeZone");
            Assert.Equal(first, TimerOccurrence.FromJson(legacy));
            var paused = await timers.CreateAsync(new()
            {
                ["sessionId"] = "main", ["message"] = "paused", ["cron"] = "* * * * *", ["paused"] = true,
            }, default);
            await timers.ChangeTimeZoneAsync(zone);
            Assert.Null(timers.Detail(paused["id"]!.ToString(), "main")["nextRunAt"]);
            var next = timers.NextWakeup()!.Value.Cron!;
            Assert.Equal(first.Generation, next.Generation);
            Assert.Equal(zone.Id, next.TimeZone);
            Assert.Equal(next, TimerOccurrence.FromJson(next.ToJson()));
            Assert.Equal(first.ScheduledAt - 8 * 3_600_000, next.ScheduledAt);
        }
        await using var later = new MainTimers(temp.Path, Deliver, new(zone));
        later.EnableWakeups(first with { ScheduledAt = 1 });
        await later.LoadAsync();
        later.Start();
        Assert.Equal(first.ScheduledAt - 8 * 3_600_000, later.NextWakeup()!.Value.Cron!.ScheduledAt);
        Assert.True(later.Reconciled);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task An_in_flight_cron_keeps_its_firing_time_across_a_zone_change_but_not_a_schedule_edit(bool edit)
    {
        using var temp = new TempDirectory();
        var started = new TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var timers = new MainTimers(temp.Path, row =>
        {
            started.TrySetResult(row["__timerFiredAt"]!.GetValue<long>());
            return resume.Task;
        }, new(TimeZoneInfo.Utc));
        await timers.LoadAsync();
        var daily = await timers.CreateAsync(new()
        {
            ["sessionId"] = "main", ["message"] = "daily", ["cron"] = $"0 {(DateTime.UtcNow.Hour + 12) % 24} * * *",
        }, default);
        var id = daily["id"]!.ToString();
        timers.EnableWakeups(new TimerOccurrence(id, 0, 1));
        timers.Start();
        var settled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        long firedAt;
        try
        {
            firedAt = await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await timers.ChangeTimeZoneAsync(TimeZoneInfo.FindSystemTimeZoneById("Asia/Shanghai"));
            if (edit)
            {
                var replacement = timers.Get(id, "main");
                replacement["cron"] = $"30 {(DateTime.UtcNow.Hour + 12) % 24} * * *";
                await timers.UpdateAsync(id, replacement, default);
            }
            timers.Changed += () => settled.TrySetResult();
        }
        finally
        {
            resume.TrySetResult();
        }
        await settled.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var row = timers.Get(id, "main");
        if (edit)
            Assert.False(row.ContainsKey("lastTriggeredAt"));
        else
            Assert.Equal(firedAt, row["lastTriggeredAt"]!.GetValue<long>());
        Assert.Equal(firedAt, Assert.Single(row["recentRuns"]!.AsArray())!["at"]!.GetValue<long>());
        Assert.False(row.ContainsKey("settledNomination"));
        Assert.Equal("Asia/Shanghai", timers.NextWakeup()!.Value.Cron!.TimeZone);
    }

    [Fact]
    public async Task A_held_script_keeps_its_due_instant_until_resume()
    {
        using var temp = new TempDirectory();
        var fired = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var owner = await Open(temp.Path, null, _ => { fired.TrySetResult(); return Task.CompletedTask; });
        owner.HoldScriptClocks();
        var at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 150;
        await owner.CreateAsync(new JsonObject
        {
            ["sessionId"] = "main", ["at"] = at, ["action"] = "toolscript", ["script"] = new JsonObject { ["code"] = "return 5" },
        }, default);
        await Task.Delay(300);
        Assert.False(fired.Task.IsCompleted);
        Assert.False(owner.HasScriptDelivery);
        Assert.Equal(at, owner.NextWakeup()!.Value.DueAt + (long)MainTimers.WakeLead.TotalMilliseconds);
        owner.ResumeScriptClocks();
        await fired.Task.WaitAsync(TimeSpan.FromSeconds(3));
    }

    [Fact]
    public async Task ACarriedDailyCronFiresLateOnceAndTheNextOwnerDoesNotRepeatIt()
    {
        using var temp = new TempDirectory();
        var calls = 0;
        var fired = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task Deliver(JsonObject row) { Interlocked.Increment(ref calls); fired.TrySetResult(); return Task.CompletedTask; }
        TimerOccurrence nomination;
        await using (var first = await Open(temp.Path, null, Deliver))
        {
            var row = await first.CreateAsync(new JsonObject { ["sessionId"] = "main", ["cron"] = "13 2 * * *", ["message"] = "daily" }, default);
            var next = first.NextWakeup()!.Value;
            nomination = Assert.IsType<TimerOccurrence>(next.Cron);
            Assert.Equal(row["id"]!.GetValue<string>(), nomination.TimerId);
            Assert.Equal(TimeSpan.FromMinutes(2).TotalMilliseconds, nomination.ScheduledAt - next.DueAt);
        }
        // Start after the nominated occurrence; this is the payload read by the new grant.
        var prior = nomination with { ScheduledAt = DateTimeOffset.UtcNow.AddSeconds(-5).ToUnixTimeMilliseconds() };
        await using (var second = await Open(temp.Path, TimerOccurrence.FromJson(prior.ToJson()), Deliver))
        {
            await fired.Task.WaitAsync(TimeSpan.FromSeconds(3));
            await second.DisposeAsync(); // Includes the completion save.
            nomination = second.NextWakeup()!.Value.Cron!;
            Assert.True(nomination.ScheduledAt > prior.ScheduledAt);
        }
        await using var third = await Open(temp.Path, nomination, Deliver);
        Assert.Equal(1, calls);
        Assert.Equal(nomination, third.NextWakeup()!.Value.Cron);
        Assert.Single(third.Detail(nomination.TimerId, "main")["recentRuns"]!.AsArray());
    }

    [Fact]
    public async Task AnEditInTheSaveLaneSuppliesTheReleasedScheduleAfterArmingStops()
    {
        using var temp = new TempDirectory();
        await using var clock = await Open(temp.Path, null, _ => Task.CompletedTask);
        var initial = await clock.CreateAsync(new JsonObject { ["sessionId"] = "main", ["cron"] = "13 2 * * *", ["message"] = "daily" }, default);
        var id = initial["id"]!.GetValue<string>();
        var first = clock.NextWakeup()!.Value.Cron!;
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var replacement = clock.Get(id, "main");
        replacement["cron"] = "23 5 * * *";
        var writing = clock.UpdateAsync(id, replacement, default, () => { started.SetResult(); return resume.Task; });
        await started.Task;
        clock.StopFuture();
        var settling = clock.DisposeAsync().AsTask();
        Assert.False(settling.IsCompleted);
        resume.SetResult();
        await writing;
        await settling;
        var carried = clock.NextWakeup()!.Value.Cron!;
        Assert.Equal(id, carried.TimerId);
        Assert.NotEqual(first.Generation, carried.Generation);
        Assert.Equal(new CronSchedule("23 5 * * *", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()).Next(), carried.ScheduledAt);
    }

    [Fact]
    public async Task AnEditedScheduleRejectsTheOldCronOccurrence()
    {
        using var temp = new TempDirectory();
        TimerOccurrence old;
        await using (var first = await Open(temp.Path, null, _ => Task.CompletedTask))
        {
            var row = await first.CreateAsync(new JsonObject { ["sessionId"] = "main", ["cron"] = "15 3 * * *", ["message"] = "daily" }, default);
            old = first.NextWakeup()!.Value.Cron!;
            var update = first.Get(old.TimerId, "main");
            update["cron"] = "16 4 * * *";
            await first.UpdateAsync(old.TimerId, update, default);
        }
        await using var later = await Open(temp.Path, old with { ScheduledAt = 1 }, _ => Task.CompletedTask);
        var next = later.NextWakeup()!.Value.Cron!;
        Assert.NotEqual(old.Generation, next.Generation);
        Assert.True(next.ScheduledAt > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }
}
