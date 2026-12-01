using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

public sealed class SkillRunGrantTests
{
    internal const string Policy = """
        version: 1
        defaultAction: allow
        skillRunGrants:
          - id: probe
            skill: probe
            runAs: runner/main
            timeoutSecs: 30
            callers:
              - agent: main
                session: script
              - externalId: alpha
        rules:
          - id: external-probe
            externalId: alpha
            op: skill.run_as
            targetAgent: {id: runner}
            with: {grant: probe}
            action: allow
          - id: caller-no-exec
            agent: main
            tool: {source: node, name: exec}
            action: deny
        """;

    internal static JsonObject Invocation(string name = "probe") =>
        new() { ["skillName"] = name, ["grant"] = "probe" };

    internal static string InstallSkill(
        SessionManager manager,
        SessionOwner runner,
        string code,
        string name = "probe",
        string argsSchema = ""
    )
    {
        var root = Path.Combine(manager.IdentityWorkspace(runner).ToolDirectory, "skills");
        Directory.CreateDirectory(root);
        return RunnableSkillTests.WriteSkill(
            root,
            name,
            "run:\n  entry: scripts/run.py\n  effect: Collects one synthetic value.\n  timeoutSecs: 0.001\n"
                + argsSchema,
            code: code
        );
    }

    private static async Task<SessionOwner> RunnerAsync(ScriptFixture f)
    {
        await f.Manager.CreateAgentAsync("runner", createMainSession: false);
        return await f.Manager.CreateNamedAsync("runner", "main", null, null);
    }

    private static async Task<JsonObject> CallAs(
        ScriptFixture f,
        SessionOwner owner,
        string name,
        JsonObject args
    )
    {
        var tools = new SessionToolExecutor(
            new WorkspaceTools(f.Work),
            owner,
            f.Manager,
            f.Registry
        );
        tools.BeginTurn();
        return (
            await tools.ExecuteAsync(
                new()
                {
                    ["id"] = "caller-tool",
                    ["name"] = name,
                    ["args"] = args.DeepClone(),
                },
                default
            )
        )!.AsObject();
    }

    [Fact]
    public async Task Local_source_and_runner_policy_gate_the_grant_and_hide_nested_details()
    {
        if (!MontyWorker.IsSupported || !OperatingSystem.IsLinux())
            return;
        await using var f = await ScriptFixture.Create();
        var runner = await RunnerAsync(f);
        var directory = InstallSkill(
            f.Manager,
            runner,
            "print('private stdout')\nx = call_tool('exec', {'summary':'Synthetic value', 'command':'printf marker'})\nreturn 'marker' in x['output']\n"
        );
        InstallSkill(f.Manager, f.Owner, "return 'caller shadow'\n");
        await f.Manager.Authorization.InstallAsync(Encoding.UTF8.GetBytes(Policy), default);
        var direct = await f.Call(
            "exec",
            new() { ["summary"] = "Synthetic check", ["command"] = "true" }
        );
        Assert.Equal("tool_authorization_denied", direct.FailureCode());
        var mismatch = await f.Call("run_skill", Invocation("different"));
        Assert.Equal("tool_authorization_denied", mismatch.FailureCode());
        var run = await f.Call("ctl", new() { ["command"] = "skill run probe --grant probe" });
        Assert.True(run["result"]?.GetValue<bool>() == true, run.ToJsonString());
        Assert.False(run.ContainsKey("stdout"));
        Assert.False(run.ContainsKey("subCalls"));
        var id = run["runId"]!.GetValue<string>();
        var record = await f.Manager.ToolScript.Store.ReadAsync(id, default);
        Assert.Equal(runner.Id, SessionWait.Text(record!["ownerSessionId"]));
        Assert.Contains("private stdout", SessionWait.Text(record["stdout"]));
        var proj = await f.Call("get_toolscript_run", new() { ["runId"] = id });
        Assert.True(JsonNode.DeepEquals(run, proj), proj.ToJsonString());
        var ownerProjection = await CallAs(
            f,
            runner,
            "get_toolscript_run",
            new() { ["runId"] = id }
        );
        Assert.Contains("private stdout", SessionWait.Text(ownerProjection["stdout"]));
        Assert.NotEmpty(ownerProjection["subCalls"]!.AsArray());
        var ownerList = await CallAs(f, runner, "list_toolscript_runs", new());
        Assert.True(
            JsonNode.DeepEquals(ownerProjection, Assert.Single(ownerList["runs"]!.AsArray()))
        );
        var requesterList = await f.Call("list_toolscript_runs", new());
        var requesterSummary = Assert.Single(requesterList["runs"]!.AsArray())!.AsObject();
        Assert.Equal(id, SessionWait.Text(requesterSummary["runId"]));
        Assert.False(requesterSummary.ContainsKey("stdout"));
        Assert.False(requesterSummary.ContainsKey("subCalls"));
        var path = Path.Combine(directory, "scripts", "run.py");
        await File.WriteAllTextAsync(path, "return 'updated'\n");
        Assert.Equal(
            "updated",
            SessionWait.Text((await f.Call("run_skill", Invocation()))["result"])
        );
        var target = Path.Combine(directory, "elsewhere.py");
        File.Move(path, target);
        File.CreateSymbolicLink(path, target);
        Assert.Equal(
            "skill_run_grant_failed",
            (await f.Call("run_skill", Invocation())).FailureCode()
        );
    }

