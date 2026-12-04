using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

public sealed partial class SendDeliveryTests
{
    [Fact]
    public async Task Queued_user_input_can_change_delivery_or_be_removed()
    {
        var rig = new Rig();
        await rig.Entry.SaveLane.StartWaitAsync(WaitForInput());
        await rig.Send("held", QueueDelivery.WhenIdle);
        await rig.Send("quiet", QueueDelivery.NoWake);
        var control = rig.Registry.Control;

        Assert.Equal(
            QueuedInputChange.Unchanged,
            await control.ChangeQueuedInputAsync("s", "held", QueueDelivery.WhenIdle)
        );
        Assert.Equal(
            QueuedInputChange.Changed,
            await control.ChangeQueuedInputAsync("s", "held", QueueDelivery.NoWake)
        );
        Assert.Equal(QueueDelivery.NoWake, rig.Queued("held").Delivery);
        Assert.NotNull(rig.Entry.Snapshot().Meta["wait"]);
        Assert.Equal(0, rig.Triggers);

        // Sending it now is new user input: it ends the wait and starts the Session.
        Assert.Equal(
            QueuedInputChange.Changed,
            await control.ChangeQueuedInputAsync("s", "held", QueueDelivery.Now)
        );
        Assert.True(rig.Queued("held").Trigger);
        Assert.Null(rig.Entry.Snapshot().Meta["wait"]);
        Assert.Equal(1, rig.Triggers);
        // Order is kept.
        Assert.Equal(
            new[] { "held", "quiet" },
            rig.Entry.Snapshot().Queue.Select(item => item.ClientMessageId)
        );

        Assert.Equal(
            QueuedInputChange.Changed,
            await control.ChangeQueuedInputAsync("s", "quiet", null)
        );
        Assert.Equal(
            QueuedInputChange.Missing,
            await control.ChangeQueuedInputAsync("s", "quiet", null)
        );
        Assert.Single(rig.Entry.Snapshot().Queue);
        var persisted = await rig.Store.LoadAsync("s");
        Assert.Equal("held", Assert.Single(persisted!.Queue).ClientMessageId);
    }

    [Fact]
    public async Task Input_withdrawn_after_a_drain_selected_it_is_skipped_without_failing_the_append()
    {
        var rig = new Rig();
        await rig.Send("a");
        await rig.Send("b");
        await rig.Send("c");
        var batch = SessionTurnRunner.DrainLeading(rig.Entry);
        Assert.Equal(3, batch.Count);
        await rig.Registry.Control.ChangeQueuedInputAsync("s", "a", null);
        await rig.Registry.Control.ChangeQueuedInputAsync("s", "b", QueueDelivery.NoWake);
        var host = rig.Registry.HostFor("s");
        Assert.True(await host.AppendQueuedInputsAsync(batch));
        var history = rig.Entry.Snapshot().History.Materialize();
        Assert.Equal(
            new[] { "c" },
            history.Select(row => SessionWait.Text(row["__meta"]?["clientMessageId"]))
        );
        // The replacement stays queued for the next drain.
        Assert.Equal(QueueDelivery.NoWake, rig.Queued("b").Delivery);

        var withdrawn = SessionTurnRunner.DrainLeading(rig.Entry);
        await rig.Registry.Control.ChangeQueuedInputAsync("s", "b", null);
        Assert.False(await host.AppendQueuedInputsAsync(withdrawn));
    }

