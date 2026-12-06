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
