using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

/// <summary>The agent-management script that creates an Agent from a built-in purpose template.</summary>
public sealed class AgentTemplateSkillTests
{
    private static Task<ScriptFixture> Fixture() =>
        ScriptFixture.Create(Path.Combine(AppContext.BaseDirectory, "skills"));

    private static async Task<JsonObject> Create(ScriptFixture fixture, JsonObject args)
    {
        var definitions = WorkspaceTools.Definitions();
        foreach (
            var item in AgentToolDefinitions.Definitions()
                .Concat(MainLocalToolDefinitions.Definitions())
                .Concat(KnowledgeToolDefinitions.Definitions())
                .Concat(TimerToolDefinitions.Definitions())
                .Concat(ToolScriptToolDefinitions.Definitions())
                .Concat(UnifiedToolDefinitions.All())
        )
            definitions.Add(item?.DeepClone());
        var tools = new SessionToolExecutor(
            new WorkspaceTools(fixture.Work),
            fixture.Owner,
            fixture.Manager,
            SessionToolExecutor.CreateRegistry(definitions, fixture.Mcp, _ => fixture.Work)
        );
        tools.BeginTurn();
        var call = new JsonObject
        {
            ["id"] = "create",
            ["name"] = "ctl",
            ["args"] = new JsonObject
            {
                ["command"] = "skill run agent-management --script scripts/create-from-template.py --args @args",
                ["values"] = new JsonObject { ["args"] = args },
            },
        };
        return (await tools.ExecuteAsync(call, default))!.AsObject();
    }

    private static JsonObject? Agent(ScriptFixture fixture, string id) =>
        fixture.Manager.AgentMetadata.Exists(id) ? fixture.Manager.AgentMetadata.MetadataSnapshot()[id]!.AsObject() : null;

    [Theory]
    [InlineData("project-lead", "en", null, 0)]
    [InlineData("topic-watch", "zh-CN", "", 13)]
    [InlineData("weekly-check", "en", "studio", 15)]
    [InlineData("channel-assistant", "zh-CN", " studio ", 10)]
    public async Task A_template_becomes_an_agent_with_its_memory_rules_and_main_session(
        string template,
        string language,
        string? node,
        int rules
    )
    {
        await using var fixture = await Fixture();
        var args = new JsonObject
        {
            ["template"] = template,
            ["language"] = language,
            ["answer"] = "a recipe site",
            ["directory"] = "/srv/recipes",
        };
        if (node is not null)
            args["node"] = node;
        var run = await Create(fixture, args);
        Assert.True((string?)run["status"] == "completed", run.ToJsonString());
        Assert.Equal(template + "/main", (string?)run["result"]!["sessionId"]);
        var agents = fixture.Manager.AgentMetadata;
        var agent = Agent(fixture, template)!;
        Assert.Equal(rules, agent["rules"]?.AsArray().Count ?? 0);
        Assert.Equal(string.IsNullOrEmpty(node) ? null : node.Trim(), (string?)agent["defaultNode"]);
        var memory = await File.ReadAllTextAsync(Path.Combine(agents.MemoryDirectory(template), "MEMORY.md"));
        Assert.Contains("a recipe site", memory);
        Assert.DoesNotContain("{{", memory);
    }

    [Theory]
    [InlineData("weekly-check", null)]
    [InlineData("weekly-check", "")]
    [InlineData("channel-assistant", "  ")]
    [InlineData("channel-assistant", "master")]
    public async Task A_template_that_needs_a_node_creates_nothing_without_one(string template, string? node)
    {
        await using var fixture = await Fixture();
        var run = await Create(fixture, new()
        {
            ["template"] = template,
            ["language"] = "en",
            ["answer"] = "recipes",
            ["directory"] = "/srv/recipes",
            ["node"] = node,
        });
        Assert.Equal("failed", (string?)run["status"]);
        Assert.Contains("`node`", (string?)run["error"]);
        Assert.Null(Agent(fixture, template));
    }
}