    [Fact]
    public async Task A_link_in_the_data_path_is_allowed_but_a_link_in_the_skill_is_rejected()
    {
        if (!MontyWorker.IsSupported || !OperatingSystem.IsLinux())
            return;
        await using var f = await ScriptFixture.Create(linkedDataRoot: true);
        var runner = await RunnerAsync(f);
        var skill = InstallSkill(f.Manager, runner, "return 'linked-data'\n");
        await f.Manager.Authorization.InstallAsync(Encoding.UTF8.GetBytes(Policy), default);
        Assert.Equal(
            "linked-data",
            SessionWait.Text((await f.Call("run_skill", Invocation()))["result"])
        );
        var nested = Path.Combine(skill, "scripts");
        var backing = Path.Combine(skill, "backing");
        Directory.Move(nested, backing);
        Directory.CreateSymbolicLink(nested, backing);
        Assert.Equal(
            "skill_run_grant_failed",
            (await f.Call("run_skill", Invocation())).FailureCode()
        );
    }

    [Fact]
    public async Task Only_the_requester_can_answer_and_current_caller_policy_is_rechecked()
    {
        if (!MontyWorker.IsSupported || !OperatingSystem.IsLinux())
            return;
        await using var f = await ScriptFixture.Create();
        var runner = await RunnerAsync(f);
        InstallSkill(
            f.Manager,
            runner,
            "print('private')\nanswer = ask_agent('Choose one.')\nreturn answer == 'yes'\n"
        );
        await f.Manager.Authorization.InstallAsync(Encoding.UTF8.GetBytes(Policy), default);
        var paused = await f.Call("run_skill", Invocation());
        Assert.Equal("waiting", SessionWait.Text(paused["status"]));
        Assert.Equal("Choose one.", SessionWait.Text(paused["question"]));
        var args = new JsonObject
        {
            ["runId"] = paused["runId"]!.DeepClone(),
            ["continuationId"] = paused["continuationId"]!.DeepClone(),
            ["input"] = "yes",
        };
        Assert.NotNull((await CallAs(f, runner, "continue_script", args))["error"]);
        Assert.NotNull(
            (
                await CallAs(
                    f,
                    runner,
                    "cancel_toolscript_run",
                    new() { ["runId"] = paused["runId"]!.DeepClone() }
                )
            )["error"]
        );
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(
                Policy + "\n  - {action: deny, agent: main, op: skill.run_as}\n"
            ),
            default
        );
        Assert.Equal(
            "tool_authorization_denied",
            (await f.Call("continue_script", args)).FailureCode()
        );
        await f.Manager.Authorization.InstallAsync(Encoding.UTF8.GetBytes(Policy), default);
        var resumed = await f.Call("continue_script", args);
        Assert.True(resumed["result"]?.GetValue<bool>() == true, resumed.ToJsonString());
        Assert.False(resumed.ContainsKey("stdout"));
    }

    [Fact]
    public async Task Nested_approval_belongs_to_the_runner_and_returns_only_the_script_value()
    {
        if (!MontyWorker.IsSupported || !OperatingSystem.IsLinux())
            return;
        await using var f = await ScriptFixture.Create();
        var runner = await RunnerAsync(f);
        InstallSkill(
            f.Manager,
            runner,
            "call_tool('exec', {'summary':'Synthetic approval', 'command':'true'})\nreturn 'ok'\n"
        );
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(Policy + "\n  - {action: ask, agent: runner, op: env.exec}\n"),
            default
        );
        var run = f.Call("run_skill", Invocation());
        JsonObject? approval = null;
        for (var attempt = 0; attempt < 200 && !run.IsCompleted && approval is null; ++attempt)
        {
            approval = runner.Entry.WithState(state =>
                SessionApprovals.Pending(state.Meta).FirstOrDefault()?.DeepClone() as JsonObject
            );
            if (approval is null)
                await Task.Delay(25);
        }
        Assert.NotNull(approval);
        Assert.Empty(f.Owner.Entry.WithState(state => SessionApprovals.Pending(state.Meta)));
        Assert.Equal("grant", SessionWait.Text(approval["origin"]));
        Assert.Equal("probe", SessionWait.Text(approval["grantId"]));
        Assert.Equal("script", SessionWait.Text(approval["requester"]?["session"]));
        Assert.Equal(runner.Id, SessionWait.Text(approval["runAs"]));
        await f.Manager.DecideToolApprovalAsync(
            runner,
            SessionWait.Text(approval["id"])!,
            true,
            "Approver-only note",
            new() { ["kind"] = "administrator" }
        );
        var result = await run.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("ok", SessionWait.Text(result["result"]));
        Assert.DoesNotContain("Approver-only note", result.ToJsonString());
    }

    [Fact]
    public async Task Absolute_deadline_cancels_a_sleep_instead_of_producing_a_checkpoint()
    {
        if (!MontyWorker.IsSupported || !OperatingSystem.IsLinux())
            return;
        await using var f = await ScriptFixture.Create();
        var runner = await RunnerAsync(f);
        InstallSkill(f.Manager, runner, "import time\ntime.sleep(5)\nreturn 'too late'\n");
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(Policy.Replace("timeoutSecs: 30", "timeoutSecs: 1")),
            default
        );
        var result = await f.Call("run_skill", Invocation());
        Assert.Equal("cancelled", SessionWait.Text(result["status"]));
        Assert.Contains("deadline", SessionWait.Text(result["error"]));
        Assert.False(result.ContainsKey("continuationId"));
    }
}
