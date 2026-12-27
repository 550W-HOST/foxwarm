using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

// Background run_script: wait like exec, then detach and report the outcome as an event.
[Trait("Backend", "neutral")]
public sealed class ToolScriptBackgroundTests
{
    private static bool Supported => OperatingSystem.IsLinux() && MontyWorker.IsSupported;

    private static async Task<JsonObject> Call(
        ScriptFixture f,
        string name,
        JsonObject args,
        CancellationToken token = default
    ) =>
        (
            await f.Tools.ExecuteAsync(
                new JsonObject
                {
                    ["id"] = "background-script",
                    ["name"] = name,
                    ["args"] = args.DeepClone(),
                },
                token
            )
        )!.AsObject();

    private static JsonObject Background(string code, double? timeoutSecs = 1)
    {
        var args = new JsonObject { ["code"] = code, ["mode"] = "background" };
        if (timeoutSecs is double seconds)
            args["timeoutSecs"] = seconds;
        return args;
    }

    // A nested exec that blocks until the test creates the release file.
    private static string Blocking(string release) =>
        "call_tool('exec', {'command': "
        + JsonSerializer.Serialize(
            $"for n in $(seq 1 1500); do test -f '{release}' && break; sleep 0.02; done"
        )
        + ", 'timeout': 60})\n";

    private static string Directory(ScriptFixture f) =>
        f.Manager.IdentityWorkspace(f.Owner)!.ToolDirectory;

