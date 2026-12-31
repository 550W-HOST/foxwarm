using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Net;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Microsoft.AspNetCore.Http;
using static Foxwarm.Tests.ExternalChannelFixture;

namespace Foxwarm.Tests;

// Real owner, provider loop, wait declarations and persisted authority; the push window
// is released by the test, independently of the speed of the model and the machine.
public sealed class WebPushCompletionTests
{
    private static ScriptedResponsesSequenceServer Provider(params JsonArray[] replies) =>
        new(replies.Length, (i, stream, _) => LoopbackResponsesServer.WriteResponseAsync(
            stream, 200, "text/event-stream", Complete(replies[i])));

    private static JsonArray Wait(string session) => [Output("Delegating"), new JsonObject
    {
        ["type"] = "function_call", ["name"] = "wait", ["call_id"] = Guid.NewGuid().ToString("N"),
        ["arguments"] = new JsonObject { ["waitAnySessions"] = new JsonArray(session), ["wakeIfNoActivityAfterSeconds"] = 3600 }.ToJsonString(),
    }];

    private static QueueItem User(JsonObject? sender = null) => new(QueueItemType.User,
        [new JsonObject { ["text"] = "Please check" }],
        OpenFields: InputSender.With(new() { ["userInput"] = true }, sender ?? InputSender.Administrator(), null));

    private static QueueItem Report(string source) => new(QueueItemType.Intersession,
        [new JsonObject { ["system"] = $"<foxwarm-message type=\"inter-agent\" sourceSessionId=\"{source}\">\nReport\n</foxwarm-message>" }],
        SourceSessionId: source);

