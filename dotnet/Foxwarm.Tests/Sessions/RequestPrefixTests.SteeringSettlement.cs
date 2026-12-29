using System.Reflection;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Persistence;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    // Keep the real manifest, parent start and result writes. Interrupt only the observed
    // child's start receipt and detect even an unsuccessful attempt to append an abort.
    public class InterruptedStart : DispatchProxy
    {
        internal ILlmJournalStore Store = null!;
        internal CancellationTokenSource Stop = null!;
        internal string? Child;
        internal int AbortWrites;

        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
        {
            if (targetMethod!.Name == nameof(ILlmJournalStore.EnqueueAttemptStartAsync)
                && args![^2] is string)
            {
                Child = (string)args[0]!;
                Stop.Cancel();
                return ValueTask.FromResult(new WriteReceipt<bool>(Task.FromCanceled<bool>(Stop.Token)));
            }
            if (targetMethod.Name == nameof(ILlmJournalStore.AppendAttemptResultAsync))
                AbortWrites++;
            return targetMethod.Invoke(Store, args);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Confirmed_parent_survives_stop_before_successor_or_during_its_start(bool interruptStart)
    {
        using var temp = new TempDirectory();
        await using var peer = await WsPeer.StartAsync();
        await using var manager = await CreateManager(temp.Path, peer.Uri, websocket: true, steering: true);
        var session = await manager.CreateNamedAsync("main", "settlement", null, null);
        session.Registry.TriggerOverride = _ => Task.CompletedTask;
        var host = session.Registry.HostFor(session.Id);
        Assert.True(await host.TryClaimBusyAsync());
        var steering = new SessionSteering(host, session.Entry, 1);
        await session.Registry.Ingress.EnqueueAsync(session.Id, QueueItem.UserText("correction"));
        using var stop = new CancellationTokenSource();
        var journal = DispatchProxy.Create<ILlmJournalStore, InterruptedStart>();
        var writes = (InterruptedStart)journal;
        writes.Store = manager.Journal;
        writes.Stop = stop;
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var owner = TestModelOwners.Create(http, ResponsesWsTests.Options(peer.Uri), new(), journal: journal);
        var ids = new List<string>();
        static JsonObject Frame(string type, JsonObject response) => new() { ["type"] = type, ["response"] = response };
        peer.Exchange = async (_, n, send) =>
        {
            if (n == 1)
            {
                await send(Frame("response.created", new() { ["id"] = "response-1" }));
                return;
            }
            await send(new JsonObject
            {
                ["type"] = "response.steer.accepted",
                ["steer"] = new JsonObject { ["id"] = "s", ["previous_response_id"] = "response-1" },
            });
            await send(Frame("response.completed", ResponsesWsTests.Response(1)));
            if (interruptStart)
                await send(Frame("response.created", new() { ["id"] = "response-2", ["previous_response_id"] = "response-1" }));
        };
        try
        {
            var pending = owner.RequestAsync(
                new(
                    session.Id, owner.Capture(manager.Models.Capture(), "synthetic/wire", null),
                    "cache", "turn", RequestHistory.FromMutable([Text("initial")]),
                    (_, _) => Task.FromResult("prompt"), ModelRequestScope.Canonical, "normal-turn"
                ) { Definitions = _ => [] },
                new()
                {
                    JournalRequestStarted = ids.Add,
                    Turn = new()
                    {
                        Steering = steering,
                        SteeringSettingsUnchanged = () => true,
                        SteeringNeedsSafePoint = _ =>
                        {
                            if (!interruptStart)
                                stop.Cancel();
                            return !interruptStart;
                        },
                    },
                },
                stop.Token
            ).WaitAsync(TimeSpan.FromSeconds(15));
            if (interruptStart)
            {
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
                Assert.NotNull(writes.Child);
                var child = await manager.Journal.ReconstructAsync(writes.Child);
                Assert.Empty(child["attempts"]!.AsArray());
            }
            else
            {
                var parent = await pending;
                parent.FinalizeHistory(null);
                Assert.True(parent.ConfirmedSteeringParent);
                Assert.Null(writes.Child);
            }
            Assert.True(stop.IsCancellationRequested);
            Assert.Equal(["response.create", "response.steer"], peer.Requests.Select(row => (string?)row["type"]));
            Assert.Equal(0, writes.AbortWrites);
            var record = await manager.Journal.ReconstructAsync(Assert.Single(ids));
            Assert.Equal("success", (string?)Assert.Single(record["attempts"]!.AsArray())!["result"]!["outcome"]);
        }
        finally
        {
            await host.ReleaseBusyAsync();
        }
    }
}