    [Fact]
    public async Task Send_to_session_reports_delivery_and_rejects_waiting_on_no_wake()
    {
        await using var f = await ScriptFixture.Create();
        var target = await f.Manager.CreateNamedAsync("main", "recipient", null, null);
        var triggers = 0;
        target.Registry.TriggerOverride = _ =>
        {
            Interlocked.Increment(ref triggers);
            return Task.CompletedTask;
        };
        JsonObject Send(string delivery, string after = "continue") =>
            new()
            {
                ["sessionId"] = target.Id,
                ["message"] = "note " + delivery,
                ["delivery"] = delivery,
                ["currentSessionTurnAction"] = after,
            };
        string Output((JsonObject Response, bool Finish) result) =>
            SessionWait.Text(result.Response["output"]) ?? result.Response.ToJsonString();

        var quiet = await f.Manager.ExecuteAgentToolAsync(f.Owner, "send_to_session", Send("no_wake"));
        Assert.Equal($"Message sent to session `{target.Id}` without waking it.", Output(quiet));
        var item = Assert.Single(target.Entry.Snapshot().Queue);
        Assert.Equal(QueueDelivery.NoWake, item.Delivery);
        Assert.False(item.Trigger);
        Assert.Equal(0, triggers);

        var idle = await f.Manager.ExecuteAgentToolAsync(f.Owner, "send_to_session", Send("when_idle"));
        Assert.Equal(
            $"Message sent to session `{target.Id}`; `{target.Id}` was idle, so it was delivered now.",
            Output(idle)
        );
        Assert.True(target.Entry.Snapshot().Queue[^1].Trigger);
        Assert.Equal(1, triggers);

        // A waiting target holds it; the wait is not ended.
        var waiting = await f.Manager.CreateNamedAsync("main", "waiting", null, null);
        waiting.Registry.TriggerOverride = _ => Task.CompletedTask;
        await waiting.Entry.SaveLane.StartWaitAsync(WaitForInput());
        var held = await f.Manager.ExecuteAgentToolAsync(
            f.Owner,
            "send_to_session",
            new JsonObject
            {
                ["sessionId"] = waiting.Id,
                ["message"] = "after your work",
                ["delivery"] = "when_idle",
            }
        );
        Assert.Equal(
            $"Message sent to session `{waiting.Id}`; it will be delivered when `{waiting.Id}` is idle.",
            Output(held)
        );
        Assert.True(Assert.Single(waiting.Entry.Snapshot().Queue).Held);
        Assert.NotNull(waiting.Entry.Snapshot().Meta["wait"]);

        var count = target.Entry.Snapshot().Queue.Count;
        var rejected = await f.Manager.ExecuteAgentToolAsync(
            f.Owner,
            "send_to_session",
            Send("no_wake", "wait")
        );
        Assert.NotNull(rejected.Response["error"]);
        var invalid = await f.Manager.ExecuteAgentToolAsync(f.Owner, "send_to_session", Send("later"));
        Assert.NotNull(invalid.Response["error"]);
        Assert.Equal(count, target.Entry.Snapshot().Queue.Count);
    }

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

    private static JsonObject ResponseCall(string id, string name, JsonObject args) =>
        new()
        {
            ["type"] = "function_call",
            ["call_id"] = id,
            ["name"] = name,
            ["arguments"] = args.ToJsonString(),
        };

    private static JsonObject ResponseText(string text) =>
        new()
        {
            ["type"] = "message",
            ["role"] = "assistant",
            ["content"] = new JsonArray(
                new JsonObject { ["type"] = "output_text", ["text"] = text }
            ),
        };

    private static Task Respond(System.Net.Sockets.NetworkStream stream, JsonObject output) =>
        LoopbackResponsesServer.WriteResponseAsync(
            stream,
            200,
            "text/event-stream",
            Encoding.UTF8.GetBytes(
                "data: "
                    + new JsonObject
                    {
                        ["type"] = "response.completed",
                        ["response"] = new JsonObject { ["output"] = new JsonArray(output) },
                    }.ToJsonString()
                    + "\n\n"
            )
        );

