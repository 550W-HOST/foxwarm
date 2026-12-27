using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Foxwarm.Tools;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

public sealed partial class ToolApprovalGateTests
{
    private static JsonObject Choice(string kind, string scope = "session", string duration = "always") =>
        new() { ["kind"] = kind, ["scope"] = scope, ["duration"] = duration };

    private static async Task<JsonObject> Remember(ScriptFixture f, JsonObject choice)
    {
        var pending = Assert.Single(await PendingAsync(f.Owner));
        var result = await f.Manager.DecideToolApprovalAsync(f.Owner, (string)pending["id"]!, true, null,
            Administrator, ruleChoice: choice);
        Assert.True((bool)result["ruleSaved"]!);
        return Assert.Single((await f.Manager.ApprovalRuleListAsync(default))["rules"]!.AsArray())!.AsObject();
    }

    [Fact]
    public async Task Write_rule_covers_one_directory_tree_not_siblings_or_other_tools_and_can_be_revoked()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        Directory.CreateDirectory(Path.Combine(f.Work, "dist", "sub"));
        var call = Start(f, "first", "write", Write("dist/index.html"));
        var rule = await Remember(f, Choice("directory", "agent", "hour"));
        Assert.Equal("active", (string?)rule["status"]);
        Assert.Equal(3600000, (long)rule["expiresAt"]! - (long)rule["createdAt"]!);
        Assert.Null((await call).Response!["error"]);
        Assert.Null((await Start(f, "again", "write", Write("dist/sub/app.js")).WaitAsync(TimeSpan.FromSeconds(10))).Response!["error"]);
        var sibling = Start(f, "sibling", "write", Write("dist-old/file"));
        var ask = Assert.Single(await PendingAsync(f.Owner));
        await f.Manager.DecideToolApprovalAsync(f.Owner, (string)ask["id"]!, false, null, Administrator);
        await sibling;
        Assert.True(await f.Manager.Authorization.ApprovalRules.UpdateAsync(null, r => (string?)r["id"] == (string?)rule["id"]));
        var revoked = Start(f, "revoked", "write", Write("dist/next"));
        ask = Assert.Single(await PendingAsync(f.Owner));
        await f.Manager.DecideToolApprovalAsync(f.Owner, (string)ask["id"]!, false, null, Administrator);
        await revoked;
    }

    [Fact]
    public async Task Scheduled_script_uses_the_executing_sessions_rule()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var output = Path.Combine(f.Work, "timer.txt");
        var first = Start(f, "first", "write", Write(output));
        await Remember(f, Choice("file"));
        await first;
        File.Delete(output);
        var code = "call_tool('write', {'filePath':" + JsonValue.Create(output)!.ToJsonString() + ", 'content':'timer'})";
        var receipt = await f.Manager.ExecuteTimerToolAsync(f.Owner, "create_timer", new JsonObject
        {
            ["action"] = "toolscript",
            ["script"] = new JsonObject { ["code"] = code },
            ["afterSeconds"] = 0.03,
        }, default);
        Assert.Null(receipt["error"]);
        for (var i = 0; i < 400 && !File.Exists(output); ++i)
            await Task.Delay(25);
        Assert.Equal("timer", await File.ReadAllTextAsync(output));
        Assert.Single(Approvals(f.Owner));
    }

    [Fact]
    public async Task A_failed_rule_save_keeps_the_one_time_approval()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var first = Start(f, "first", "write", Write("approved"));
        var pending = Assert.Single(await PendingAsync(f.Owner));
        Directory.CreateDirectory(f.Manager.ConfigDocuments.PhysicalPath(ConfigDocumentName.ApprovalRules)!);
        var result = await f.Manager.DecideToolApprovalAsync(f.Owner, (string)pending["id"]!, true, null,
            Administrator, ruleChoice: Choice("file"));
        Assert.False((bool)result["ruleSaved"]!);
        Assert.Equal("approved", (string?)(await first).Approval!["status"]);
        Assert.Equal("payload", await File.ReadAllTextAsync(Path.Combine(f.Work, "approved")));
    }

    [Fact]
    public async Task Exec_rule_uses_the_full_command_across_directories_and_does_not_grant_terminal_or_secrets()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, "version: 1\nrules: [{op: env.exec, action: ask}]");
        var args = new JsonObject { ["command"] = "echo build" };
        var first = Start(f, "build", "exec", args.DeepClone().AsObject());
        var rule = await Remember(f, Choice("command", "all", "today"));
        Assert.Null(rule["match"]!["cwd"]);
        Assert.Null((await first).Response!["error"]);
        args["cwd"] = f.Data;
        Assert.Null((await Start(f, "elsewhere", "exec", args.DeepClone().AsObject()).WaitAsync(TimeSpan.FromSeconds(10))).Response!["error"]);
        args["command"] = "echo build && echo more";
        var other = Start(f, "other", "exec", args);
        var ask = Assert.Single(await PendingAsync(f.Owner));
        await f.Manager.DecideToolApprovalAsync(f.Owner, (string)ask["id"]!, false, null, Administrator);
        await other;
        Assert.False(await f.Manager.AllowsFreeExecAsync(f.Owner.Id, f.Owner.Agent, "master", default));
        var request = new ToolAuthorizationRequest("node", "exec", null, new(), [], f.Owner.Agent, f.Owner.Id, "master", f.Work, null, null);
        Assert.Equal(ToolAuthorizationEffect.Ask, ToolAuthorizationEvaluation.EvaluateUnrestrictedMasterExec(
            await f.Manager.Authorization.LoadAsync(default), request).Effect);
    }

    [Fact]
    public async Task Session_rule_survives_reopen_but_excludes_children_and_ends_on_move_or_deletion()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var first = Start(f, "first", "write", Write("site"));
        var id = (string)(await Remember(f, Choice("file")))["id"]!;
        await first;
        var reopened = new ApprovalRules(f.Manager.ConfigDocuments);
        Assert.Equal(id, (string?)Assert.Single(await reopened.ReadAsync(default))["id"]);
        var child = await f.Manager.CreateNamedAsync(f.Owner.Agent, "child", null, null, parentSessionId: f.Owner.Id);
        var tool = await f.Registry.ResolveAsync("write", Write("site"), "master", default, f.Owner);
        async Task<string?> Match(SessionOwner who) => (await f.Manager.AssessToolAsync(who, tool,
            new WorkspaceTools(f.Work), default, approvalRules: true)).ApprovalRuleId;
        Assert.Equal(id, await Match(f.Owner));
        Assert.Null(await Match(child));
        await f.Manager.MoveIdentityAsync(f.Owner, new() { ["newSessionId"] = "renamed" });
        Assert.Null(await Match(f.Owner));
        Assert.Empty(await f.Manager.Authorization.ApprovalRules.ReadAsync(default));
        var second = Start(f, "second", "write", Write("other"));
        await Remember(f, Choice("file"));
        await second;
        await f.Manager.DeleteAsync(f.Owner.Id, recursive: true, source: null);
        Assert.Empty(await f.Manager.Authorization.ApprovalRules.ReadAsync(default));
    }

    [Fact]
    public async Task A_rule_cannot_override_a_new_deny_or_a_second_asking_layer_or_an_edited_trigger()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var first = Start(f, "first", "write", Write("site"));
        await Remember(f, Choice("file"));
        await first;
        await f.Manager.SetAgentRulesAsync(f.Owner.Agent, JsonNode.Parse("""[{"op":"env.write","action":"deny"}]""")!.AsArray());
        var blocked = await Start(f, "blocked", "write", Write("site")).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.NotNull(blocked.Response!["error"]);
        await f.Manager.SetAgentRulesAsync(f.Owner.Agent, JsonNode.Parse("""[{"op":"env.write","action":"ask"}]""")!.AsArray());
        var other = Start(f, "another", "write", Write("site"));
        var ask = Assert.Single(await PendingAsync(f.Owner));
        Assert.Null(f.Owner.ApprovalWaiters.Offer((string)ask["id"]!));
        await f.Manager.DecideToolApprovalAsync(f.Owner, (string)ask["id"]!, false, null, Administrator);
        await other;
        await f.Manager.SetAgentRulesAsync(f.Owner.Agent, new JsonArray());
        await Policy(f.Manager, AskWrite.Replace("Writes need a decision.", "Every change needs a decision."));
        var changed = Start(f, "changed", "write", Write("site"));
        ask = Assert.Single(await PendingAsync(f.Owner));
        await f.Manager.DecideToolApprovalAsync(f.Owner, (string)ask["id"]!, false, null, Administrator);
        await changed;
    }

    [Fact]
    public async Task Only_the_winning_admin_decision_saves_a_rule_and_expiry_is_checked_on_use()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var first = Start(f, "first", "write", Write("site"));
        var id = (string)Assert.Single(await PendingAsync(f.Owner))["id"]!;
        var offer = f.Owner.ApprovalWaiters.Offer(id)!;
        Task<JsonObject> Decide(JsonObject actor) => f.Manager.DecideToolApprovalAsync(f.Owner, id, true, null,
            actor, ruleChoice: Choice("file"));
        await Assert.ThrowsAsync<ToolApprovalNotAllowedException>(() => Decide(new() { ["kind"] = "identity", ["id"] = "ops" }));
        await Assert.ThrowsAsync<ToolApprovalNotAllowedException>(() => Decide(new() { ["kind"] = "administrator", ["channel"] = new JsonObject() }));
        var race = new[] { Decide(Administrator), Decide(Administrator) };
        await Assert.ThrowsAsync<ToolApprovalNotPendingException>(() => Task.WhenAll(race));
        Assert.Single(race.Where(task => task.IsCompletedSuccessfully));
        await first;
        var rules = f.Manager.Authorization.ApprovalRules;
        var expired = Assert.Single(await rules.ReadAsync(default)).DeepClone().AsObject();
        expired["expiresAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 1;
        await rules.UpdateAsync(expired, _ => true);
        Assert.Null(await rules.MatchAsync(offer, default));
    }
}
