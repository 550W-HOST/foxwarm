using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class TaskReferenceTests
{
    [Fact]
    public async Task Lists_and_details_name_Sessions_by_their_current_ID_and_Agent()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(data, temp.Path, options, HostModels.ForTest(options));
        await manager.LoadAsync();
        await manager.CreateNamedAsync("main", "asker", null, null);
        var moving = await manager.CreateNamedAsync("main", "before", null, null);
        var made = await manager.Tasks.ExecuteAsync(
            new JsonObject { ["action"] = "create", ["title"] = "Owned", ["ownerSessionId"] = "before" }, "asker");
        await manager.Tasks.ExecuteAsync(new JsonObject { ["action"] = "create", ["title"] = "No owner" }, "asker");
        await manager.MoveIdentityAsync(moving, new JsonObject { ["newSessionId"] = "after" });

        void Check(JsonNode task)
        {
            Assert.Equal(("asker", "main"), ((string?)task["createdBySessionId"], (string?)task["createdByAgent"]));
            Assert.Equal(("after", "main"), ((string?)task["ownerSessionId"], (string?)task["ownerAgent"]));
        }
        // A Task stored with the former ID is found from the current one.
        var waiting = await manager.Tasks.UnfinishedOwnedAsync(["after", "asker"], null, 200);
        Check(Assert.Single(waiting["tasks"]!.AsArray())!);
        var list = (await manager.Tasks.ExecuteForWebUiAsync(new JsonObject { ["action"] = "list" }, null))["tasks"]!.AsArray();
        Check(list.Single(task => (string?)task!["title"] == "Owned")!);
        Assert.Null(list.Single(task => (string?)task!["title"] == "No owner")!["ownerAgent"]);
        Check((await manager.Tasks.ExecuteForWebUiAsync(
            new JsonObject { ["action"] = "get", ["taskId"] = (string?)made.Payload["task"]!["id"] }, null))["task"]!);
        Assert.Empty((await manager.Tasks.UnfinishedOwnedAsync([], null, 200))["tasks"]!.AsArray());
    }
}
