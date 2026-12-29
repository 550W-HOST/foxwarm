using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class AgentRulesTreeTests
{
    private static JsonObject Obj(string text) => JsonNode.Parse(text)!.AsObject();

    private static JsonArray Rules(string text) => JsonNode.Parse(text)!.AsArray();

    private static async Task<ExternalChannelFixture> Fixture()
    {
        var f = await ExternalChannelFixture.CreateAsync();
        var definitions = WorkspaceTools.Definitions();
        definitions.Add(ToolAuthorizationToolDefinition.ExplainDefinition());
        definitions.Add(MainLocalToolDefinitions.Definitions().OfType<JsonObject>()
            .Single(definition => (string?)definition["name"] == "list_agents").DeepClone());
        foreach (
            var item in AgentToolDefinitions
                .Definitions()
                .Concat(KnowledgeToolDefinitions.Definitions())
                .Concat(ObservationToolDefinitions.Definitions())
                .Concat(TimerToolDefinitions.Definitions().OfType<JsonObject>())
                .Concat(UnifiedToolDefinitions.All().OfType<JsonObject>())
                .Concat(ToolScriptToolDefinitions.Definitions().OfType<JsonObject>())
        )
            definitions.Add(item.DeepClone());
        f.Registry = SessionToolExecutor.CreateRegistry(
            definitions,
            f.Manager.OutboundMcp,
            owner => f.Manager.IdentityWorkspace(owner).ToolDirectory,
            f.Manager.Nodes,
            f.Manager.NodeProviders
        );
        return f;
    }

    private static void Successful(JsonNode? result) =>
        Assert.True(result is JsonObject && result["error"] is null, result?.ToJsonString());

    private static void Denied(JsonNode? result) => Assert.NotNull(result?["error"]);

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task No_main_uses_the_source_agent_without_creating_a_missing_session(bool copy)
    {
        await using var f = await Fixture();
        await f.Manager.CreateAgentAsync("origin", createMainSession: false, initialMemory: "source");
        var args = Obj("""{"agentName":"dest","createMainSession":false,"sourceSessionId":"origin/missing"}""");
        args["inheritMemory"] = copy;
        var delegated = await ChildAgent(f, "delegated");
        Denied(await f.ToolAsync("create_agent", args, delegated));
        Successful(await f.ToolAsync("create_agent", args));
        Assert.Null(await f.Manager.GetExistingAsync("origin/missing"));
        var memory = Path.Combine(f.Manager.AgentDirectory("dest"), "memory", "MEMORY.md");
        Assert.Equal(copy, File.Exists(memory));
        if (copy)
            Assert.Contains("source", await File.ReadAllTextAsync(memory));
    }

    [Fact]
    public async Task Main_creation_still_starts_a_missing_source_session()
    {
        await using var f = await Fixture();
        await f.Manager.CreateAgentAsync("origin", createMainSession: false);
        Successful(await f.ToolAsync("create_agent", Obj("""{"agentName":"dest","sourceSessionId":"origin/missing"}""")));
        Assert.NotNull(await f.Manager.GetExistingAsync("origin/missing"));
    }

    private static async Task<SessionOwner> ChildAgent(
        ExternalChannelFixture f,
        string name,
        SessionOwner? caller = null,
        JsonArray? rules = null
    )
    {
        var args = new JsonObject { ["agentName"] = name };
        if (rules is not null)
            args["rules"] = rules.DeepClone();
        Successful(await f.ToolAsync("create_agent", args, caller));
        return await f.Manager.RequiredAsync(name + "/main");
    }
}
