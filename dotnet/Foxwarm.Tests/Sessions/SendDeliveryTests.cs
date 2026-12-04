using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

/// <summary>
/// No-wake and when-idle delivery through the real ingress, save lane, turn runner and controls.
/// </summary>
[Trait("Backend", "neutral")]
public sealed partial class SendDeliveryTests
{
    private const string NoWakeHint =
        "queueInputHint=\"Sent without waking this Session, so it may predate the preceding outputs.\"";
    private const string WhenIdleHint =
        "queueInputHint=\"Held until this Session had finished its preceding work, so it was sent earlier.\"";

    private static QueueItem Input(string id) =>
        new(
            QueueItemType.User,
            SessionBoundary.ChannelInput([new JsonObject { ["text"] = "body " + id }], "webui"),
            ClientMessageId: id
        );

    private sealed class Rig
    {
        public InMemorySessionAuthorityStore Store { get; } = new();
        public FakeChatService Chat { get; } = new();
        public SessionRegistry Registry { get; }
        public SessionEntry Entry { get; }
        public int Triggers;

        public Rig()
        {
            Registry = new SessionRegistry(Store, Chat);
            Entry = Registry.Add("s");
            Registry.TriggerOverride = _ =>
            {
                Interlocked.Increment(ref Triggers);
                return Task.CompletedTask;
            };
        }

        public Task Send(string id, QueueDelivery delivery = QueueDelivery.Now) =>
            Registry.Ingress.EnqueueAsync("s", Input(id), delivery);

        public Task Run() => Registry.Runner.ProcessQueueAsync("s");

        public QueueItem Queued(string id) =>
            Entry.Snapshot().Queue.Single(item => item.ClientMessageId == id);

        public JsonObject Row(string id) =>
            Entry
                .Snapshot()
                .History.Materialize()
                .Single(row => SessionWait.Text(row["__meta"]?["clientMessageId"]) == id);

        public static bool Contains(FakeChatService.Call call, string id) =>
            call.History.Any(row => row.ToJsonString().Contains("body " + id));
    }