    [Theory]
    [InlineData("end_turn")]
    [InlineData("wait")]
    public async Task A_turn_ended_by_a_tool_releases_held_input_only_without_a_wait(string ending)
    {
        using var temp = new TempDirectory();
        SessionOwner owner = null!;
        SessionOwner other = null!;
        await using var peer = new ScriptedResponsesSequenceServer(
            2,
            async (index, stream, _) =>
            {
                if (index == 0)
                {
                    await owner.Registry.Ingress.EnqueueAsync(
                        owner.Id,
                        Input("held"),
                        QueueDelivery.WhenIdle
                    );
                    await Respond(
                        stream,
                        ending == "end_turn"
                            ? ResponseCall(
                                "report",
                                "send_to_session",
                                new()
                                {
                                    ["sessionId"] = other.Id,
                                    ["message"] = "done",
                                    ["currentSessionTurnAction"] = "end_turn",
                                }
                            )
                            : ResponseCall(
                                "pause",
                                "wait",
                                new()
                                {
                                    ["waitForInput"] = true,
                                    ["wakeIfNoActivityAfterSeconds"] = 3600,
                                }
                            )
                    );
                }
                else
                    await Respond(stream, ResponseText("handled the held note"));
            }
        );
        var options = new ResponsesClientOptions(peer.BaseUri, "wire", "a", "", "", 713);
        await using var manager = new SessionManager(
            Path.Combine(temp.Path, "data"),
            Path.Combine(temp.Path, "work"),
            options,
            HostModels.ForTest(options)
        );
        await manager.LoadMainHostAsync();
        owner = await manager.CreateNamedAsync("main", "main", null, null);
        other = await manager.CreateNamedAsync("main", "other", null, null);
        other.Registry.TriggerOverride = _ => Task.CompletedTask;
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, Input("start"));
        await owner.DrainForegroundAsync().WaitAsync(TimeSpan.FromSeconds(20));
        if (ending == "end_turn")
        {
            await peer.RequestAt(1).WaitAsync(TimeSpan.FromSeconds(20));
            await owner.DrainForegroundAsync().WaitAsync(TimeSpan.FromSeconds(20));
            Assert.Equal(2, peer.RequestCount);
            Assert.Empty(owner.Entry.Snapshot().Queue);
            var held = owner
                .History()
                .Single(row => SessionWait.Text(row["__meta"]?["clientMessageId"]) == "held");
            Assert.Contains(WhenIdleHint, Text(held));
            Assert.Equal("model", SessionWait.Text(owner.History()[^1]["role"]));
        }
        else
        {
            Assert.Equal(1, peer.RequestCount);
            Assert.True(
                owner.Entry.Snapshot().Queue.Single(item => item.ClientMessageId == "held").Held
            );
            Assert.NotNull(owner.WaitSnapshot());
        }
        Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        await manager.ShutdownAsync();
    }

    [Theory]
    [InlineData("now", false)]
    [InlineData("no_wake", true)]
    [InlineData("when_idle", true)]
    public async Task Only_a_waking_send_to_the_parent_is_the_childs_report(
        string delivery,
        bool stillNeedsReport
    )
    {
        using var temp = new TempDirectory();
        await using var peer = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, _) =>
                Respond(
                    stream,
                    ResponseCall(
                        "report",
                        "send_to_session",
                        new()
                        {
                            ["sessionId"] = "<parent>",
                            ["message"] = "done",
                            ["delivery"] = delivery,
                            ["currentSessionTurnAction"] = "end_turn",
                        }
                    )
                )
        );
        var options = new ResponsesClientOptions(peer.BaseUri, "wire", "a", "", "", 713);
        await using var manager = new SessionManager(
            Path.Combine(temp.Path, "data"),
            Path.Combine(temp.Path, "work"),
            options,
            HostModels.ForTest(options)
        );
        await manager.LoadMainHostAsync();
        var parent = await manager.CreateNamedAsync("main", "main", null, null);
        // The parent is running, so a when-idle report is held rather than delivered.
        parent.Registry.TriggerOverride = _ => Task.CompletedTask;
        parent.Entry.WithState(state => state.Busy = true);
        var child = (await manager.CreateChildAsync(parent, "worker", null, null, null, null)).Child;
        await manager.SendAsync(parent, child.Id, "do the work");
        await peer.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(20));
        await child.DrainForegroundAsync().WaitAsync(TimeSpan.FromSeconds(20));
        Assert.Null(child.Entry.LastBackgroundProcessorFailure);
        Assert.Equal(
            stillNeedsReport,
            SessionBoundary.NeedsChildHandoff(child.Entry.Snapshot().AuthorityEnvelope)
        );
        parent.Entry.WithState(state => state.Busy = false);
        await manager.ShutdownAsync();
    }
}
