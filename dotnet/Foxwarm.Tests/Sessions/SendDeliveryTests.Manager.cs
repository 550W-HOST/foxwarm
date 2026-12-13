using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

public sealed partial class SendDeliveryTests
{
    [Fact]
    public async Task Held_input_survives_a_restart_without_starting_the_Session()
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:9/v1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        var data = Path.Combine(temp.Path, "data");
        string id;
        await using (
            var manager = new SessionManager(
                data,
                Path.Combine(temp.Path, "work"),
                options,
                HostModels.ForTest(options)
            )
        )
        {
            await manager.LoadMainHostAsync();
            var owner = await manager.CreateNamedAsync("main", "main", null, null);
            id = owner.Id;
            await owner.Entry.SaveLane.StartWaitAsync(WaitForInput());
            await owner.Registry.Ingress.EnqueueAsync(id, Input("held"), QueueDelivery.WhenIdle);
            await owner.Registry.Ingress.EnqueueAsync(id, Input("quiet"), QueueDelivery.NoWake);
            await manager.ShutdownAsync();
        }
        await using var reopened = new SessionManager(
            data,
            Path.Combine(temp.Path, "work"),
            options,
            HostModels.ForTest(options)
        );
        await reopened.LoadMainHostAsync();
        var restored = await reopened.RequiredAsync(id);
        var queue = restored.Entry.Snapshot().Queue;
        Assert.True(queue.Single(item => item.ClientMessageId == "held").Held);
        Assert.Equal(
            QueueDelivery.NoWake,
            queue.Single(item => item.ClientMessageId == "quiet").Delivery
        );
        Assert.False(restored.Registry.HasRunnableWork(restored.Entry));
        Assert.False(restored.Entry.Snapshot().Busy);
        Assert.NotNull(restored.Entry.Snapshot().Meta["wait"]);
    }
}