    private static async Task<QueueItem> Event(SessionOwner owner, string runId)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        while (true)
        {
            var item = owner.Entry.WithState(state =>
                state.Queue.FirstOrDefault(value =>
                    SessionWait.Text(value.OpenFields?["execId"]) == runId
                )
            );
            if (item is not null)
                return item;
            await Task.Delay(20, deadline.Token);
        }
    }

    private static string Text(QueueItem item) => item.Parts![0]["system"]!.GetValue<string>();

    private static int Events(SessionOwner owner, string runId) =>
        owner.Entry.WithState(state =>
            state.Queue.Count(value => SessionWait.Text(value.OpenFields?["execId"]) == runId)
        );

    private static async Task Until(Func<bool> condition)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        while (!condition())
            await Task.Delay(20, deadline.Token);
    }

    [Fact]
    public async Task Parallel_run_publishes_only_foreground_changes_and_then_follows_live_cwd()
    {
        if (!Supported)
            return;
        await using var f = await ScriptFixture.Create();
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(), f.Tools);
        var root = Directory(f);
        var release = Path.Combine(root, "release");
        var live = System.IO.Directory.CreateDirectory(Path.Combine(root, "live")).FullName;
        var script = Background(
            "call_tool('exec', {'command':'mkdir early && cd early'})\n"
                + Blocking(release)
                + "call_tool('exec', {'command':'mkdir late && cd late'})\n"
                + "return call_tool('write', {'filePath':'result','content':'done'})"
        );
        var parts = await host.ExecuteToolBatchAsync(ToolCallControls.Plan([
            ActivityIndexTests.Call("exec", "exec", new() { ["command"] = "mkdir other && cd other" }),
            ActivityIndexTests.Call("script", "run_script", script),
        ]), default).WaitAsync(TimeSpan.FromSeconds(30));
        var receipt = parts[1]!["functionResponse"]!["response"]!;
        Assert.Equal("running", SessionWait.Text(receipt["status"]));
        Assert.Equal(Path.Combine(root, "early"), f.Manager.ExecutionPlacement(f.Owner).Cwd);
        await f.Owner.UpdateCwdAsync(live);
        await File.WriteAllTextAsync(release, "go");
        var completion = await Event(f.Owner, SessionWait.Text(receipt["runId"])!);
        Assert.Contains("status: completed", Text(completion));
        Assert.Equal(Path.Combine(live, "late"), f.Manager.ExecutionPlacement(f.Owner).Cwd);
        Assert.True(File.Exists(Path.Combine(live, "late", "result")));
    }

    [Fact]
    public async Task A_longer_run_detaches_runs_past_its_wait_and_reports_completion_once()
    {
        if (!Supported)
            return;
        await using var f = await ScriptFixture.Create();
        var release = Path.Combine(Directory(f), "release");
        var after = Path.Combine(Directory(f), "after");
        var started = DateTimeOffset.UtcNow;
        var receipt = await Call(
            f,
            "run_script",
            Background(
                "print('before')\n"
                    + Blocking(release)
                    + "call_tool('write', {'filePath': "
                    + JsonSerializer.Serialize(after)
                    + ", 'content': 'x'})\nprint('after')\nreturn {'done': True}\n"
            )
        );
        Assert.True(DateTimeOffset.UtcNow - started < TimeSpan.FromSeconds(10));
        Assert.Equal("running", SessionWait.Text(receipt["status"]));
        Assert.Equal("before\n", SessionWait.Text(receipt["stdout"]));
        Assert.NotNull(receipt["notice"]);
        var runId = SessionWait.Text(receipt["runId"])!;
        Assert.True(f.Manager.ToolScript.IsDetached(f.Owner.Id, runId));
        // The run ID is an ordinary wait source of its owner only.
        var other = await f.Manager.CreateNamedAsync("main", "other", null, null);
        Assert.Throws<InvalidDataException>(() =>
            f.Manager.ValidateWait(other, new JsonObject { ["waitExecIds"] = new JsonArray(runId) })
        );
        await f.Manager.DeclareWaitAsync(
            f.Owner,
            new JsonObject
            {
                ["waitExecIds"] = new JsonArray(runId),
                ["wakeIfNoActivityAfterSeconds"] = null,
            }
        );
        Assert.NotNull(f.Owner.WaitSnapshot());
        await File.WriteAllTextAsync(release, "go");
        var completion = await Event(f.Owner, runId);
        var text = Text(completion);
        Assert.Contains("type=\"background-script-finished\"", text);
        Assert.Contains("runId: " + runId, text);
        Assert.Contains("status: completed", text);
        Assert.Contains("result: {\"done\":true}", text);
        Assert.True(File.Exists(after));
        Assert.Null(f.Owner.WaitSnapshot());
        // The wait limit is not a time budget: the run did not pause at a checkpoint.
        var record = await Call(f, "get_toolscript_run", new JsonObject { ["runId"] = runId });
        Assert.Equal("completed", SessionWait.Text(record["status"]));
        Assert.Equal("before\nafter\n", SessionWait.Text(record["stdout"]));
        await Until(() => !f.Manager.ToolScript.IsDetached(f.Owner.Id, runId));
        await Task.Delay(100);
        Assert.Equal(1, Events(f.Owner, runId));
        // A queued completion remains a valid wait source.
        f.Manager.ValidateWait(f.Owner, new JsonObject { ["waitExecIds"] = new JsonArray(runId) });
    }

    [Fact]
    public async Task A_queued_purpose_masks_a_secret_before_it_is_shortened()
    {
        await using var f = await ScriptFixture.Create();
        var secret = new string('s', 40);
        var entry = f.Owner.Entry;
        entry.WithState(state =>
        {
            state.HistoryRedaction = (_, message, _) =>
                JsonNode.Parse(message.ToJsonString().Replace(secret, "[masked]"))!.AsObject();
            return true;
        });
        // The secret starts before the 200-character limit and ends after it.
        await entry.SaveLane.CommitBackgroundExecCompletionAsync(
            "quiet-owl",
            "done",
            new string('a', 180) + secret + " tail"
        );
        var purpose = entry.WithState(state => state.Queue[^1].Purpose)!;
        Assert.Contains("[masked]", purpose);
        Assert.DoesNotContain("sss", purpose);
        Assert.True(purpose.Length <= 200);
    }

    [Fact]
    public async Task Shutdown_cancels_a_detached_run_without_an_event_and_restart_drops_its_wait()
    {
        if (!Supported)
            return;
        var f = await ScriptFixture.Create();
        string runId;
        try
        {
            var receipt = await Call(f, "run_script", Background("while True:\n    pass\n"));
            runId = SessionWait.Text(receipt["runId"])!;
            await f.Manager.DeclareWaitAsync(
                f.Owner,
                new JsonObject { ["waitExecIds"] = new JsonArray(runId) }
            );
            await f.Manager.ShutdownAsync();
            var record = await f.OpenRunStore().ReadAsync(runId, default);
            Assert.Equal("cancelled", SessionWait.Text(record!["status"]));
            Assert.Equal(MainToolScript.ShutdownCancellation, SessionWait.Text(record["error"]));
            Assert.Equal(0, Events(f.Owner, runId));
        }
        finally
        {
            await f.DisposeAsync();
        }
        Assert.True(SessionSaveLane.LostAfterRestart(runId));
        Assert.False(SessionSaveLane.LostAfterRestart("exec_like_id"));
    }
}
