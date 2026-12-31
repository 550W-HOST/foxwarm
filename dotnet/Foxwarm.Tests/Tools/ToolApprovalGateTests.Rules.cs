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
            Administrator, ruleChoice: choice, displayName: "Reviewer");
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
        Assert.Equal("Reviewer", (string?)rule["displayName"]);
        Assert.Equal(3600000, (long)rule["expiresAt"]! - (long)rule["createdAt"]!);
        Assert.True((bool)rule["sessionExists"]!);
        var approved = await call;
        Assert.Null(approved.Response!["error"]);
        Assert.Equal((string?)rule["id"], (string?)approved.Approval!["ruleId"]);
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
    public async Task Patch_offers_only_any_file_and_shares_that_rule_with_ordinary_edits()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite.Replace("name: write", "name: edit"));
        JsonObject Patch(string file) => new()
        {
            ["apply_patch"] = $"*** Begin Patch\n*** Add File: {file}\n+hello\n*** End Patch",
        };
        var first = Start(f, "first", "edit", Patch("first.txt"));
        var ask = Assert.Single(await PendingAsync(f.Owner));
        var offer = f.Owner.ApprovalWaiters.Offer((string)ask["id"]!)!;
        Assert.Equal("anyFile", (string?)Assert.Single(offer.Preview(TimeZoneInfo.Utc)["choices"]!.AsArray())!["kind"]);
        await Remember(f, Choice("anyFile"));
        Assert.Null((await first).Response!["error"]);
        var next = Start(f, "more", "edit", Patch("second.txt"));
        Assert.Null((await next.WaitAsync(TimeSpan.FromSeconds(10))).Response!["error"]);
        var ordinary = Start(f, "ordinary", "edit", new()
        {
            ["filePath"] = "second.txt", ["oldText"] = "hello", ["newText"] = "updated",
        });
        Assert.Null((await ordinary.WaitAsync(TimeSpan.FromSeconds(10))).Response!["error"]);
        Assert.Equal("updated", (await File.ReadAllTextAsync(Path.Combine(f.Work, "second.txt"))).Trim());
    }

    [Fact]
    public async Task An_unnamed_ask_keeps_its_rule_when_an_earlier_rule_is_inserted_and_removed()
    {
        await using var f = await ScriptFixture.Create();
        const string policy = "version: 1\nrules:\n  - {op: env.write, action: ask}";
        await Policy(f.Manager, policy);
        var first = Start(f, "first", "write", Write("site"));
        var rule = await Remember(f, Choice("anyFile"));
        Assert.Null(rule["anchor"]!["id"]);
        await first;
        await Policy(f.Manager, policy.Replace("rules:", "rules:\n  - {op: env.read, action: allow}"));
        Assert.Null((await Start(f, "inserted", "write", Write("second")).WaitAsync(TimeSpan.FromSeconds(10))).Response!["error"]);
        Assert.Equal("active", (string?)(await f.Manager.ApprovalRuleListAsync(default))["rules"]![0]!["status"]);
        await Policy(f.Manager, policy);
        Assert.Null((await Start(f, "removed", "write", Write("third")).WaitAsync(TimeSpan.FromSeconds(10))).Response!["error"]);
    }

    [Fact]
    public async Task A_named_ask_survives_unrelated_insertions_but_never_overrides_a_new_first_match()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var first = Start(f, "first", "write", Write("site"));
        var rule = await Remember(f, Choice("anyFile"));
        Assert.Equal("Writes need a decision.", (string?)rule["anchor"]!["reason"]);
        await first;
        Task Insert(string item) => Policy(f.Manager, AskWrite.Replace("rules:", $"rules:\n  - {item}"));
        await Insert("{op: env.read, action: allow}");
        Assert.Null((await Start(f, "second", "write", Write("another")).WaitAsync(TimeSpan.FromSeconds(10))).Response!["error"]);
        await Insert("{op: env.write, action: deny}");
        Assert.NotNull((await Start(f, "denied", "write", Write("site"))).Response!["error"]);
        await Insert("{op: env.write, action: ask}");
        var other = Start(f, "third", "write", Write("site"));
        var ask = Assert.Single(await PendingAsync(f.Owner));
        await f.Manager.DecideToolApprovalAsync(f.Owner, (string)ask["id"]!, false, null, Administrator);
        await other;
    }

    [Theory]
    [InlineData("{broken")]
    [InlineData("{\"version\":2,\"rules\":[]}")]
    public async Task An_unreadable_document_preserves_approval_and_deletion_without_overwriting_it(string raw)
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var path = f.Manager.ConfigDocuments.PhysicalPath(ConfigDocumentName.ApprovalRules)!;
        await File.WriteAllTextAsync(path, raw);
        await Assert.ThrowsAnyAsync<Exception>(() => f.Manager.ApprovalRuleListAsync(default));
        var call = Start(f, "first", "write", Write("site"));
        var pending = Assert.Single(await PendingAsync(f.Owner));
        var result = await f.Manager.DecideToolApprovalAsync(f.Owner, (string)pending["id"]!, true, null,
            Administrator, ruleChoice: Choice("file"));
        Assert.False((bool)result["ruleSaved"]!);
        Assert.Null((await call).Response!["error"]);
        await f.Manager.DeleteAsync(f.Owner.Id, recursive: true, source: null);
        Assert.Equal(raw, await File.ReadAllTextAsync(path));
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
        var approval = (await first).Approval!;
        Assert.Equal("approved", (string?)approval["status"]);
        Assert.Null(approval["ruleId"]);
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
        Assert.Equal("triggerChanged", (string?)(await f.Manager.ApprovalRuleListAsync(default))["rules"]![0]!["inactiveReason"]);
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
        _ = Assert.Single(race, task => task.IsCompletedSuccessfully);
        await first;
        var rules = f.Manager.Authorization.ApprovalRules;
        var expired = Assert.Single(await rules.ReadAsync(default)).DeepClone().AsObject();
        expired["expiresAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - 1;
        await rules.UpdateAsync(expired, _ => true);
        Assert.Null(await rules.MatchAsync(offer, default));
    }
}
