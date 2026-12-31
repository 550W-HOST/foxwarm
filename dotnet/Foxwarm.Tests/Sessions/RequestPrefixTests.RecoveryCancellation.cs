using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    [Theory]
    [InlineData("stop", true)]
    [InlineData("stop", false)]
    [InlineData("run-queued", true)]
    [InlineData("shutdown", true)]
    public async Task Interrupting_a_rejected_request_cancels_its_own_planner(string action, bool background)
    {
        using var temp = new TempDirectory();
        var planning = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resumed = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var peer = new ConcurrentResponsesServer(async (request, stream) =>
        {
            if (await AutomaticTitleRequests.AnswerAsync(stream, request))
                return;
            if (JsonNode.Parse(request.Body)!["input"]!.AsArray()[^1]!.ToString().Contains("sourceStart"))
            {
                planning.TrySetResult();
                await release.Task;
            }
            else if (!planning.Task.IsCompleted)
                await Send(stream, "prompt is too long", 400);
            else
            {
                resumed.TrySetResult(request.Body);
                await Send(stream, Reply(null));
            }
        });
        var timeout = TimeSpan.FromSeconds(8);
        string id;
        await using (var manager = await CreateManager(temp.Path, peer.BaseUri, background: background))
        {
            var owner = await PrewarmSession(manager);
            id = owner.Id;
            var turn = Turn(owner);
            try
            {
                await planning.Task.WaitAsync(timeout);
                if (action == "shutdown")
                    await manager.ShutdownAsync().WaitAsync(timeout);
                else if (action == "run-queued")
                {
                    await owner.Registry.Ingress.EnqueueAsync(id, QueueItem.UserText("Urgent new message."));
                    await owner.Registry.Control.DequeueAsync(id);
                }
                else
                    await owner.Registry.Control.StopAsync(id);
                await turn.WaitAsync(timeout);
                Assert.False(owner.Compactor.Active);
                Assert.DoesNotContain(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
                if (action != "shutdown")
                {
                    Assert.False(owner.Entry.Snapshot().Busy);
                    Assert.False(owner.Entry.Snapshot().Stopping);
                }
                if (action == "run-queued")
                    Assert.Contains("Urgent new message.", await resumed.Task.WaitAsync(timeout));
                else
                    Assert.False(resumed.Task.IsCompleted);
            }
            finally { release.TrySetResult(); }
        }
        if (action != "shutdown")
            return;
        await using var next = await CreateManager(temp.Path, peer.BaseUri, background: background);
        var reopened = await next.GetExistingAsync(id);
        Assert.NotNull(reopened);
        Assert.Contains("Synthetic normal request.", await resumed.Task.WaitAsync(timeout));
        using var deadline = new CancellationTokenSource(timeout);
        while (reopened.Entry.Snapshot().Busy)
            await Task.Delay(20, deadline.Token);
        Assert.Contains(reopened.History(), row => row.ToJsonString().Contains("Synthetic completed reply."));
    }
}
