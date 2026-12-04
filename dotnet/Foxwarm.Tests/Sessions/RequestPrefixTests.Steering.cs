using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    [Theory]
    [InlineData("completed", QueueDelivery.Now)]
    [InlineData("steered", QueueDelivery.NoWake)]
    [InlineData("rejected", QueueDelivery.Now)]
    [InlineData("late-error", QueueDelivery.NoWake)]
    [InlineData("tool", QueueDelivery.Now)]
    [InlineData("disconnect", QueueDelivery.Now)]
    [InlineData("child-retry", QueueDelivery.Now)]
    [InlineData("empty-parent", QueueDelivery.Now)]
    public async Task Native_steering_keeps_the_owned_queue_output_and_usage_in_order(
        string outcome,
        QueueDelivery delivery
    )
    {
        using var tmp = new TempDirectory();
        await using var peer = await WsPeer.StartAsync();
        await using var manager = await CreateManager(
            tmp.Path,
            peer.Uri,
            websocket: true,
            steering: true
        );
        await using var terminals =
            outcome == "completed"
                ? new Foxwarm.Terminal.TerminalRegistry(Path.Combine(tmp.Path, "data"), default)
                : null;
        await using var app = terminals is null ? null : QueueEditServer(manager, terminals).App;
        if (app is not null)
            await app.StartAsync();
        var owner = await manager.CreateNamedAsync("main", "native-steering", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var resets = new System.Collections.Concurrent.ConcurrentQueue<(
            string? Stream,
            string? Request
        )>();
        owner.Changed += e =>
        {
            if (
                e.Kind == SessionEventKind.ModelStream
                && SessionWait.Text(e.Data?["type"]) == "model-stream-reset"
            )
                resets.Enqueue(
                    (
                        SessionWait.Text(e.Data?["streamId"]),
                        SessionWait.Text(e.Data?["llmRequestId"])
                    )
                );
        };
        var received = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var steered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        JsonObject Response(int n)
        {
            var result = ResponsesWsTests.Response(n);
            result["usage"] = new JsonObject { ["input_tokens"] = n * 2, ["output_tokens"] = n };
            return result;
        }
        peer.Exchange = async (wire, number, send) =>
        {
            JsonObject Event(string type, JsonObject obj) =>
                new() { ["type"] = type, ["response"] = obj };
            if (number == 1)
            {
                await send(Event("response.created", new JsonObject { ["id"] = "response-1" }));
                received.TrySetResult();
            }
            else if (wire["type"]!.GetValue<string>() == "response.steer")
            {
                steered.TrySetResult();
                await release.Task.WaitAsync(TimeSpan.FromSeconds(10));
                var steer = new JsonObject
                {
                    ["previous_response_id"] = "response-1",
                    ["id"] = "s1",
                };
                if (outcome != "late-error")
                    await send(
                        new JsonObject
                        {
                            ["type"] = "response.steer.accepted",
                            ["steer"] = steer.DeepClone(),
                        }
                    );
                var parent = Response(1);
                if (outcome == "child-retry")
                {
                    var msg = parent["output"]![0]!;
                    msg["phase"] = "commentary";
                    msg["status"] = "completed";
                    await send(
                        new JsonObject
                        {
                            ["type"] = "response.output_item.done",
                            ["output_index"] = 0,
                            ["item"] = msg.DeepClone(),
                        }
                    );
                }
                if (outcome == "empty-parent")
                    parent["output"] = new JsonArray();
                if (outcome is "steered" or "empty-parent")
                {
                    parent["status"] = "incomplete";
                    parent["incomplete_details"] = new JsonObject { ["reason"] = "steered" };
                }
                if (outcome == "tool")
                    parent["output"] = new JsonArray(
                        new JsonObject
                        {
                            ["type"] = "function_call",
                            ["call_id"] = "native-call",
                            ["name"] = "unknown_test_function",
                            ["arguments"] = "{}",
                        }
                    );
                if (outcome == "rejected")
                    await send(
                        new JsonObject
                        {
                            ["type"] = "response.steer.failed",
                            ["steer"] = steer.DeepClone(),
                        }
                    );
                await send(
                    Event(
                        outcome is "steered" or "empty-parent"
                            ? "response.incomplete"
                            : "response.completed",
                        parent
                    )
                );
                if (outcome == "disconnect")
                    throw new OperationCanceledException();
                if (outcome == "late-error")
                    await send(
                        new JsonObject
                        {
                            ["type"] = "error",
                            ["error"] = new JsonObject
                            {
                                ["message"] = "unsupported websocket request type: response.steer",
                            },
                        }
                    );
                if (outcome is "completed" or "steered" or "empty-parent" or "child-retry")
                {
                    await send(
                        Event(
                            "response.created",
                            new JsonObject
                            {
                                ["id"] = "response-2",
                                ["previous_response_id"] = "response-1",
                            }
                        )
                    );
                    if (outcome == "child-retry")
                        await send(
                            new JsonObject
                            {
                                ["type"] = "error",
                                ["error"] = new JsonObject { ["message"] = "retry this child" },
                            }
                        );
                    else
                        await send(Event("response.completed", Response(2)));
                }
            }
            else
                await send(Event("response.completed", Response(2)));
        };
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("initial"));
        var run = owner.StartProcessing();
        await received.Task.WaitAsync(TimeSpan.FromSeconds(15));
        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            new QueueItem(
                QueueItemType.User,
                SessionBoundary.ChannelInput(
                    [new JsonObject { ["text"] = "urgent correction" }],
                    "webui"
                ),
                ClientMessageId: "correct"
            ),
            delivery
        );
        try
        {
            await steered.Task.WaitAsync(TimeSpan.FromSeconds(10));
            if (app is not null)
                await VerifyDispatchedEditsAsync(app.Urls.Single(), owner.Id);
            Assert.Equal(
                QueuedInputChange.Dispatched,
                await owner.Registry.Control.ChangeQueuedInputAsync(owner.Id, "correct", null)
            );
        }
        finally
        {
            release.TrySetResult();
        }
        await run.WaitAsync(TimeSpan.FromSeconds(15));
        var steerWire = peer.Requests[1];
        Assert.Equal("response-1", (string?)steerWire["previous_response_id"]);
        var sent = Assert.Single(steerWire["input"]!.AsArray())!;
        Assert.DoesNotContain(" seq=", sent.ToJsonString());
        var history = owner.History();
        var input = Assert.Single(
            history,
            row => (string?)row["__meta"]?["clientMessageId"] == "correct"
        );
        Assert.Contains(" seq=", input["parts"]!.ToJsonString());
        Assert.Empty(owner.Entry.Snapshot().Queue);
        var automatic = outcome is "steered" or "completed" or "empty-parent" or "child-retry";
        Assert.Equal(automatic, input["__meta"]?["wsSteeredModel"] is not null);
        Assert.Equal(automatic && outcome != "child-retry" ? 1 : 2, peer.Connections);
        Assert.Equal(automatic && outcome != "child-retry" ? 2 : 3, peer.Requests.Count);
        var models = history
            .Where(x =>
                x["__meta"]?["llmRequestId"] is not null && x["__meta"]?["usage"] is not null
            )
            .ToArray();
        Assert.Equal(
            3,
            (double)owner.Entry.Snapshot().AuthorityEnvelope["stats"]!["totalOutputTokens"]!
        );
        if (outcome == "empty-parent")
        {
            Assert.Single(models);
            var usageOnlyChild = await manager.Journal.ReconstructAsync(
                (string)models[0]["__meta"]!["llmRequestId"]!
            );
            var usageOnlyParent = await manager.Journal.ReconstructAsync(
                (string)usageOnlyChild["attempts"]![0]!["start"]!["parentRequestId"]!
            );
            Assert.Equal(
                1,
                (double)
                    usageOnlyParent["attempts"]![0]!["result"]!["result"]!["usage"]![
                        "outputTokens"
                    ]!
            );
            return;
        }
        Assert.Equal(2, models.Length);
        var parentId = (string)models[0]["__meta"]!["llmRequestId"]!;
        var childId = (string)models[1]["__meta"]!["llmRequestId"]!;
        Assert.NotEqual(parentId, childId);
        var record = await manager.Journal.ReconstructAsync(childId);
        var start = record["attempts"]![0]!["start"]!;
        Assert.Equal(automatic ? "server-steer" : null, (string?)start["origin"]);
        Assert.Equal(automatic ? parentId : null, (string?)start["parentRequestId"]);
        if (outcome == "tool")
        {
            var next = peer.Requests[2]["input"]!.AsArray();
            Assert.Equal("function_call_output", (string?)next[^2]!["type"]);
            Assert.Contains("urgent correction", next[^1]!.ToJsonString());
        }
        if (automatic)
        {
            Assert.Contains(resets, r => r.Request == parentId);
            Assert.Contains(resets, r => r.Request == childId);
            Assert.NotEqual(
                resets.First(r => r.Request == parentId).Stream,
                resets.First(r => r.Request == childId).Stream
            );
        }
        if (outcome == "child-retry")
        {
            Assert.Equal(2, record["attempts"]!.AsArray().Count);
            Assert.Equal("failure", (string?)record["attempts"]![0]!["result"]!["outcome"]);
            Assert.Contains(
                peer.Requests[2]["input"]!.AsArray(),
                x => JsonNode.DeepEquals(x, sent)
            );
        }
        else if (automatic)
        {
            await Turn(owner);
            var next = peer.Requests[2];
            Assert.Null(next["previous_response_id"]);
            Assert.Contains(next["input"]!.AsArray(), item => JsonNode.DeepEquals(item, sent));
        }
    }

    private static HttpServer QueueEditServer(
        SessionManager manager,
        Foxwarm.Terminal.TerminalRegistry terminals
    )
    {
        var server = new HttpServer(
            [],
            0,
            "synthetic-admin",
            null,
            manager,
            terminals,
            webUiEnabled: true
        );
        var runtime = new SessionRuntime(manager);
        new WebUIChannel(
            manager,
            runtime,
            new MessageRouter(runtime),
            terminals,
            server.Downloads
        ).Register(server.App);
        return server;
    }

    private static async Task VerifyDispatchedEditsAsync(string url, string session)
    {
        using var admin = new HttpClient { BaseAddress = new Uri(url) };
        admin.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-admin");
        var path = $"/api/sessions/{Uri.EscapeDataString(session)}/queue/correct";
        foreach (var method in new[] { HttpMethod.Delete, HttpMethod.Post })
        {
            using var edit = new HttpRequestMessage(method, path);
            if (method == HttpMethod.Post)
                edit.Content = JsonContent.Create(new { delivery = "when-idle" });
            using var response = await admin.SendAsync(edit);
            Assert.Equal(System.Net.HttpStatusCode.Conflict, response.StatusCode);
            Assert.Equal(
                "QUEUED_MESSAGE_DISPATCHED",
                (string?)(await response.Content.ReadFromJsonAsync<JsonObject>())?["code"]
            );
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Foreground_control_settles_steered_and_held_input(bool runQueued)
    {
        using var tmp = new TempDirectory();
        await using var peer = await WsPeer.StartAsync();
        await using var manager = await CreateManager(
            tmp.Path,
            peer.Uri,
            websocket: true,
            steering: true
        );
        var owner = await manager.CreateNamedAsync("main", "control-steering", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var accepted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        peer.Exchange = async (wire, n, send) =>
        {
            if (n == 1)
            {
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.created",
                        ["response"] = new JsonObject { ["id"] = "R" },
                    }
                );
                ready.TrySetResult();
            }
            else if (wire["type"]!.ToString() == "response.steer")
            {
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.steer.accepted",
                        ["steer"] = new JsonObject { ["id"] = "S", ["previous_response_id"] = "R" },
                    }
                );
                accepted.TrySetResult();
            }
            else
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.completed",
                        ["response"] = ResponsesWsTests.Response(n),
                    }
                );
        };
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("first"));
        var turn = owner.StartProcessing();
        await ready.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            QueueItem.UserText("held", clientMessageId: "held"),
            QueueDelivery.WhenIdle
        );
        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            QueueItem.UserText("correction", clientMessageId: "quiet"),
            QueueDelivery.NoWake
        );
        await accepted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        if (runQueued)
            await owner.Registry.Control.DequeueAsync(owner.Id);
        else
            await owner.Registry.Control.StopAsync(owner.Id);
        await turn.WaitAsync(TimeSpan.FromSeconds(15));
        Assert.Empty(owner.Entry.Snapshot().Queue);
        Assert.Equal(runQueued ? 3 : 2, peer.Requests.Count);
        var input = Assert.Single(peer.Requests[1]["input"]!.AsArray())!;
        Assert.Contains("correction", input.ToJsonString());
        Assert.DoesNotContain("held", input.ToJsonString());
        foreach (var id in new[] { "held", "quiet" })
            Assert.Single(
                owner.History(),
                row => SessionWait.Text(row["__meta"]?["clientMessageId"]) == id
            );
        if (runQueued)
            Assert.Contains("correction", peer.Requests[2]["input"]!.ToJsonString());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Ordinary_queue_preserves_prefix_when_earlier_item_cannot_steer(bool enabled)
    {
        using var tmp = new TempDirectory();
        await using var peer = await WsPeer.StartAsync();
        await using var manager = await CreateManager(
            tmp.Path,
            peer.Uri,
            websocket: true,
            steering: enabled
        );
        var owner = await manager.CreateNamedAsync("main", "mixed-prefix", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var created = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        peer.Exchange = async (_, n, send) =>
        {
            if (n == 1)
            {
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.created",
                        ["response"] = new JsonObject { ["id"] = "response-1" },
                    }
                );
                created.TrySetResult();
                await release.Task.WaitAsync(TimeSpan.FromSeconds(10));
            }
            await send(
                new JsonObject
                {
                    ["type"] = "response.completed",
                    ["response"] = ResponsesWsTests.Response(n),
                }
            );
        };
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("original"));
        var turn = owner.StartProcessing();
        await created.Task.WaitAsync(TimeSpan.FromSeconds(10));
        if (enabled)
            await owner.Registry.Ingress.EnqueueAsync(
                owner.Id,
                new QueueItem(
                    QueueItemType.Background,
                    [new JsonObject { ["text"] = "earlier completion" }]
                )
            );
        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            QueueItem.UserText("urgent correction", clientMessageId: "visible")
        );
        release.TrySetResult();
        await turn.WaitAsync(TimeSpan.FromSeconds(15));
        Assert.Equal(2, peer.Requests.Count);
        Assert.All(peer.Requests, wire => Assert.Equal("response.create", (string?)wire["type"]));
        var next = peer.Requests[1]["input"]!.AsArray();
        if (enabled)
            Assert.Contains("earlier completion", next[^2]!.ToJsonString());
        Assert.Contains("urgent correction", next[^1]!.ToJsonString());
    }
}
