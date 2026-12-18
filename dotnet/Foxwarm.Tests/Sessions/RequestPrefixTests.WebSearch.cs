using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    [Fact]
    public async Task A_web_search_change_on_the_same_model_rebuilds_the_prompt_once()
    {
        const string note = "this model has no web search";
        using var temp = new TempDirectory();
        var captures = new List<JsonObject>();
        await using var peer = new ScriptedResponsesSequenceServer(
            6,
            async (_, stream, captured) =>
            {
                lock (captures)
                    captures.Add(JsonNode.Parse(captured.Body)!.AsObject());
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes(Reply(null))
                );
            }
        );
        await using var manager = await CreateManager(temp.Path, peer.BaseUri);
        var owner = await manager.CreateNamedAsync("main", "searching", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        static bool Searches(JsonObject request) =>
            (request["tools"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Any(tool => tool["type"]?.GetValue<string>()?.StartsWith("web_search") == true);

        await Turn(owner);
        await Turn(owner);
        Assert.Contains(note, Instructions(captures[0]));
        Assert.False(Searches(captures[0]));
        Assert.Equal(Instructions(captures[0]), Instructions(captures[1]));

        // The same concrete model gains hosted web search: the tools and the prompt agree from
        // the next request on, and the rebuilt prompt then stays as it is.
        var path = Path.Combine(temp.Path, "data", "state", "models.yaml");
        var models = JsonNode.Parse(await File.ReadAllTextAsync(path))!.AsObject();
        models["providers"]!["synthetic"]!["webSearch"]!["enabled"] = true;
        await File.WriteAllTextAsync(path, models.ToJsonString());
        await Turn(owner);
        await Turn(owner);
        Assert.True(Searches(captures[2]));
        Assert.DoesNotContain(note, Instructions(captures[2]));
        Assert.Equal(Instructions(captures[2]), Instructions(captures[3]));
        Assert.True(
            AgentMemory.RecordedWebSearch(owner.Entry.Snapshot().AuthorityEnvelope),
            "the snapshot records the capability it was built for"
        );

        // And back.
        models["providers"]!["synthetic"]!["webSearch"]!["enabled"] = false;
        await File.WriteAllTextAsync(path, models.ToJsonString());
        await Turn(owner);
        Assert.False(Searches(captures[4]));
        Assert.Contains(note, Instructions(captures[4]));
    }
}
