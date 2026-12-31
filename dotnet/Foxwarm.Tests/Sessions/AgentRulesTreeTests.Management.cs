using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using static Foxwarm.Tests.ApprovalStagingSupport;

namespace Foxwarm.Tests;

public sealed partial class AgentRulesTreeTests
{
    private static Task<JsonNode?> ReplaceRules(
        ExternalChannelFixture f,
        SessionOwner caller,
        string target,
        JsonNode rules
    ) => f.ToolAsync("set_agent_rules", new JsonObject
    {
        ["rules"] = rules.DeepClone(),
        ["agentName"] = target,
    }, caller);

    private const string NoGlobalWrite = """
        version: 1
        defaultAction: allow
        rules:
        - {op: config.write, with: {target: tool-rules}, action: deny}
        """;

    [Fact]
    public async Task Self_restriction_keeps_the_expanded_suffix_including_approval_and_disabled_rules()
    {
        await using var f = await Fixture();
        var child = await ChildAgent(f, "child");
        var other = await ChildAgent(f, "other");
        await ListPolicy(f, NoGlobalWrite);
        var initial = Obj("""
            {"script":"return [{'action':'ask','tool':'read','approval':{'approvers':['ops']}},{'id':'off','action':'allow','enabled':False}]"}
            """);
        Successful(await ReplaceRules(f, child, "child", initial));
        var narrowed = Rules("""
            [{"action":"deny","tool":"write"},
             {"action":"ask","match":{"tool":"read"},"approval":{"approvers":["ops"]}},
             {"id":"off","action":"allow","enabled":false}]
            """);
        Successful(await ReplaceRules(f, child, "child", narrowed));
        foreach (var action in new[] { "allow", "ask" })
        {
            var invalid = narrowed.DeepClone().AsArray();
            invalid.Insert(0, new JsonObject { ["action"] = action });
            Denied(await ReplaceRules(f, child, "child", invalid));
        }
        var weaker = narrowed.DeepClone();
        weaker[1]!["approval"]!["approvers"] = new JsonArray("ops", "others");
        Denied(await ReplaceRules(f, child, "child", weaker));
        Denied(await ReplaceRules(f, child, "child", initial));
        Denied(await ReplaceRules(f, child, "child", new JsonArray()));
        Denied(await ReplaceRules(f, child, other.Agent, new JsonArray()));
        Denied(await ReplaceRules(f, child, f.Owner.Agent, new JsonArray()));
        Assert.True(JsonNode.DeepEquals(narrowed, f.Manager.AgentMetadataSnapshot["child"]!["rules"]));
        Successful(await ReplaceRules(f, f.Owner, "child", new JsonArray()));
    }

    [Fact]
    public async Task Default_allow_grants_replacement_but_both_the_caller_chain_and_the_tool_gate_apply()
    {
        await using var f = await Fixture();
        var child = await ChildAgent(f, "child");
        var sibling = await ChildAgent(f, "sibling");
        var grandchild = await ChildAgent(f, "grandchild", child);
        var denyExec = Rules("""[{"tool":"exec","action":"deny"}]""");
        Successful(await ReplaceRules(f, child, child.Agent, denyExec));
        Successful(await ReplaceRules(f, child, sibling.Agent, denyExec));
        Successful(await ReplaceRules(f, child, child.Agent, new JsonArray()));
        Successful(await ReplaceRules(f, grandchild, f.Owner.Agent, denyExec));
        var noConfig = Rules("""[{"tool":"set_config","action":"deny"}]""");
        Successful(await ReplaceRules(f, f.Owner, child.Agent, noConfig));
        Denied(await ReplaceRules(f, grandchild, sibling.Agent, new JsonArray()));
        Successful(await ReplaceRules(f, child, grandchild.Agent, denyExec));
        await f.Manager.SetAgentRulesAsync("child", Rules("""[{"op":"agent.manage","action":"deny"}]"""));
        Denied(await ReplaceRules(f, child, child.Agent, new JsonArray()));
        Denied(await ReplaceRules(f, child, grandchild.Agent, new JsonArray()));
        Assert.Equal(1, f.Manager.AgentRuleCount(grandchild.Agent));
    }

