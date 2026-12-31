using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AgentRulesTreeTests
{
    [Theory]
    [InlineData("""[{"tool":"list_agents","action":"deny"}]""")]
    [InlineData("""{"script":"return data","data":[{"tool":"list_agents","action":"deny"}]}""")]
    public async Task Rule_snapshot_preserves_the_authored_layer_and_its_effect(string layer)
    {
        await using var f = await Fixture();
        var parent = await ChildAgent(f, "parent", rules: Rules("""[{"tool":"read","action":"deny"}]"""));
        Successful(await f.ToolAsync("create_agent", new JsonObject
        {
            ["agentName"] = "origin",
            ["rules"] = JsonNode.Parse(layer),
        }, parent));
        var reader = f.Manager.AgentCatalog.MinimumReaderVersion();
        await ListPolicy(f, """
            version: 1
            rules:
            - {id: caller-rule, agent: parent, tool: write, action: deny}
            - {id: source-rule, session: 'origin/*', tool: write, action: deny}
            - {id: exact-rule, match: {session: origin/main}, action: allow}
            """);
        var result = await f.ToolAsync("ctl", Obj("""{"command":"agent create copy --rules-from origin"}"""), parent);
        Successful(result);
        foreach (var warning in new[] { "parent", "source-rule", "caller-rule", "exact-rule" })
            Assert.Contains(warning, result!.ToJsonString());
        Assert.Equal(reader, f.Manager.AgentCatalog.MinimumReaderVersion());
        Assert.Equal(layer, f.Manager.AgentMetadataSnapshot["copy"]!["rules"]!.ToJsonString());
        var explained = await f.ToolAsync("explain_tool_authorization", Obj("""
            {"probes":[{"sessionId":"origin/main","source":"builtin","name":"list_agents","args":{}},
                       {"sessionId":"copy/main","source":"builtin","name":"list_agents","args":{}}]}
            """));
        Successful(explained);
        Assert.All(explained!["probes"]!.AsArray(), p => Assert.Equal("deny", (string?)p!["active"]!["decision"]));
        await f.Manager.SetAgentRulesAsync("origin", new JsonArray());
        Assert.Equal(layer, f.Manager.AgentMetadataSnapshot["copy"]!["rules"]!.ToJsonString());
    }

    [Fact]
    public async Task Approval_shows_the_source_layer_and_never_installs_a_different_snapshot()
    {
        await using var f = await Fixture();
        var rules = Rules("""[{"tool":"read","action":"deny"}]""");
        await ChildAgent(f, "origin", rules: rules);
        await ListPolicy(f, "version: 1\nrules:\n- {tool: create_agent, action: ask}\n");
        var request = Obj("""{"agentName":"copy","rulesFrom":"origin"}""");
        var call = f.ToolAsync("create_agent", request);
        var first = await ApprovalStagingSupport.PendingAsync(f.Owner);
        Assert.True(JsonNode.DeepEquals(rules, first["args"]!["copiedRules"]));
        await f.Manager.SetAgentRulesAsync("origin", new JsonArray());
        await ApprovalStagingSupport.Approve(f.Manager, f.Owner, first);
        Denied(await call);
        Assert.DoesNotContain("copy", f.Manager.Agents());
        var retry = f.ToolAsync("create_agent", request);
        var second = await ApprovalStagingSupport.PendingAsync(f.Owner);
        Assert.Empty(second["args"]!["copiedRules"]!.AsArray());
        await ApprovalStagingSupport.Approve(f.Manager, f.Owner, second);
        Successful(await retry);
    }

    [Fact]
    public async Task Creation_names_only_enabled_identity_rules_and_missing_ancestors()
    {
        await using var f = await Fixture();
        var rules = Rules("""[{"tool":"read","action":"deny"}]""");
        var gated = await ChildAgent(f, "gated", rules: rules);
        await ChildAgent(f, "origin", gated);
        await ListPolicy(f, """
            version: 1
            rules:
            - {id: by-set, agent: {oneOf: [gated, other]}, tool: write, action: deny}
            - {id: by-value, agent: {equals: origin}, tool: write, action: deny}
            - {id: by-op, agent: {equals: gated}, op: env.write, action: deny}
            - {id: by-pattern, session: 'gated*', tool: write, action: deny}
            - {id: by-session, match: {session: {oneOf: [origin/test, other/test]}, tool: write}, action: deny}
            - {id: inactive, enabled: false, agent: gated, action: deny}
            """);
        var result = await f.ToolAsync("create_agent", Obj("""{"agentName":"kid","rulesFrom":"origin"}"""), gated);
        Successful(result);
        var text = (string)result!["output"]!;
        foreach (var id in new[] { "by-set", "by-value", "by-op", "by-pattern", "by-session" })
            Assert.Contains(id, text);
        Assert.DoesNotContain("inactive", text);
        Assert.DoesNotContain("creators", text);
        var other = await f.ToolAsync("create_agent", Obj("""{"agentName":"other","rulesFrom":"origin"}"""));
        Successful(other);
        Assert.Contains("gated", (string)other!["output"]!);
    }

    [Fact]
    public async Task Rule_source_requires_view_and_a_local_allow_cannot_override_the_creator()
    {
        await using var f = await Fixture();
        var parent = await ChildAgent(f, "parent", rules: Rules("""[{"tool":"list_agents","action":"deny"}]"""));
        await ChildAgent(f, "origin");
        await ListPolicy(f, """
            version: 1
            rules:
            - {op: agent.view, targetAgent: {id: origin}, action: deny}
            """);
        Denied(await f.ToolAsync("create_agent", Obj("""{"agentName":"copy","rulesFrom":" origin "}"""), parent));
        Denied(await f.ToolAsync("create_agent", Obj("""{"agentName":"copy","rulesFrom":"parent","rules":[]}"""), parent));
        Assert.DoesNotContain("copy", f.Manager.Agents());
        var kid = await ChildAgent(f, "kid", parent, Rules("""[{"action":"allow"}]"""));
        Successful(await f.ToolAsync("list_agents", new JsonObject()));
        var refused = await f.ToolAsync("list_agents", new JsonObject(), kid);
        Denied(refused);
        Assert.Contains("parent", refused!.ToJsonString());
    }
}
