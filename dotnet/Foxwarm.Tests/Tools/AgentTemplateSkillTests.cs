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
            ["name"] = "Recipes",
            ["answer"] = "a recipe site\nwith photos",
            ["directory"] = "/srv/recipes",
            ["background"] = "Launch in June.",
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
        Assert.Contains("\n\na recipe site\nwith photos\n\n", memory);
        Assert.DoesNotContain("{{", memory);
        // The first request goes to the new Session, with what the user said before.
        var sent = (string)run["result"]!["sent"]!;
        Assert.DoesNotContain("{{", sent);
        Assert.Contains("\nLaunch in June.\n", sent);
        // Project lead's memory tells a worker by its parent Session, so the lead must have none.
        var main = await fixture.Manager.RequiredAsync(template + "/main");
        Assert.Null(main.Metadata().ParentSessionId);
        var received = Assert.Single(main.Entry.Snapshot().Queue);
        Assert.Contains("\n" + sent + "\n", received.Parts![0]["system"]!.GetValue<string>());
    }

    [Fact]
    public async Task An_empty_answer_leaves_its_line_or_its_whole_section_out()
    {
        await using var fixture = await Fixture();
        async Task<string> Memory(string template, string agent, string? name)
        {
            var run = await Create(fixture, new()
            {
                ["template"] = template,
                ["language"] = "en",
                ["agentId"] = agent,
                ["name"] = name,
                ["node"] = "studio",
            });
            Assert.True((string?)run["status"] == "completed", run.ToJsonString());
            return await File.ReadAllTextAsync(Path.Combine(fixture.Manager.AgentMetadata.MemoryDirectory(agent), "MEMORY.md"));
        }

        Assert.Contains("\n## This project\n\nName: Recipes\n\n## Project directory\n", await Memory("project-lead", "recipes", "Recipes"));
        Assert.Equal("Recipes", (string?)Agent(fixture, "recipes")!["displayName"]);
        var check = await Memory("weekly-check", "check", null);
        Assert.DoesNotContain("Also check", check);
        Assert.DoesNotContain("\n\n\n", check);
    }

    [Fact]
    public async Task A_project_without_a_directory_starts_by_talking_about_it()
    {
        await using var fixture = await Fixture();
        var run = await Create(fixture, new() { ["template"] = "project-lead", ["language"] = "en", ["name"] = "Recipes" });
        Assert.True((string?)run["status"] == "completed", run.ToJsonString());
        Assert.EndsWith("agree.", (string)run["result"]!["sent"]!);
        Assert.Contains("Let's talk about the project “Recipes” first", (string)run["result"]!["sent"]!);
        Assert.DoesNotContain("already said", (string)run["result"]!["sent"]!);
    }

    [Fact]
    public async Task A_check_of_master_is_asked_for_by_name_and_has_no_extra_limits()
    {
        await using var fixture = await Fixture();
        var run = await Create(fixture, new() { ["template"] = "weekly-check", ["language"] = "zh-CN", ["node"] = "master" });
        Assert.True((string?)run["status"] == "completed", run.ToJsonString());
        Assert.Equal("none", (string?)run["result"]!["permissions"]);
        Assert.Empty(Agent(fixture, "weekly-check")!["rules"]?.AsArray() ?? []);
    }

    [Fact]
    public async Task A_project_needs_a_name()
    {
        await using var fixture = await Fixture();
        var run = await Create(fixture, new() { ["template"] = "project-lead", ["language"] = "en" });
        Assert.Equal("failed", (string?)run["status"]);
        Assert.Contains("`name`", (string?)run["error"]);
        Assert.Null(Agent(fixture, "project-lead"));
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
