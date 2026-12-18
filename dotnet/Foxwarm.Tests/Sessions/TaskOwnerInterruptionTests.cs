using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// A Task's creator hears once when the owner's turn fails or is stopped.
[Trait("Backend", "neutral")]
public sealed class TaskOwnerInterruptionTests
{
    private const string Fail = "M-FAIL";
    private const string Hold = "M-HOLD";

    private sealed class Peer : IAsyncDisposable
    {
        private readonly TaskCompletionSource release = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        internal readonly ScriptedResponsesSequenceServer Server;

        internal Peer() =>
            Server = new ScriptedResponsesSequenceServer(
                12,
                async (_, stream, captured) =>
                {
                    var fail = captured.Body.LastIndexOf(Fail, StringComparison.Ordinal);
                    var hold = captured.Body.LastIndexOf(Hold, StringComparison.Ordinal);
                    if (fail > hold)
                    {
                        await LoopbackResponsesServer.WriteResponseAsync(
                            stream,
                            400,
                            "application/json",
                            Encoding.UTF8.GetBytes(
                                "{\"error\":{\"message\":\"synthetic owner rejection\",\"type\":\"invalid_request_error\"}}"
                            )
                        );
                        return;
                    }
                    if (hold > fail)
                        await release.Task;
                    await LoopbackResponsesServer.WriteResponseAsync(
                        stream,
                        200,
                        "text/event-stream",
                        Encoding.UTF8.GetBytes(Reply())
                    );
                }
            );

        public async ValueTask DisposeAsync()
        {
            release.TrySetResult();
            await Server.DisposeAsync();
        }
    }

    [Fact]
    public async Task A_failed_owner_notifies_the_creator_once_per_failure()
    {
        using var temp = new TempDirectory();
        await using var peer = new Peer();
        await using var manager = await CreateManager(temp.Path, peer.Server.BaseUri);
        var creator = await manager.CreateNamedAsync("main", "creator", null, null);
        var worker = await manager.CreateNamedAsync("main", "worker", null, null);
        // The creator keeps its notices queued instead of running a turn for them.
        creator.Registry.TriggerOverride = _ => Task.CompletedTask;
        // The test runs the owner's turns itself.
        worker.Registry.TriggerOverride = _ => Task.CompletedTask;
        var taskId = await Create(manager, creator.Id, worker.Id, "Write the summary");
        // Neither a self-created nor a user-created Task has anyone to notify.
        await Create(manager, worker.Id, worker.Id, "Own notes");
        var user = await manager.Tasks.ExecuteAsUserAsync(
            new JsonObject
            {
                ["action"] = "create",
                ["title"] = "User errand",
                ["ownerSessionId"] = worker.Id,
                ["notifySession"] = false,
            }
        );
        Assert.NotNull(user["task"]?["id"]);
        var before = await Get(manager, taskId);

        await RunAsync(worker, Fail + " first");
        Assert.True(worker.Metadata().LlmFailed);
        var first = await Notices(creator, 1);
        var text = first[0];
        Assert.Contains($"event=\"failed\"", text);
        Assert.Contains("recipient=\"creator\"", text);
        Assert.Contains(
            $"Task owner failed: {taskId} — Write the summary\nOwner: {worker.Id}\nError: ",
            text
        );
        Assert.Contains("synthetic owner rejection", text);
        Assert.Contains(
            "\nThe Task is still active and assigned to the owner. Send the owner a message to continue, reassign the Task, or cancel it.\n</foxwarm-message>",
            text
        );
        var error = text.Split("\nError: ")[1].Split('\n')[0];
        Assert.InRange(error.Length, 1, TaskService.OwnerErrorSummaryLength);

        // Resumed and failed again: a second notice.
        await RunAsync(worker, Fail + " second");
        Assert.Equal(2, (await Notices(creator, 2)).Count);
        // Status and owner are unchanged, and no other Session got a notice.
        var after = await Get(manager, taskId);
        Assert.Equal(before["status"]!.GetValue<string>(), after["status"]!.GetValue<string>());
        Assert.Equal(worker.Id, after["ownerSessionId"]!.GetValue<string>());
        Assert.DoesNotContain(
            worker.Entry.Snapshot().History,
            row => row.ToJson().ToJsonString().Contains("Task owner failed")
        );
        Assert.DoesNotContain(
            worker.Entry.Snapshot().Queue,
            item => item.Parts?.Any(part => part.ToJsonString().Contains("Task owner")) == true
        );
    }

