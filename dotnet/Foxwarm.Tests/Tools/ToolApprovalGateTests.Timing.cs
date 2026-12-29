using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

// A call's recorded duration is its working time from its start, without approval waits:
// `durationMs` equals `completedAt - startedAt`, and `startedAt` moves later by the wait.
public sealed partial class ToolApprovalGateTests
{
    private static (long Started, long Completed, long Duration) Timing(TurnToolExecution execution)
    {
        var timing = execution.Timing ?? throw new InvalidOperationException("No timing.");
        var value = (
            timing["startedAt"]!.GetValue<long>(),
            timing["completedAt"]!.GetValue<long>(),
            timing["durationMs"]!.GetValue<long>()
        );
        Assert.Equal(value.Item2 - value.Item1, value.Item3);
        return value;
    }

    private static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    [Fact]
    public async Task Master_local_call_records_its_whole_call_as_whole_milliseconds()
    {
        await using var f = await ScriptFixture.Create();
        await File.WriteAllTextAsync(Path.Combine(f.Work, "local.txt"), "local");
        var before = Now();
        var clock = Stopwatch.StartNew();
        var execution = await Start(f, "call-local", "read", new() { ["filePath"] = "local.txt" });
        var wall = clock.ElapsedMilliseconds;
        var after = Now();
        Assert.Null(execution.Response!["error"]);
        var (started, completed, duration) = Timing(execution);
        Assert.InRange(duration, 0, wall + 1);
        Assert.InRange(started, before - 1, after);
        Assert.InRange(completed, started, after);
    }

