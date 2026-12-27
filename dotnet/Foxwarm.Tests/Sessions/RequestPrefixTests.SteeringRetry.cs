using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Steering_keeps_parent_results_when_handoff_or_child_fails(bool failHandoff)
    {
        using var temp = new TempDirectory();
        await using var peer = await WsPeer.StartAsync();
        await using var manager = await CreateManager(temp.Path, peer.Uri, websocket: true, steering: true);
        var owner = await manager.CreateNamedAsync("main", "successors", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var injected = false;
        if (failHandoff)
            owner.Entry.BeforeCanonicalNotification = () =>
            {
                if (!injected && owner.History().LastOrDefault()?["__meta"]?["wsSteeredModel"] is not null)
                {
                    injected = true;
                    throw new IOException("Failed after committing steered input.");
                }
                return Task.CompletedTask;
            };
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var next = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        static JsonObject Event(string type, JsonObject response) => new() { ["type"] = type, ["response"] = response };
        static JsonObject Answer(int n)
        {
            var response = ResponsesWsTests.Response(n);
            response["output"]![0]!["content"]![0]!["text"] = $"answer-{n}";
            return Event("response.completed", response);
        }
        peer.Exchange = async (wire, n, send) =>
        {
            if (n == 1)
            {
                await send(Event("response.created", new() { ["id"] = "response-1" }));
                ready.SetResult();
                return;
            }
            if ((string?)wire["type"] != "response.steer")
            {
                await send(Answer(n));
                return;
            }
            var previous = $"response-{n - 1}";
            await send(new JsonObject
            {
                ["type"] = "response.steer.accepted",
                ["steer"] = new JsonObject { ["id"] = $"steer-{n}", ["previous_response_id"] = previous },
            });
            await send(Answer(n - 1));
            await send(Event("response.created", new() { ["id"] = $"response-{n}", ["previous_response_id"] = previous }));
            if (n == 2)
                next.SetResult();
            else
                await send(Event("response.failed", new()
                {
                    ["id"] = "response-3",
                    ["error"] = new JsonObject { ["message"] = "interrupted child" },
                }));
        };
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("initial"));
        var turn = owner.StartProcessing();
        await ready.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("first-update"));
        await next.Task.WaitAsync(TimeSpan.FromSeconds(10));
        if (failHandoff)
        {
            await turn.WaitAsync(TimeSpan.FromSeconds(20));
            Assert.True(injected);
            Assert.Equal(2, peer.Requests.Count);
            var parent = Assert.Single(owner.History(), row => (string?)row["parts"]?[0]?["text"] == "answer-1");
            var record = await manager.Journal.ReconstructAsync((string)parent["__meta"]!["llmRequestId"]!);
            var attempt = Assert.Single(record["attempts"]!.AsArray());
            Assert.Equal("success", (string?)attempt!["result"]!["outcome"]);
            Assert.Single(await manager.Journal.ListAsync(owner.Id, "normal-turn", null, null, 10));
            return;
        }
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("second-update"));
        await turn.WaitAsync(TimeSpan.FromSeconds(20));
        Assert.Equal(["response.create", "response.steer", "response.steer", "response.create"],
            peer.Requests.Select(row => (string?)row["type"]));
        var replay = peer.Requests[3]["input"]!.ToJsonString();
        foreach (var value in new[] { "first-update", "second-update", "answer-1", "answer-2" })
            Assert.Equal(2, replay.Split(value).Length);
        var rows = owner.History();
        string? previousId = null;
        foreach (var n in new[] { 1, 2, 4 })
        {
            var row = Assert.Single(rows, item => (string?)item["parts"]?[0]?["text"] == $"answer-{n}");
            var id = (string)row["__meta"]!["llmRequestId"]!;
            var attempts = (await manager.Journal.ReconstructAsync(id))["attempts"]!.AsArray();
            Assert.Equal(n == 4 ? 2 : 1, attempts.Count);
            Assert.Equal(previousId, (string?)attempts[0]!["start"]!["parentRequestId"]);
            if (n == 4)
                Assert.Equal("failure", (string?)attempts[0]!["result"]!["outcome"]);
            Assert.Contains($"answer-{n}", attempts[^1]!["result"]!.ToJsonString());
            previousId = id;
        }
    }
}
