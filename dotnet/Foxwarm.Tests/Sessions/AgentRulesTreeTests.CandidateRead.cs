using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using static Foxwarm.Tests.ApprovalStagingSupport;

namespace Foxwarm.Tests;

public sealed partial class AgentRulesTreeTests
{
    private static async Task<JsonNode?> InstallPolicy(ExternalChannelFixture f, SessionOwner owner, string yaml)
    {
        var file = Path.Combine(f.Manager.IdentityWorkspace(owner).ToolDirectory, "candidate.yaml");
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        await File.WriteAllTextAsync(file, yaml);
        return await f.ToolAsync("set_config", new() { ["target"] = "tool-rules", ["filePath"] = file }, owner);
    }

    [Theory]
    [InlineData("""[{"node":["box","gpu"],"action":"allow"},{"node":"*","action":"deny"}]""")]
    [InlineData("""[{"node":{"exact":"master"},"action":"deny"}]""")]
    [InlineData("""[{"tool":{"source":"node"},"node":"master","action":"deny"}]""")]
    [InlineData("""[{"op":"env.*","node":"master","action":"deny"}]""")]
    [InlineData("""[{"tool":"read","args":{"filePath":{"exists":true}},"action":"deny"}]""")]
    public async Task Candidate_read_restrictions_block_management_for_the_Agent_and_its_descendants(string json)
    {
        await using var f = await ConfigurationFixture();
        var child = await ChildAgent(f, "child");
        var grandchild = await ChildAgent(f, "grandchild", child);
        await ChildAgent(f, "other");
        await f.Manager.SetAgentRulesAsync("child", Rules(json));
        Denied(await InstallPolicy(f, child, "version: 1\ndefaultAction: allow\n"));
        Denied(await ReplaceRules(f, child, "other", new JsonArray()));
        Denied(await ReplaceRules(f, grandchild, "child", new JsonArray()));
        Denied(await ReplaceRules(f, child, "child", new JsonArray()));
        Assert.True(JsonNode.DeepEquals(Rules(json), f.Manager.AgentMetadataSnapshot["child"]!["rules"]));
        Successful(await ReplaceRules(f, child, "grandchild", new JsonArray()));
    }

    [Theory]
    [InlineData("tool: read, path: {allWithin: '/'}", "deny")]
    [InlineData("op: env.read, path: {within: '/'}", "deny")]
    [InlineData("tool: read, path: {allWithin: '/'}", "ask")]
    [InlineData("op: env.read, path: {within: '/'}", "ask")]
    [InlineData("tool: read, path: {anyNotWithin: '/'}", "outside")]
    [InlineData("op: env.read, path: {notWithin: '/'}", "outside")]
    public async Task Candidate_read_projection_recognizes_a_filesystem_wide_rule(string selector, string expected)
    {
        await using var f = await Fixture();
        var child = await ChildAgent(f, "child");
        var action = expected == "outside" ? "ask" : expected;
        if (OperatingSystem.IsWindows())
            selector = selector.Replace("'/'", @"'C:\'");
        await ListPolicy(f, $$"""
            version: 1
            defaultAction: allow
            rules:
            - {tool: read, path: {allWithin: '${agent.memoryDir}'}, action: deny}
            - {id: root, {{selector}}, action: {{action}}}
            """);
        var call = ReplaceRules(f, child, "main", new JsonArray());
        // A single drive cannot cover all possible Windows candidates.
        if (expected == "ask" || OperatingSystem.IsWindows() && expected == "outside")
        {
            var pending = await PendingAsync(child);
            Assert.Equal("root", (string?)pending["rules"]![0]!["id"]);
            await Approve(f.Manager, child, pending);
        }
        var result = await call.WaitAsync(TimeSpan.FromSeconds(10));
        if (expected == "deny" && !OperatingSystem.IsWindows())
            Denied(result);
        else
            Successful(result);
    }

    [Theory]
    [InlineData("node: {exact: master}")]
    [InlineData("tool: {source: node, name: read}")]
    [InlineData("op: env.read, node: master")]
    public async Task A_global_candidate_read_deny_overrides_default_allow(string selector)
    {
        await using var f = await ConfigurationFixture();
        var child = await ChildAgent(f, "child");
        var policy = $$"""
            version: 1
            defaultAction: allow
            rules:
            - {agent: child, {{selector}}, action: deny}
            """;
        await ListPolicy(f, policy);
        Denied(await InstallPolicy(f, child, policy));
        Denied(await ReplaceRules(f, child, "main", new JsonArray()));
        Successful(await ReplaceRules(f, child, "child", Rules("""[{"action":"deny","tool":"exec"}]""")));
    }

    [Theory]
    [InlineData("- {tool: read, path: {allWithin: '${agent.dir}'}, action: allow}")]
    [InlineData("- {op: env.read, node: master, path: {within: '${agent.dir}'}, action: allow}")]
    public async Task A_possible_path_scoped_read_counts_for_management(string read)
    {
        await using var f = await ConfigurationFixture();
        var child = await ChildAgent(f, "child");
        const string policy = "version: 1\ndefaultAction: deny\nrules:\n- {tool: [set_agent_rules, set_config], action: allow}\n";
        await ListPolicy(f, policy + read);
        Successful(await InstallPolicy(f, child, policy + read));
        Successful(await ReplaceRules(f, child, "main", new JsonArray()));
    }