    [Theory]
    [InlineData("{tool: set_config, args: {target: config}, action: allow}", false)]
    [InlineData("{op: config.write, with: {target: models}, action: allow}", false)]
    [InlineData("{tool: set_config, args: {target: tool-rules, filePath: fixed}, action: allow}", false)]
    [InlineData("{tool: set_config, args: {target: tool-rules}, action: allow}", true)]
    [InlineData("{op: config.write, with: {target: tool-rules}, action: allow}", true)]
    public async Task Global_write_scope_decides_foreign_rule_management_and_agent_visibility(string grant, bool allowed)
    {
        await using var f = await ListFixture();
        var child = await ChildAgent(f, "child");
        await f.Manager.CreateAgentAsync("other", createMainSession: false);
        await ListPolicy(f, $$"""
            version: 1
            defaultAction: deny
            rules:
            - {tool: {source: builtin, name: [list_agents, set_agent_rules]}, action: allow}
            - {op: env.read, node: master, action: allow}
            - {{grant}}
            """);
        var list = await f.ToolAsync("list_agents", new JsonObject(), child);
        Successful(list);
        Assert.Equal(allowed, list!["agents"]!.AsArray().Any(row => (string?)row!["id"] == "other"));
        var call = await ReplaceRules(f, child, "other", Rules("""[{"action":"deny"}]"""));
        if (allowed)
            Successful(call);
        else
            Denied(call);
        Assert.Equal(allowed ? 1 : 0, f.Manager.AgentRuleCount("other"));
    }

    [Fact]
    public async Task A_pending_self_restriction_cannot_overwrite_a_new_layer_on_the_original_approval()
    {
        await using var f = await Fixture();
        var child = await ChildAgent(f, "child");
        await ListPolicy(f, """
            version: 1
            rules:
            - {tool: set_agent_rules, action: ask, approval: {approvers: [ops]}}
            - {tool: set_config, action: ask, approval: {approvers: [admins]}}
            """);
        var call = ReplaceRules(f, child, "child", Rules("""[{"tool":"read","action":"deny"}]"""));
        var approval = await PendingAsync(child);
        Assert.Equal(new[] { "ops" }, Approvers(approval));
        var live = Rules("""[{"tool":"write","action":"deny"}]""");
        await f.Manager.SetAgentRulesAsync("child", live);
        await Approve(f.Manager, child, approval);
        Denied(await call);
        Assert.True(JsonNode.DeepEquals(live, f.Manager.AgentMetadataSnapshot["child"]!["rules"]));
    }

    [Fact]
    public async Task Conditional_file_restrictions_are_not_skipped_by_default_allow()
    {
        await using var f = await Fixture();
        var child = await ChildAgent(f, "child");
        await ListPolicy(f, """
            version: 1
            defaultAction: allow
            rules:
            - {tool: set_config, args: {target: config}, action: allow}
            - {tool: set_config, args: {filePath: fixed}, action: deny}
            """);
        Denied(await ReplaceRules(f, child, "main", new JsonArray()));
        Successful(await ReplaceRules(f, child, child.Agent, Rules("""[{"action":"deny","tool":"read"}]""")));
    }

    private sealed class RuleCeiling(string operation = "config.write") : IOperatorCeilingSource
    {
        public OperatorCeilingDocument Read() => new("profile:hosted", $$"""
            version: 1
            rules:
            - {agent: child, op: {{operation}}, action: deny}
            """);
    }

    [Fact]
    public async Task Ceiling_limits_the_management_grant_but_preserves_descendant_authority()
    {
        await using var f = await Fixture();
        f.Manager.Authorization.CeilingSource = new RuleCeiling();
        f.Manager.Authorization.OperatorCeilingChanged();
        var child = await ChildAgent(f, "child");
        Denied(await ReplaceRules(f, child, "main", new JsonArray()));
        Successful(await ReplaceRules(f, f.Owner, child.Agent, Rules("""[{"action":"deny"}]""")));
    }

    [Fact]
    public async Task Global_write_approval_combines_with_the_local_gate_for_the_exact_replacement()
    {
        await using var f = await Fixture();
        var child = await ChildAgent(f, "child");
        await ListPolicy(f, """
            version: 1
            rules:
            - {tool: set_agent_rules, action: ask, approval: {approvers: [ops, admins]}}
            - {tool: set_config, args: {target: tool-rules}, action: ask, approval: {approvers: [admins, team]}}
            """);
        var call = ReplaceRules(f, child, "main", Rules("""[{"action":"deny","tool":"write"}]"""));
        var approval = await PendingAsync(child);
        Assert.Equal(new[] { "admins" }, Approvers(approval));
        Assert.Equal(0, f.Manager.AgentRuleCount("main"));
        Assert.Equal(2, approval["rules"]!.AsArray().Count);
        Task Decide(string id) => f.Manager.DecideToolApprovalAsync(
            child, Id(approval), true, null, new JsonObject { ["kind"] = "identity", ["id"] = id }
        );
        await Assert.ThrowsAsync<ToolApprovalNotAllowedException>(() => Decide("ops"));
        await Decide("admins");
        Successful(await call);
        Assert.Equal(1, f.Manager.AgentRuleCount("main"));
    }
}
