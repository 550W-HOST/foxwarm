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
        Denied(await f.ToolAsync("list_agents", new JsonObject(), kid));
    }
}