    private static async Task Turn(SessionOwner owner, QueueItem input)
    {
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, input);
        await owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(15));
        Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        Assert.False(owner.Entry.Snapshot().Busy);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Waiting_preserves_all_web_senders_across_unload_even_in_a_child(bool child)
    {
        await using var model = Provider(Wait("helper"), Wait("helper"), [Output("All done")]);
        await using var f = await ExternalChannelFixture.CreateAsync(provider: model.BaseUri);
        var owner = child ? await f.Manager.CreateNamedAsync("main", "work", null, null, parentSessionId: f.Owner.Id) : f.Owner;
        var helper = await f.Manager.CreateNamedAsync("main", "helper", null, null, parentSessionId: owner.Id);
        var results = new List<SessionAlert>();
        f.Manager.Alert += (_, alert) => results.Add(alert);
        await Turn(owner, User());
        Assert.NotNull(SessionWait.Current(owner.Entry.Snapshot().Meta));
        await Turn(owner, User(InputSender.Account("sam", false)));
        Assert.NotNull(SessionWait.Current(owner.Entry.Snapshot().Meta));
        Assert.Empty(results);
        f.Manager.IdleReleaseDelay = TimeSpan.Zero;
        f.Manager.ReleaseIdleOwners();
        var restored = await f.Manager.RequiredAsync(owner.Id);
        Assert.NotSame(owner, restored);
        Assert.NotNull(SessionWait.Current(restored.Entry.Snapshot().Meta));
        await Turn(restored, Report(helper.Id));
        var result = Assert.Single(results);
        Assert.Equal(["instance", "account:sam"], result.Viewers!);
        Assert.DoesNotContain(SessionTurnResult.Recipients, (await model.RequestAt(2)).Body);
        Assert.False(result.MoreWork);
        Assert.Null(restored.Entry.Snapshot().Meta[SessionTurnResult.Recipients]);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task The_reporting_child_can_still_be_finishing_when_the_parent_replies(bool stillBusy)
    {
        await using var model = Provider([Output("I delegated")], [Output("All done")]);
        await using var f = await ExternalChannelFixture.CreateAsync(provider: model.BaseUri);
        var helper = await f.Manager.CreateNamedAsync("main", "helper", null, null, parentSessionId: f.Owner.Id);
        var host = helper.Registry.HostFor(helper.Id);
        var results = new List<SessionAlert>();
        f.Manager.Alert += (_, alert) => results.Add(alert);
        Assert.True(await host.TryClaimBusyAsync());
        try
        {
            await Turn(f.Owner, User());
            Assert.True(Assert.Single(results).MoreWork);
            f.Manager.IdleReleaseDelay = TimeSpan.Zero;
            f.Manager.ReleaseIdleOwners();
            if (!stillBusy) await host.ReleaseBusyAsync();
            var restored = await f.Manager.RequiredAsync(f.Owner.Id);
            Assert.NotSame(f.Owner, restored);
            await Turn(restored, Report(helper.Id));
            Assert.Null(restored.Entry.Snapshot().Meta[SessionTurnResult.Recipients]);
        }
        finally { if (stillBusy) await host.ReleaseBusyAsync(); }
        Assert.Equal([true, false], results.Select(alert => alert.MoreWork));
        Assert.Equal(["instance"], results[1].Viewers!);
    }

    [Fact]
    public async Task An_idle_child_with_an_optional_question_does_not_defer_completion()
    {
        await using var model = Provider([Output("All done")]);
        await using var f = await ExternalChannelFixture.CreateAsync(provider: model.BaseUri);
        var helper = await f.Manager.CreateNamedAsync("main", "helper", null, null, parentSessionId: f.Owner.Id);
        await f.Manager.AskUserAsync(helper, new()
        {
            ["afterAsk"] = "continue", ["questions"] = new JsonArray(new JsonObject { ["question"] = "Any preferences?" }),
        }, null);
        Assert.Single(SessionQuestions.Open(helper.Entry.Snapshot().Meta));
        var results = new List<SessionAlert>();
        f.Manager.Alert += (_, alert) => results.Add(alert);
        await Turn(f.Owner, User());
        Assert.False(Assert.Single(results).MoreWork);
    }

    [Fact]
    public async Task A_running_command_defers_completion_until_its_own_report_even_before_deregistration()
    {
        await using var model = Provider([Output("Testing")], [Output("Still testing")], [Output("Tests passed")]);
        await using var f = await ExternalChannelFixture.CreateAsync(provider: model.BaseUri);
        var claims = f.Manager.Nodes.ExecClaims;
        var claim = claims.Reserve("worker", f.Owner, "build")!;
        Assert.True(claims.Activate(claim.Node, f.Owner.Id, claim.ExecId, claim.Grant, f.Owner));
        var results = new List<SessionAlert>();
        f.Manager.Alert += (_, alert) => results.Add(alert);
        await Turn(f.Owner, User());
        Assert.True(Assert.Single(results).MoreWork);
        await Turn(f.Owner, Report("helper"));
        Assert.Single(results);
        await f.Owner.Entry.SaveLane.CommitBackgroundExecCompletionAsync(claim.ExecId, "Tests passed");
        await f.Owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(15));
        claims.Complete(claim);
        Assert.Equal([true, false], results.Select(alert => alert.MoreWork));
        Assert.Equal(["instance"], results[1].Viewers!);
        Assert.Null(f.Owner.Entry.Snapshot().Meta[SessionTurnResult.Recipients]);
    }

    [Fact]
    public async Task A_rename_preserves_waiting_recipients_but_changing_agent_removes_them()
    {
        await using var model = Provider(Wait("helper"));
        await using var f = await ExternalChannelFixture.CreateAsync(provider: model.BaseUri);
        await f.Manager.CreateNamedAsync("main", "helper", null, null, parentSessionId: f.Owner.Id);
        await Turn(f.Owner, User());
        await f.Manager.MoveIdentityAsync(f.Owner, new() { ["newSessionId"] = "renamed" });
        Assert.NotNull(f.Owner.Entry.Snapshot().Meta[SessionTurnResult.Recipients]);
        await f.Manager.MoveIdentityAsync(f.Owner, new() { ["newAgentName"] = "destination", ["createAgent"] = true });
        Assert.Null(f.Owner.Entry.Snapshot().Meta[SessionTurnResult.Recipients]);
    }

    [Fact]
    public async Task A_reply_while_a_child_waits_is_followed_only_by_the_final_completion()
    {
        await using var model = Provider(Wait("source"), [Output("I delegated")], [Output("Progress")],
            [Output("Child finished")], [Output("Final answer")], [Output("Later update")]);
        await using var f = await ExternalChannelFixture.CreateAsync(provider: model.BaseUri);
        var helper = await f.Manager.CreateNamedAsync("main", "helper", null, null, parentSessionId: f.Owner.Id);
        var results = new List<SessionAlert>();
        f.Manager.Alert += (owner, alert) => { if (owner.Id == f.Owner.Id) results.Add(alert); };
        await Turn(helper, Report(f.Owner.Id));
        Assert.NotNull(SessionWait.Current(helper.Entry.Snapshot().Meta));
        await Turn(f.Owner, User());
        Assert.True(Assert.Single(results).MoreWork);
        await Turn(f.Owner, Report(helper.Id));
        Assert.Single(results);
        await Turn(helper, Report(f.Owner.Id));
        await Turn(f.Owner, Report(helper.Id));
        await Turn(f.Owner, Report(helper.Id));
        Assert.Equal([true, false], results.Select(alert => alert.MoreWork));
        Assert.All(results, alert => Assert.Equal(["instance"], alert.Viewers!));
        Assert.Null(f.Owner.Entry.Snapshot().Meta[SessionTurnResult.Recipients]);
    }

    [Fact]
    public async Task Stop_clears_the_recipient_before_a_later_background_turn()
    {
        await using var model = Provider(Wait("helper"), [Output("Unrelated")]);
        await using var f = await ExternalChannelFixture.CreateAsync(provider: model.BaseUri);
        var helper = await f.Manager.CreateNamedAsync("main", "helper", null, null, parentSessionId: f.Owner.Id);
        var results = new List<SessionAlert>();
        f.Manager.Alert += (_, alert) => results.Add(alert);
        await Turn(f.Owner, User());
        Assert.NotNull(SessionWait.Current(f.Owner.Entry.Snapshot().Meta));
        await f.Owner.Registry.Control.StopAsync(f.Owner.Id);
        await Turn(f.Owner, Report(helper.Id));
        Assert.Empty(results);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task An_unanswered_question_only_wins_in_its_own_batch(bool sameBatch)
    {
        await using var model = Provider([Output("Here is the answer")], [Output("Report received")]);
        await using var f = await ExternalChannelFixture.CreateAsync(provider: model.BaseUri);
        using var secrets = new InstanceSecrets(f.Data);
        var store = new WebPushStore(new FileStateDocuments(f.Data).Open(StateDocumentName.WebPush), secrets);
        var gateway = new WebPushTests.Gateway();
        using var sender = new WebPushSender(null, EgressPolicy.Unguarded, gateway);
        using var access = new WebUiAccess(new SessionRuntime(f.Manager), new AccessConfiguration(new()));
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var push = new WebPush(store, sender, "instance", null, default) { Delay = (_, _) => release.Task };
        await WebPushTests.Call(push, "subscribe", WebPushTests.Subscription(store.Prepare()));
        if (sameBatch) push.Connect(access);
        await f.Manager.AskUserAsync(f.Owner, new()
        {
            ["afterAsk"] = "continue", ["questions"] = new JsonArray(new JsonObject { ["question"] = "Any preferences?" }),
        }, null);
        if (!sameBatch) push.Connect(access);
        await Turn(f.Owner, User());
        await Turn(f.Owner, Report("helper"));
        Assert.Single(SessionQuestions.Open(f.Owner.Entry.Snapshot().Meta));
        var deviceId = Assert.Single(store.Read()!["devices"]!.AsObject()).Key;
        async Task<bool> Covered(bool question = false)
        {
            var response = (IValueHttpResult)await WebPushTests.Call(push, "covered", new()
            {
                ["id"] = deviceId, ["session"] = f.Owner.Id, ["kind"] = question ? "question" : "result",
                ["result"] = question ? null : f.Owner.Metadata().LastResultAt?.ToString(),
            });
            return (bool)((JsonObject)response.Value!)["covered"]!;
        }
        release.SetResult();
        await gateway.Received.Task.WaitAsync(TimeSpan.FromSeconds(15));
        var device = Assert.Single(store.Read()!["devices"]!.AsObject()).Value!;
        var target = Assert.Single(device["targets"]!.AsObject());
        Assert.Equal(sameBatch ? "question" : "result", (string?)target.Value!["kind"]);
        Assert.Single(target.Value["events"]!.AsArray());
        var open = (IValueHttpResult)await WebPushTests.Call(push, "resolve", new() { ["target"] = target.Key });
        Assert.Equal(f.Owner.Id, (string?)((JsonObject)open.Value!)["session"]);
        Assert.Single(gateway.Bodies);
        Assert.True(await Covered());
        Assert.True(await Covered(question: true));
        gateway.Status = System.Net.HttpStatusCode.ServiceUnavailable;
        await WebPushTests.Call(push, "test", new() { ["id"] = deviceId });
        Assert.False(await Covered());
        Assert.False(await Covered(question: true));
    }
}
