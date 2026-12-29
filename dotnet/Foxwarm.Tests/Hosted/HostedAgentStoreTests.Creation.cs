using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedAgentStoreTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Creation_copies_only_selected_local_and_inherited_skills_under_the_callers_rules(bool store)
    {
        await using var f = await StoreFixture.Create(store);
        await PromptAsync(f);
        var owner = await f.Manager.RequiredAsync("child/prompt");
        var tools = f.Inner.Executor(owner);
        await WriteAgentFileAsync(f, "child", "skills/child-demo/node_modules/ignored.js", "skip");
        await WriteAgentFileAsync(f, "child", "skills/child-demo/guide.txt", "original");
        Task<JsonObject> Create(string name, string skill) => f.Call("create_agent", new()
        {
            ["agentName"] = name, ["copySkills"] = new JsonArray(skill), ["createMainSession"] = false,
        }, tools);
        var result = await f.Call("ctl", new()
        {
            ["command"] = "agent create copy --temporary --no-create-main-session --copy-skill child-demo --copy-skill helper-demo",
        }, tools);
        Assert.True(result["error"] is null, result.ToJsonString());
        Assert.True(f.Manager.AgentCatalog.Temporary("copy"));
        await WriteAgentFileAsync(f, "child", "skills/child-demo/guide.txt", "updated");
        Assert.Equal("original", await f.Manager.FolderFiles.ReadTextAsync("copy", "skills/child-demo/guide.txt", None));
        Assert.False(f.Manager.FolderFiles.FileExists("copy", "skills/child-demo/node_modules/ignored.js"));
        Assert.Equal("copy", (await f.Manager.SkillCatalog.ResolveAsync("helper-demo", "copy")).SourceAgent);
        Assert.NotNull((await Create("builtin", "agent-management"))["error"]);
        Assert.NotNull((await Create("shared", "web-search"))["error"]);
        foreach (var rule in new[]
        {
            """{"tool":"skill","args":{"action":"load","skillName":"helper-demo"},"action":"deny"}""",
            """{"op":"agent.view","action":"deny"}""",
            """{"op":"env.read","action":"deny"}""",
            """{"op":"env.write","action":"deny"}""",
        })
        {
            await f.Manager.SetAgentRulesAsync("child", new JsonArray(JsonNode.Parse(rule)));
            Assert.NotNull((await Create("blocked", "helper-demo"))["error"]);
            Assert.DoesNotContain("blocked", f.Manager.Agents());
        }
        await f.Manager.SetAgentRulesAsync("child", new JsonArray());
        var child = await f.Call("create_child_session", new()
        {
            ["suffix"] = "scoped", ["newAgent"] = new JsonObject { ["copySkills"] = new JsonArray("helper-demo") },
        }, tools);
        Assert.True(child["error"] is null, child.ToJsonString());
        Assert.Equal("scoped/scoped", (string?)child["sessionId"]);
        Assert.Equal("scoped", (await f.Manager.SkillCatalog.ResolveAsync("helper-demo", "scoped")).SourceAgent);
        Assert.False(f.Manager.FolderFiles.FileExists("scoped", "memory/USER.md"));
        await f.Manager.DeleteAgentAsync("scoped");
        Assert.False(f.Manager.AgentCatalog.Exists("scoped"));
    }
}
