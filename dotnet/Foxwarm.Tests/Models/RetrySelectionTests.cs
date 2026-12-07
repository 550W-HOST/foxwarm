using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class RetrySelectionTests
{
    private const string Done =
        "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"done\"}]}]}}\n\n";

    private static Task Reply(System.Net.Sockets.NetworkStream stream, bool success) =>
        LoopbackResponsesServer.WriteResponseAsync(
            stream,
            success ? 200 : 503,
            success ? "text/event-stream" : "application/json",
            Encoding.UTF8.GetBytes(success ? Done : "unavailable")
        );

    private static HostModels Catalog(Uri uri) =>
        HostModels.Parse(
            new JsonObject
            {
                ["default"] = "a",
                ["providers"] = new JsonObject
                {
                    ["a"] = new JsonObject
                    {
                        ["providerType"] = "openai-responses",
                        ["baseUrl"] = uri.ToString(),
                        ["models"] = new JsonArray("wire-a"),
                        ["extraFields"] = new JsonObject { ["test_cache"] = "${SESSION_CACHE_KEY}" },
                    },
                    ["same"] = "a/wire-a",
                },
            },
            new JsonObject()
        );

    [Fact]
    public async Task Changing_model_key_recaptures_retry_input_but_changing_only_effort_does_not()
    {
        var first = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var second = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var peer = new ScriptedResponsesSequenceServer(
            3,
            async (index, stream, _) =>
            {
                if (index == 0)
                    await first.Task;
                if (index == 1)
                    await second.Task;
                await Reply(stream, index == 2);
            }
        );
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(peer.BaseUri, "wire", "a", "", "", 713);
        await using var manager = new SessionManager(
            Path.Combine(temp.Path, "data"),
            Path.Combine(temp.Path, "work"),
            options,
            Catalog(peer.BaseUri)
        );
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "recapture", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        try
        {
            // The bare key `a` is stored as `a/wire-a`; the alias `same` keeps a distinct raw key.
            await owner.UpdateSettingsAsync(
                new JsonObject { ["model"] = "same", ["effort"] = "high" },
                false
            );
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("seed"));
            var running = owner.Registry.Runner.ProcessQueueAsync(owner.Id);
            var firstRequest = await peer.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(5));
            var initial = JsonNode.Parse(firstRequest.Body)!;
            var before = owner.DraftSnapshot()["llmRequestId"]!.GetValue<string>();
            await owner.UpdateSettingsAsync(
                new JsonObject { ["model"] = "a/wire-a", ["effort"] = "low" },
                false
            );
            first.TrySetResult();
            var next = await peer.RequestAt(1).WaitAsync(TimeSpan.FromSeconds(8));
            var retry = JsonNode.Parse(next.Body)!;
            Assert.Equal("low", retry["reasoning"]!["effort"]!.GetValue<string>());
            Assert.Equal(
                initial["test_cache"]!.GetValue<string>(),
                retry["test_cache"]!.GetValue<string>()
            );
            Assert.NotEqual(before, owner.DraftSnapshot()["llmRequestId"]!.GetValue<string>());
            await owner.UpdateSettingsAsync(new JsonObject { ["effort"] = "max" }, false);
            second.TrySetResult();
            var third = await peer.RequestAt(2).WaitAsync(TimeSpan.FromSeconds(8));
            Assert.Equal(
                "low",
                JsonNode.Parse(third.Body)!["reasoning"]!["effort"]!.GetValue<string>()
            );
            await running.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(
                "low",
                owner.Entry.Snapshot().Meta["lastEffectiveRequest"]!["effort"]!.GetValue<string>()
            );
        }
        finally
        {
            first.TrySetResult();
            second.TrySetResult();
        }
        await manager.ShutdownAsync();
    }
}
