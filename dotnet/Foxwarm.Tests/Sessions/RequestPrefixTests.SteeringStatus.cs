using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    [Fact]
    public async Task A_status_counts_from_the_request_that_steered_input_started()
    {
        using var temp = new TempDirectory();
        await using var peer = await WsPeer.StartAsync();
        await using var manager = await CreateManager(temp.Path, peer.Uri, websocket: true, steering: true);
        var owner = await manager.CreateNamedAsync("main", "steered", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        static TaskCompletionSource Signal() => new(TaskCreationOptions.RunContinuationsAsynchronously);
        var (first, second, finish) = (Signal(), Signal(), Signal());
        static JsonObject Event(string type, JsonObject response) => new() { ["type"] = type, ["response"] = response };
        peer.Exchange = async (_, n, send) =>
        {
            if (n == 1)
            {
                await send(Event("response.created", new() { ["id"] = "response-1" }));
                first.SetResult();
                return;
            }
            await send(new JsonObject
            {
                ["type"] = "response.steer.accepted",
                ["steer"] = new JsonObject { ["id"] = "steer", ["previous_response_id"] = "response-1" },
            });
            await send(Event("response.completed", ResponsesWsTests.Response(1)));
            await send(Event("response.created", new() { ["id"] = "response-2", ["previous_response_id"] = "response-1" }));
            second.SetResult();
            await finish.Task;
            await send(Event("response.completed", ResponsesWsTests.Response(2)));
        };
        double? Seconds() =>
            SessionWait.Number(SessionStatus.RuntimeFields(owner.RuntimeSnapshot(), live: owner.Live())["generating"]?["seconds"]);
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("initial"));
        var turn = owner.StartProcessing();
        await first.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var request = SessionWait.Text(owner.DraftSnapshot()["llmRequestId"]);
        await Task.Delay(3000);
        Assert.True(Seconds() >= 2);
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("update"));
        await second.Task.WaitAsync(TimeSpan.FromSeconds(10));
        // Between the two there is no draft.
        string? Current() => SessionWait.Text(owner.DraftSnapshot()["llmRequestId"]);
        for (var attempt = 0; attempt < 200 && (Current() is not { } current || current == request); attempt++)
            await Task.Delay(20);
        Assert.NotNull(Current());
        Assert.NotEqual(request, Current());
        Assert.InRange(Seconds()!.Value, 0, 1);
        finish.SetResult();
        await turn.WaitAsync(TimeSpan.FromSeconds(20));
    }
}
