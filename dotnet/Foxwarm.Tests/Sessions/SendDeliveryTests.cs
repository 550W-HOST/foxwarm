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
                .Select(part =>
                    SessionWait.Text(part["system"]) ?? SessionWait.Text(part["text"]) ?? ""
                )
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
}
