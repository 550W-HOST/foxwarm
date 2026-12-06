using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

public sealed class MainTimerToolsTests
{
    [Fact]
    public async Task A_paused_overdue_message_timer_resumes_through_the_owner_tool_and_delivers_once()
    {
        await using var f = await ScriptFixture.Create();
        // A timer is persisted by the ordinary owner tool, then paused before it can fire.
        var created = await f.Manager.ExecuteTimerToolAsync(f.Owner, "create_timer", new JsonObject
        {
            ["afterSeconds"] = 3600,
            ["message"] = "scheduled message",
        }, default);
        Assert.Null(created["error"]);
        var id = SessionWait.Text(created["timer"]!["id"])!;
        var paused = await f.Manager.ExecuteTimerToolAsync(f.Owner, "update_timer", new JsonObject
        {
            ["timerId"] = id,
            ["paused"] = true,
        }, default);
        Assert.True(paused["timer"]!["paused"]!.GetValue<bool>());
        var ownerId = f.Owner.Id;
        await f.Manager.ShutdownAsync();
        await f.Manager.DisposeAsync();

        var path = Path.Combine(f.Data, "state", "timers.json");
        var store = JsonNode.Parse(await File.ReadAllTextAsync(path))!;
        store["timers"]![0]!["at"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 1;
        await File.WriteAllTextAsync(path, store.ToJsonString());

        var options = new Foxwarm.Models.ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        f.Manager = new(f.Data, f.Work, options, Foxwarm.Models.HostModels.ForTest(options));
        await f.Manager.LoadAsync();
        f.Owner = await f.Manager.RequiredAsync(ownerId);
        f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        f.Manager.Timers.Start();
        var pausedRow = Assert.Single(f.Manager.Timers.List(ownerId))!;
        Assert.True(pausedRow["paused"]!.GetValue<bool>());
        Assert.Null(pausedRow["nextRunAt"]);
        Assert.Empty(f.Owner.Entry.Snapshot().Queue);

        var resumed = await f.Manager.ExecuteTimerToolAsync(f.Owner, "update_timer", new JsonObject
        {
            ["timerId"] = id,
            ["paused"] = false,
        }, default);
        Assert.Null(resumed["error"]);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (f.Manager.Timers.List(ownerId).Count != 0)
            await Task.Delay(20, deadline.Token);
        var queued = Assert.Single(f.Owner.Entry.Snapshot().Queue);
        var envelope = queued.Parts![0]!["system"]!.GetValue<string>();
        Assert.Contains("timerId=\"" + id + "\"", envelope);
        Assert.Contains("scheduled message", envelope);
    }
}