    // Model-visible text of a row, unescaped.
    private static string Text(JsonObject row) =>
        string.Join(
            "\n",
            (row["parts"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Select(part => SessionWait.Text(part["system"]) ?? SessionWait.Text(part["text"]) ?? "")
        );

    private static JsonObject WaitForInput(string id = "w1") =>
        new()
        {
            ["id"] = id,
            ["startedAt"] = 1,
            ["waitForInput"] = true,
        };

    [Fact]
    public async Task No_wake_input_does_not_start_an_idle_Session_and_is_read_with_its_next_wake()
    {
        var rig = new Rig();
        await rig.Send("quiet", QueueDelivery.NoWake);
        Assert.Equal(0, rig.Triggers);
        var queued = rig.Queued("quiet");
        Assert.False(queued.Trigger);
        Assert.Equal(QueueDelivery.NoWake, queued.Delivery);

        await rig.Send("wake");
        Assert.Equal(1, rig.Triggers);
        await rig.Run();
        var call = Assert.Single(rig.Chat.Calls);
        Assert.True(Rig.Contains(call, "quiet") && Rig.Contains(call, "wake"));
        var quiet = rig.Row("quiet");
        Assert.Contains(NoWakeHint, Text(quiet));
        Assert.Equal("no-wake", SessionWait.Text(quiet["__meta"]?["delivery"]));
        var wake = rig.Row("wake");
        Assert.DoesNotContain("queueInputHint", wake.ToJsonString());
        Assert.Null(wake["__meta"]?["delivery"]);
        // Queue order is kept: the no-wake input was sent first.
        var seqs = new[] { quiet, wake }.Select(row => row["__meta"]!["seq"]!.GetValue<long>());
        Assert.True(seqs.First() < seqs.Last());
    }

    [Fact]
    public async Task No_wake_input_to_a_running_turn_continues_it_like_queued_input()
    {
        var rig = new Rig();
        rig.Chat.EnqueuePlan(async _ =>
        {
            await rig.Send("quiet", QueueDelivery.NoWake);
            return "final answer";
        });
        rig.Chat.EnqueueResult("read it");
        await rig.Send("start");
        await rig.Run();
        Assert.Equal(2, rig.Chat.Calls.Count);
        Assert.True(Rig.Contains(rig.Chat.Calls[1], "quiet"));
        var quiet = rig.Row("quiet");
        // Read by the request that followed its arrival: the ordinary queued hint, not no-wake.
        Assert.DoesNotContain(NoWakeHint, Text(quiet));
        Assert.Contains("queueInputHint=\"Queued input:", Text(quiet));
        Assert.Equal("no-wake", SessionWait.Text(quiet["__meta"]?["delivery"]));
    }

    [Fact]
    public async Task No_wake_input_is_wait_neutral_and_does_not_answer_input()
    {
        var rig = new Rig();
        await rig.Entry.SaveLane.StartWaitAsync(WaitForInput());
        await rig.Send("quiet", QueueDelivery.NoWake);
        Assert.NotNull(rig.Entry.Snapshot().Meta["wait"]);
        Assert.Equal(0, rig.Triggers);
        Assert.False(rig.Registry.HasRunnableWork(rig.Entry));
    }

    [Fact]
    public async Task When_idle_input_to_an_idle_Session_runs_at_once_as_ordinary_input()
    {
        var rig = new Rig();
        await rig.Send("later", QueueDelivery.WhenIdle);
        Assert.Equal(1, rig.Triggers);
        var queued = rig.Queued("later");
        Assert.True(queued.Trigger);
        Assert.Equal(QueueDelivery.Now, queued.Delivery);
        await rig.Run();
        var row = rig.Row("later");
        Assert.DoesNotContain("queueInputHint", row.ToJsonString());
        Assert.Null(row["__meta"]?["delivery"]);
    }

    [Fact]
    public async Task When_idle_input_is_held_through_the_turn_and_overtaken_by_ordinary_input()
    {
        var rig = new Rig();
        rig.Chat.EnqueuePlan(async _ =>
        {
            await rig.Send("held", QueueDelivery.WhenIdle);
            await rig.Send("next");
            Assert.True(rig.Queued("held").Held);
            return "first answer";
        });
        rig.Chat.EnqueueResult("answered next");
        var busyForHeld = false;
        rig.Chat.EnqueuePlan(_ =>
        {
            busyForHeld = rig.Entry.Snapshot().Busy;
            return Task.FromResult("answered held");
        });
        await rig.Send("start");
        await rig.Run();
        Assert.Equal(3, rig.Chat.Calls.Count);
        Assert.True(Rig.Contains(rig.Chat.Calls[1], "next"));
        Assert.False(Rig.Contains(rig.Chat.Calls[1], "held"));
        Assert.True(Rig.Contains(rig.Chat.Calls[2], "held"));
        var held = rig.Row("held");
        Assert.Contains(WhenIdleHint, Text(held));
        Assert.Equal("when-idle", SessionWait.Text(held["__meta"]?["delivery"]));
        Assert.Empty(rig.Entry.Snapshot().Queue);
        // The same turn continued with it: the Session did not go idle in between.
        Assert.True(busyForHeld);
        Assert.False(rig.Entry.Snapshot().Busy);
    }

    [Fact]
    public async Task When_idle_input_is_held_while_waiting_and_released_after_the_waking_turn()
    {
        var rig = new Rig();
        await rig.Entry.SaveLane.StartWaitAsync(WaitForInput());
        await rig.Send("held", QueueDelivery.WhenIdle);
        Assert.Equal(0, rig.Triggers);
        Assert.NotNull(rig.Entry.Snapshot().Meta["wait"]);
        Assert.True(rig.Queued("held").Held);

        await rig.Send("wake");
        Assert.Null(rig.Entry.Snapshot().Meta["wait"]);
        await rig.Run();
        Assert.Equal(2, rig.Chat.Calls.Count);
        Assert.True(Rig.Contains(rig.Chat.Calls[0], "wake"));
        Assert.False(Rig.Contains(rig.Chat.Calls[0], "held"));
        Assert.True(Rig.Contains(rig.Chat.Calls[1], "held"));
    }

    [Fact]
    public async Task A_failed_turn_keeps_input_held_until_Run_queued_releases_it()
    {
        var rig = new Rig();
        rig.Chat.EnqueuePlan(async _ =>
        {
            await rig.Send("held", QueueDelivery.WhenIdle);
            throw new InvalidOperationException("provider failed");
        });
        await rig.Send("start");
        await rig.Run();
        Assert.Single(rig.Chat.Calls);
        Assert.True(rig.Queued("held").Held);
        Assert.False(rig.Registry.HasRunnableWork(rig.Entry));

        var triggers = rig.Triggers;
        await rig.Registry.Control.DequeueAsync("s");
        Assert.True(rig.Triggers > triggers);
        Assert.False(rig.Queued("held").Held);
        await rig.Run();
        Assert.True(Rig.Contains(rig.Chat.Calls[^1], "held"));
    }

    [Fact]
    public async Task Stop_commits_held_and_no_wake_input_without_running_it()
    {
        var rig = new Rig();
        rig.Chat.EnqueuePlan(async token =>
        {
            await rig.Send("held", QueueDelivery.WhenIdle);
            await rig.Send("quiet", QueueDelivery.NoWake);
            _ = rig.Registry.Control.StopAsync("s");
            await Task.Delay(Timeout.Infinite, token);
            return "unreachable";
        });
        await rig.Send("start");
        await rig.Run();
        Assert.Single(rig.Chat.Calls);
        Assert.Empty(rig.Entry.Snapshot().Queue);
        Assert.Equal("when-idle", SessionWait.Text(rig.Row("held")["__meta"]?["delivery"]));
        Assert.Equal("no-wake", SessionWait.Text(rig.Row("quiet")["__meta"]?["delivery"]));
        Assert.False(rig.Entry.Snapshot().Busy);
    }

    [Fact]
    public async Task Run_queued_on_a_running_turn_releases_held_input_now()
    {
        var rig = new Rig();
        rig.Chat.EnqueuePlan(async token =>
        {
            await rig.Send("held", QueueDelivery.WhenIdle);
            _ = rig.Registry.Control.DequeueAsync("s");
            await Task.Delay(Timeout.Infinite, token);
            return "unreachable";
        });
        rig.Chat.EnqueueResult("ran held");
        await rig.Send("start");
        await rig.Run();
        Assert.Equal(2, rig.Chat.Calls.Count);
        Assert.True(Rig.Contains(rig.Chat.Calls[1], "held"));
        Assert.Empty(rig.Entry.Snapshot().Queue);
    }

    [Fact]
    public void Queue_json_round_trips_delivery_and_reads_old_items_as_ordinary()
    {
        var held = SessionIngress.WithDelivery(Input("held"), QueueDelivery.WhenIdle);
        var json = SessionQueueJson.ToJson(held);
        Assert.Equal("when-idle", SessionWait.Text(json["delivery"]));
        Assert.False(json["trigger"]!.GetValue<bool>());
        var read = SessionQueueJson.FromJson(json);
        Assert.True(read.Held);

        var released = SessionQueueJson.FromJson(SessionQueueJson.ToJson(held with { Trigger = true }));
        Assert.Equal(QueueDelivery.WhenIdle, released.Delivery);
        Assert.False(released.Held);

        var quiet = SessionQueueJson.FromJson(
            SessionQueueJson.ToJson(SessionIngress.WithDelivery(Input("q"), QueueDelivery.NoWake))
        );
        Assert.Equal(QueueDelivery.NoWake, quiet.Delivery);
        Assert.False(quiet.Trigger);

        var legacy = SessionQueueJson.FromJson(
            new JsonObject { ["type"] = "user", ["parts"] = new JsonArray() }
        );
        Assert.Equal(QueueDelivery.Now, legacy.Delivery);
        Assert.True(legacy.Trigger);
        Assert.Null(SessionQueueJson.ToJson(legacy)["delivery"]);
        Assert.Equal(
            QueueDelivery.Now,
            SessionQueueJson
                .FromJson(new JsonObject { ["type"] = "user", ["delivery"] = "someday" })
                .Delivery
        );
    }
}