    [Fact]
    public async Task Stopping_a_running_owner_notifies_the_creator_and_an_idle_stop_does_not()
    {
        using var temp = new TempDirectory();
        await using var peer = new Peer();
        await using var manager = await CreateManager(temp.Path, peer.Server.BaseUri);
        var creator = await manager.CreateNamedAsync("main", "creator", null, null);
        var worker = await manager.CreateNamedAsync("main", "worker", null, null);
        creator.Registry.TriggerOverride = _ => Task.CompletedTask;
        // The test runs the owner's turns itself.
        worker.Registry.TriggerOverride = _ => Task.CompletedTask;
        var taskId = await Create(manager, creator.Id, worker.Id, "Check the backups");

        await worker.Registry.Ingress.EnqueueAsync(worker.Id, QueueItem.UserText(Hold));
        var running = worker.StartProcessing();
        await peer.Server.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(20));
        var stopped = await worker.Registry.Control.StopAsync(worker.Id);
        Assert.True(stopped.AbortedInFlight);
        await running.WaitAsync(TimeSpan.FromSeconds(20));
        var notice = Assert.Single(await Notices(creator, 1));
        Assert.Contains("event=\"stopped\"", notice);
        Assert.Contains(
            $"Task owner stopped: {taskId} — Check the backups\nOwner: {worker.Id}\nThe owner's turn was stopped before the Task was completed. The Task is still active and assigned to the owner. Send the owner a message to continue, reassign the Task, or cancel it.\n</foxwarm-message>",
            notice
        );

        // A Stop that interrupts nothing.
        Assert.False((await worker.Registry.Control.StopAsync(worker.Id)).AbortedInFlight);
        await Task.Delay(500);
        Assert.Single(await Notices(creator, 1));
        Assert.Equal(worker.Id, (await Get(manager, taskId))["ownerSessionId"]!.GetValue<string>());
    }

    private static async Task RunAsync(SessionOwner owner, string text)
    {
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText(text));
        await owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(20));
    }

    private static async Task<List<string>> Notices(SessionOwner creator, int count)
    {
        List<string> found = [];
        for (var attempt = 0; attempt < 200; attempt++)
        {
            found = creator
                .Entry.Snapshot()
                .Queue.Select(item =>
                    string.Concat(
                        item.Parts?.Select(part => SessionWait.Text(part?["system"]) ?? "") ?? []
                    )
                )
                .Where(text => text.Contains("type=\"task\"") && text.Contains("Task owner"))
                .ToList();
            if (found.Count >= count)
                break;
            await Task.Delay(50);
        }
        Assert.Equal(count, found.Count);
        return found;
    }

    private static async Task<string> Create(
        SessionManager manager,
        string creator,
        string owner,
        string title
    ) =>
        (
            await manager.Tasks.ExecuteAsync(
                new JsonObject
                {
                    ["action"] = "create",
                    ["title"] = title,
                    ["ownerSessionId"] = owner,
                    ["notifySession"] = false,
                },
                creator
            )
        ).Payload["task"]!["id"]!.GetValue<string>();

    private static async Task<JsonObject> Get(SessionManager manager, string taskId) =>
        (
            await manager.Tasks.ExecuteAsync(
                new JsonObject { ["action"] = "get", ["taskId"] = taskId },
                null
            )
        ).Payload["task"]!.AsObject();

    private static string Reply() =>
        "data: "
        + new JsonObject
        {
            ["type"] = "response.completed",
            ["response"] = new JsonObject
            {
                ["id"] = "owner-reply",
                ["output"] = new JsonArray(
                    new JsonObject
                    {
                        ["type"] = "message",
                        ["role"] = "assistant",
                        ["content"] = new JsonArray(
                            new JsonObject { ["type"] = "output_text", ["text"] = "Done." }
                        ),
                    }
                ),
            },
        }.ToJsonString()
        + "\n\n";

    private static async Task<SessionManager> CreateManager(string root, Uri uri)
    {
        var data = Path.Combine(root, "data");
        var work = Path.Combine(root, "work");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        Directory.CreateDirectory(Path.Combine(work, "memory"));
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "config.yaml"),
            new JsonObject { ["vector"] = false }.ToJsonString()
        );
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "models.yaml"),
            new JsonObject
            {
                ["default"] = "synthetic/wire",
                ["providers"] = new JsonObject
                {
                    ["synthetic"] = new JsonObject
                    {
                        ["providerType"] = "openai-responses",
                        ["baseUrl"] = uri.ToString(),
                        ["models"] = new JsonArray("wire"),
                        ["contextLimit"] = 200000,
                        ["asyncCompact"] = false,
                    },
                },
            }.ToJsonString()
        );
        var models = new HostModels(
            new ModelConfiguration(HostPaths.ForDataRoot(data, root, environment: _ => null))
        );
        var options = new ResponsesClientOptions(uri, "wire", "synthetic/wire", "", "", 1000);
        var manager = new SessionManager(data, work, options, models, Path.Combine(root, "skills"));
        await manager.LoadMainHostAsync();
        return manager;
    }
}
