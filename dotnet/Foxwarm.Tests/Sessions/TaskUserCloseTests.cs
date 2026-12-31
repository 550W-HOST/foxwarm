using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Completing and cancelling a Task from the WebUI, and who hears about it.
[Trait("Backend", "neutral")]
public sealed class TaskUserCloseTests
{
    [Fact]
    public async Task A_user_closes_Tasks_without_an_owner_and_the_creator_reads_it_without_a_turn()
    {
        using var temp = new TempDirectory();
        await using var manager = await CreateManager(temp.Path);
        var creator = await Session(manager, "creator");
        var completed = await Create(manager, creator.Id, null);
        var cancelled = await Create(manager, creator.Id, null);

        var result = await User(manager, "complete", completed, "result", "Shipped");
        Assert.Equal("completed", result["task"]!["status"]!.GetValue<string>());
        Assert.Equal("Shipped", result["task"]!["result"]!.GetValue<string>());
        Assert.Equal(1, result["sentNotifications"]!.GetValue<int>());
        Assert.Equal("cancelled", (await User(manager, "cancel", cancelled))["task"]!["status"]!.GetValue<string>());

        var notices = Notices(creator);
        Assert.Equal(2, notices.Length);
        Assert.Contains("event=\"completed\" recipient=\"creator\"", notices[0].Text);
        Assert.Contains("sourceKind=\"user\"", notices[0].Text);
        Assert.Contains("Shipped", notices[0].Text);
        Assert.Contains("event=\"cancelled\" recipient=\"creator\"", notices[1].Text);
        Assert.All(notices, notice => Assert.False(notice.Trigger));

        // A Task the user created has no Session at all.
        var own = (await manager.Tasks.ExecuteAsUserAsync(new() { ["action"] = "create", ["title"] = "Errand" }))["task"]!["id"]!.GetValue<string>();
        Assert.Equal(0, (await User(manager, "complete", own))["sentNotifications"]!.GetValue<int>());
        var again = await Assert.ThrowsAsync<TaskError>(() => User(manager, "cancel", own));
        Assert.Equal("TASK_TERMINAL", again.Code);
    }

    [Fact]
    public async Task Cancelling_tells_the_owner_to_stop_and_wakes_only_a_creator_that_delegated()
    {
        using var temp = new TempDirectory();
        await using var manager = await CreateManager(temp.Path);
        var creator = await Session(manager, "creator");
        var worker = await Session(manager, "worker");

        await User(manager, "cancel", await Create(manager, creator.Id, worker.Id), "reason", "No longer needed");
        var owner = Assert.Single(Notices(worker));
        Assert.Contains("event=\"cancelled\" recipient=\"owner\"", owner.Text);
        Assert.Contains("Reason: No longer needed\nStop any remaining work on this Task.", owner.Text);
        Assert.False(owner.Trigger);
        var delegated = Assert.Single(Notices(creator));
        Assert.Contains("Reason: No longer needed", delegated.Text);
        Assert.DoesNotContain("Stop any remaining work", delegated.Text);
        Assert.True(delegated.Trigger);

        // A Session's own Task: one notice, as its owner.
        var self = await Session(manager, "self");
        await User(manager, "cancel", await Create(manager, self.Id, self.Id));
        Assert.Contains("recipient=\"owner\"", Assert.Single(Notices(self)).Text);
    }

    [Fact]
    public async Task A_creator_Session_that_cancels_tells_the_owner_and_an_owner_that_cancels_tells_nobody()
    {
        using var temp = new TempDirectory();
        await using var manager = await CreateManager(temp.Path);
        var creator = await Session(manager, "creator");
        var worker = await Session(manager, "worker");
        async Task<JsonObject> Cancel(string taskId, string actor) =>
            (await manager.Tasks.ExecuteAsync(new() { ["action"] = "cancel", ["taskId"] = taskId }, actor)).Payload;

        Assert.Equal(1, (await Cancel(await Create(manager, creator.Id, worker.Id), creator.Id))["sentNotifications"]!.GetValue<int>());
        Assert.Contains("event=\"cancelled\" recipient=\"owner\"", Assert.Single(Notices(worker)).Text);
        Assert.Equal(0, (await Cancel(await Create(manager, creator.Id, worker.Id), worker.Id))["sentNotifications"]!.GetValue<int>());
        Assert.Empty(Notices(creator));
    }

    private static async Task<SessionOwner> Session(SessionManager manager, string name)
    {
        var owner = await manager.CreateNamedAsync("main", name, null, null);
        // Notices stay queued instead of running a turn.
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        return owner;
    }

    private static (string Text, bool Trigger)[] Notices(SessionOwner owner) =>
        owner.Entry.Snapshot().Queue
            .Select(item => (Text: string.Concat(item.Parts?.Select(part => SessionWait.Text(part?["system"]) ?? "") ?? []), item.Trigger))
            .Where(item => item.Text.Contains("type=\"task\""))
            .Select(item => (item.Text, item.Trigger != false))
            .ToArray();

    private static Task<JsonObject> User(SessionManager manager, string action, string taskId, string? key = null, string? text = null)
    {
        var args = new JsonObject { ["action"] = action, ["taskId"] = taskId };
        if (key is not null)
            args[key] = text;
        return manager.Tasks.ExecuteAsUserAsync(args);
    }

    private static async Task<string> Create(SessionManager manager, string creator, string? owner)
    {
        var args = new JsonObject { ["action"] = "create", ["title"] = "Tidy up" };
        if (owner is not null)
            args["ownerSessionId"] = owner;
        return (await manager.Tasks.ExecuteAsync(args, creator)).Payload["task"]!["id"]!.GetValue<string>();
    }

    private static async Task<SessionManager> CreateManager(string root)
    {
        var data = Path.Combine(root, "data");
        var work = Path.Combine(root, "work");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        Directory.CreateDirectory(Path.Combine(work, "memory"));
        await File.WriteAllTextAsync(Path.Combine(data, "state", "config.yaml"), "{\"vector\":false}");
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "models.yaml"),
            "default: synthetic/wire\nproviders:\n  synthetic:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    models: [wire]\n"
        );
        var models = new HostModels(new ModelConfiguration(HostPaths.ForDataRoot(data, root, environment: _ => null)));
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:9/v1"), "wire", "synthetic/wire", "", "", 1000);
        var manager = new SessionManager(data, work, options, models, Path.Combine(root, "skills"));
        await manager.LoadMainHostAsync();
        return manager;
    }
}