    [Theory]
    [InlineData("", false)]
    [InlineData("- {tool: read, node: box, action: allow}", false)]
    [InlineData("- {tool: read, path: {allWithin: '${agent.dir}'}, action: allow}", true)]
    [InlineData("- {op: env.read, node: master, action: ask}", true)]
    public async Task Visibility_requires_the_candidate_read_in_addition_to_the_setter(string read, bool visible)
    {
        await using var f = await ListFixture();
        var child = await ChildAgent(f, "child");
        await f.Manager.CreateAgentAsync("other", createMainSession: false);
        await ListPolicy(f, $$"""
            version: 1
            defaultAction: deny
            rules:
            - {tool: [list_agents, set_agent_rules, set_config], action: allow}
            {{read}}
            """);
        var list = await f.ToolAsync("list_agents", new JsonObject(), child);
        Successful(list);
        Assert.Equal(visible, list!["agents"]!.AsArray().Any(row => (string?)row!["id"] == "other"));
        if (!visible)
            Denied(await ReplaceRules(f, child, "other", new JsonArray()));
    }

    [Fact]
    public async Task The_ceiling_can_deny_the_candidate_read_and_self_denials_explain_the_allowed_edit()
    {
        await using var f = await ConfigurationFixture();
        var child = await ChildAgent(f, "child", rules: Rules("""[{"action":"deny","tool":"exec"}]"""));
        f.Manager.Authorization.CeilingSource = new RuleCeiling("env.read");
        f.Manager.Authorization.OperatorCeilingChanged();
        var self = await ReplaceRules(f, child, "child", new JsonArray());
        Denied(self);
        Assert.Contains("prepend deny", (string?)self!["error"]);
        var other = await ReplaceRules(f, child, "main", new JsonArray());
        Denied(other);
        Assert.DoesNotContain("prepend deny", (string?)other!["error"]);
        foreach (var compact in new[] { false, true })
        {
            var result = await f.ToolAsync("explain_tool_authorization", new JsonObject
            {
                ["compact"] = compact,
                ["probes"] = new JsonArray(new JsonObject
                {
                    ["sessionId"] = child.Id,
                    ["toolId"] = "builtin:set_agent_rules",
                    ["args"] = Obj("""{"agentName":"child","rules":[]}"""),
                }),
            });
            Successful(result);
            var row = result!["probes"]![0]!;
            var variant = compact ? row : row["active"]!;
            Assert.Equal("deny", (string?)variant["decision"]);
            Assert.Equal((string?)self["error"], (string?)variant["reason"]);
        }
    }

    [Fact]
    public async Task Approval_to_clear_self_expires_when_an_administrator_adds_a_restriction()
    {
        await using var f = await Fixture();
        var child = await ChildAgent(f, "child", rules: Rules("""[{"action":"deny","tool":"write"}]"""));
        await ListPolicy(f, "version: 1\nrules:\n- {tool: set_config, action: ask}\n");
        var call = ReplaceRules(f, child, "child", new JsonArray());
        var pending = await PendingAsync(child);
        var live = Rules("""[{"action":"deny","tool":"exec"},{"action":"deny","tool":"write"}]""");
        await f.Manager.SetAgentRulesAsync("child", live);
        await Approve(f.Manager, child, pending);
        Denied(await call);
        Assert.True(JsonNode.DeepEquals(live, f.Manager.AgentMetadataSnapshot["child"]!["rules"]));
    }

    [Theory]
    [InlineData("tool: {source: node, name: read}")]
    [InlineData("op: env.read, node: master")]
    public async Task Candidate_read_approval_covers_the_replacement_and_rechecks_the_target(string selector)
    {
        await using var f = await ConfigurationFixture();
        var child = await ChildAgent(f, "child");
        await ListPolicy(f, $$$"""
            version: 1
            rules:
            - {id: review, {{{selector}}}, action: ask, approval: {approvers: [ops]}}
            """);
        await f.Manager.SetAgentRulesAsync("main", Rules("""[{"action":"deny","tool":"exec"}]"""));
        var call = ReplaceRules(f, child, "main", new JsonArray());
        var pending = await PendingAsync(child);
        Assert.Equal(new[] { "ops" }, Approvers(pending));
        Assert.Contains("1", (string?)pending["summary"]);
        var next = Rules("""[{"action":"deny","tool":"write"}]""");
        await f.Manager.SetAgentRulesAsync("main", next);
        await Approve(f.Manager, child, pending);
        Denied(await call);
        Assert.True(JsonNode.DeepEquals(next, f.Manager.AgentMetadataSnapshot["main"]!["rules"]));
        var retry = ReplaceRules(f, child, "main", new JsonArray());
        var second = await PendingAsync(child);
        await f.Manager.DecideToolApprovalAsync(child, Id(second), true, null,
            new JsonObject { ["kind"] = "identity", ["id"] = "ops" });
        Successful(await retry);
    }
}
