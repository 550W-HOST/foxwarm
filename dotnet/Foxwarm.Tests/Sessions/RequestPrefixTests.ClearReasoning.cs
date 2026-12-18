using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    private static async Task QueueAfterReasoningAsync(SessionOwner owner)
    {
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await Append(owner, Text("initial question"));
        var model = Text("historical answer", "model");
        model["providerMeta"] = new JsonObject { ["sourceModelId"] = "synthetic/wire" };
        model["parts"]!
            .AsArray()
            .Insert(
                0,
                new JsonObject
                {
                    ["thinking"] = "historical thought",
                    ["providerMeta"] = new JsonObject
                    {
                        ["encryptedThinking"] = "historical-ciphertext",
                        ["thinkingSummaries"] = new JsonArray("historical thought"),
                    },
                }
            );
        await Append(owner, model);
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("continue"));
    }

    [Fact]
    public async Task Clear_reasoning_during_HTTP_request_rebases_retry_once_without_new_input()
    {
        using var temp = new TempDirectory();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var peer = new ScriptedResponsesSequenceServer(
            3,
            async (index, stream, _) =>
            {
                if (index == 0)
                    await release.Task;
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    index == 2 ? 200 : 503,
                    index == 2 ? "text/event-stream" : "application/json",
                    Encoding.UTF8.GetBytes(index == 2 ? Reply(null) : "unavailable")
                );
            }
        );
        await using var manager = await CreateManager(temp.Path, peer.BaseUri);
        var owner = await manager.CreateNamedAsync("main", "retry", null, null);
        await QueueAfterReasoningAsync(owner);
        var turn = owner.StartProcessing();
        string original;
        try
        {
            var first = await peer.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Contains("historical-ciphertext", first.Body);
            original = (string)owner.DraftSnapshot()["llmRequestId"]!;
            Assert.Equal(1, (await owner.Entry.SaveLane.ClearReasoningAsync()).Messages);
        }
        finally
        {
            release.TrySetResult();
        }
        await turn.WaitAsync(TimeSpan.FromSeconds(25));
        Assert.Equal(3, peer.RequestCount);
        var retry = JsonNode.Parse((await peer.RequestAt(1)).Body)!["input"]!;
        Assert.DoesNotContain("historical-ciphertext", retry.ToJsonString());
        Assert.DoesNotContain("historical thought", retry.ToJsonString());
        Assert.Contains("historical answer", retry.ToJsonString());
        Assert.True(
            JsonNode.DeepEquals(retry, JsonNode.Parse((await peer.RequestAt(2)).Body)!["input"])
        );
        var current = (string)owner.History().Last()["__meta"]!["llmRequestId"]!;
        Assert.NotEqual(original, current);
        var journal = await manager.Journal.ReconstructAsync(current);
        Assert.Equal(2, journal["attempts"]!.AsArray().Count);
        Assert.DoesNotContain("historical-ciphertext", journal.ToJsonString());
    }

    [Fact]
    public async Task Clear_reasoning_during_WS_request_delivers_correction_by_fresh_create()
    {
        using var temp = new TempDirectory();
        await using var peer = await WsPeer.StartAsync();
        await using var manager = await CreateManager(
            temp.Path,
            peer.Uri,
            websocket: true,
            steering: true
        );
        var owner = await manager.CreateNamedAsync("main", "steer", null, null);
        await QueueAfterReasoningAsync(owner);
        var committed = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        owner.Entry.AssistantCommitted = _ =>
        {
            committed.TrySetResult();
            return Task.CompletedTask;
        };
        peer.Exchange = async (wire, n, send) =>
        {
            if ((string?)wire["type"] == "response.steer")
            {
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.steer.failed",
                        ["steer"] = new JsonObject { ["previous_response_id"] = "response-1" },
                    }
                );
                return;
            }
            var response = ResponsesWsTests.Response(n);
            if (n == 1)
            {
                await owner.Entry.SaveLane.ClearReasoningAsync();
                await owner.Registry.Ingress.EnqueueAsync(
                    owner.Id,
                    QueueItem.UserText("correction")
                );
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.created",
                        ["response"] = new JsonObject { ["id"] = "response-1" },
                    }
                );
                // Keep the parent open through a real streaming commit with the correction queued.
                var item = response["output"]![0]!.AsObject();
                item["phase"] = "commentary";
                item["status"] = "completed";
                item["content"]![0]!["text"] = "parent commentary";
                await send(ResponsesPrefixCommitTests.Done(0, (JsonObject)item.DeepClone()));
                await committed.Task.WaitAsync(TimeSpan.FromSeconds(10));
            }
            await send(new JsonObject { ["type"] = "response.completed", ["response"] = response });
        };
        await owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(20));
        Assert.Contains("historical-ciphertext", peer.Requests[0].ToJsonString());
        Assert.Equal(2, peer.Requests.Count);
        var next = peer.Requests[1];
        Assert.Equal("response.create", (string?)next["type"]);
        Assert.Null(next["previous_response_id"]);
        Assert.DoesNotContain("historical-ciphertext", next.ToJsonString());
        Assert.Contains("historical answer", next.ToJsonString());
        Assert.Contains("parent commentary", next.ToJsonString());
        Assert.Contains("correction", next.ToJsonString());
        var journal = await manager.Journal.ReconstructAsync(
            (string)owner.History().Last()["__meta"]!["llmRequestId"]!
        );
        Assert.DoesNotContain("historical-ciphertext", journal.ToJsonString());
    }
}