    [Fact]
    public async Task Approval_wait_is_left_out_of_the_recorded_duration_and_its_interval()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var before = Now();
        var call = Start(f, "call-waits", "write", Write("waited.txt"));
        var pending = Assert.Single(await PendingAsync(f.Owner));
        await Task.Delay(1500);
        var decidedAt = Now();
        await f.Manager.DecideToolApprovalAsync(
            f.Owner,
            pending["id"]!.GetValue<string>(),
            true,
            null,
            Administrator
        );
        var execution = await call.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Null(execution.Response!["error"]);
        var (started, completed, duration) = Timing(execution);
        Assert.True(completed - before >= 1500);
        Assert.True(duration < 1000, $"durationMs {duration} includes the approval wait");
        // The interval ends at completion and does not cover the wait.
        Assert.True(started >= decidedAt - 500, $"startedAt {started} precedes the decision");
    }

    // A script asks while another command of the same batch runs. The one the user holds decides
    // what the turn reads as, before and after that command ends; a script that went on in the
    // background doesn't hold the turn.
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_parallel_script_waiting_for_approval_holds_the_turn_until_it_leaves_the_foreground(bool background)
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var owner = f.Owner;
        var script = new JsonObject
        {
            ["summary"] = "script",
            ["code"] = "call_tool('exec', {'summary': 's', 'command': 'sleep 0.3'})\ncall_tool('write', {'filePath': 'held.txt', 'content': 'x'})\nreturn 'done'",
        };
        if (background)
        {
            script["mode"] = "background";
            script["timeoutSecs"] = 1;
        }
        var host = new LocalSessionTurnHost(
            owner.Entry,
            owner.Registry.Store,
            new RequestChatService(
                new ActivityIndexTests.ScriptedChat(
                [
                    ActivityIndexTests.Call("script", "run_script", script),
                    ActivityIndexTests.Call("command", "exec", new() { ["summary"] = "command", ["command"] = "until test -f release; do sleep 0.05; done", ["timeout"] = 30 }),
                ]),
                owner
            ),
            owner.Registry.HostFor(owner.Id).RuntimeTools
        );
        async Task<JsonObject> Until(string expected, Func<JsonObject, bool> matches)
        {
            for (var attempt = 0; attempt < 400; attempt++)
            {
                var state = owner.RuntimeSnapshot();
                if (matches(state))
                    return state;
                await Task.Delay(25);
            }
            throw new TimeoutException(expected + ": " + owner.RuntimeSnapshot().ToJsonString());
        }
        Assert.True(await host.TryClaimBusyAsync());
        var turn = host.ChatAsync("turn");
        var pending = Assert.Single(await PendingAsync(owner));
        var held = await Until("held", state => SessionCatalog.Flag(state["awaitingApproval"]));
        Assert.Equal("script", SessionWait.Text(held["tool"]!["id"]));
        Assert.Equal(SessionWait.Text(pending["id"]), SessionWait.Text(held["tool"]!["approval"]!["id"]));
        // The other command still works, so this isn't waiting time yet.
        Assert.False(held.ContainsKey("approvalWaits"));
        if (background)
        {
            var left = await Until("left the foreground", state => SessionWait.Text(state["tool"]?["id"]) == "command");
            Assert.False(SessionCatalog.Flag(left["awaitingApproval"]));
            Assert.False(left.ContainsKey("approvalWaits"));
        }
        await File.WriteAllTextAsync(Path.Combine(f.Work, "release"), "");
        if (!background)
        {
            var alone = await Until("the command ended", state => state["moreRunning"] is null);
            Assert.True(SessionCatalog.Flag(alone["awaitingApproval"]));
            Assert.Equal("script", SessionWait.Text(alone["tool"]!["id"]));
            var wait = Assert.Single(alone["approvalWaits"]!.AsArray())!;
            Assert.Null(wait["end"]);
            Assert.True(SessionWait.Number(wait["start"]) > SessionWait.Number(alone["tool"]!["approval"]!["since"]));
        }
        await f.Manager.DecideToolApprovalAsync(owner, SessionWait.Text(pending["id"])!, true, null, Administrator);
        await turn.WaitAsync(TimeSpan.FromSeconds(30));
        var ended = owner.RuntimeSnapshot();
        Assert.False(SessionCatalog.Flag(ended["awaitingApproval"]));
        await host.ReleaseBusyAsync();
    }

    [Fact]
    public async Task ToolScript_subcall_duration_leaves_out_its_approval_wait_and_so_does_the_run()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        // As in a turn, so the runtime state shows the running call.
        Assert.NotEqual(0, f.Owner.Entry.MarkBusy(false, out _));
        var before = Now();
        var call = Start(
            f,
            "call-script-waits",
            "run_script",
            new()
            {
                ["code"] =
                    "call_tool('write', {'filePath': 'nested.txt', 'content': 'x'})\nreturn 'done'",
            }
        );
        var pending = Assert.Single(await PendingAsync(f.Owner));
        Assert.Equal("write", pending["tool"]!["name"]!.GetValue<string>());
        // The foreground script's running call names the approval its subcall waits on, so the
        // turn reads as waiting on a decision.
        var waiting = f.Owner.RuntimeSnapshot();
        for (var attempt = 0; attempt < 50 && waiting["tool"]?["approval"] is null; attempt++)
        {
            await Task.Delay(20);
            waiting = f.Owner.RuntimeSnapshot();
        }
        Assert.Equal("run_script", waiting["tool"]!["name"]!.GetValue<string>());
        Assert.Equal(
            pending["id"]!.GetValue<string>(),
            waiting["tool"]!["approval"]!["id"]!.GetValue<string>()
        );
        Assert.Equal("pending", waiting["tool"]!["approval"]!["status"]!.GetValue<string>());
        await Task.Delay(1500);
        var decidedAt = Now();
        await f.Manager.DecideToolApprovalAsync(
            f.Owner,
            pending["id"]!.GetValue<string>(),
            true,
            null,
            Administrator
        );
        var execution = await call.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Null(execution.Response!["error"]);
        Assert.Null(f.Owner.RuntimeSnapshot()["tool"]?["approval"]);
        var (started, completed, duration) = Timing(execution);
        Assert.True(completed - before >= 1500);
        Assert.True(
            duration <= completed - before - 1400,
            $"run durationMs {duration} includes its subcall's approval wait"
        );
        Assert.True(started >= before + 1400);
        var subcall = Assert.Single(execution.ToolScriptSubCalls!.OfType<JsonObject>());
        var subDuration = subcall["durationMs"]!.GetValue<long>();
        var subStarted = subcall["startedAt"]!.GetValue<long>();
        Assert.True(subDuration < 1000, $"subcall durationMs {subDuration} includes the wait");
        Assert.True(subStarted >= decidedAt - 500, $"subcall startedAt {subStarted} not moved");
        Assert.True(subStarted + subDuration <= completed + 1);
    }
}
