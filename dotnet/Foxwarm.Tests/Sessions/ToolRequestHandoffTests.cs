using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;
using Foxwarm.ToolScript;

namespace Foxwarm.Tests;

public sealed class ToolRequestHandoffTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Script_result_keeps_the_caption_and_only_a_continuing_batch_starts_a_request(
        bool wait
    )
    {
        if (!MontyWorker.IsSupported)
            return;
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = f.Owner;
        var runtime = new SessionRuntime(f.Manager);
        var script = ActivityIndexTests.Call(
            "script",
            "run_script",
            new JsonObject
            {
                ["summary"] = "Collect results",
                ["code"] = wait ? "return call_tool('wait', {'waitForInput': True})" : "return 42",
            }
        );
        var states = new List<JsonNode>();
        var finished = false;
        JsonNode? receipt = null;
        JsonObject? preparing = null;
        owner.Changed += change =>
        {
            if (
                change.Kind == SessionEventKind.ModelStream
                && SessionWait.Text(change.Data?["type"]) == "tool-call-state"
            )
                finished = SessionWait.Text(change.Data?["status"]) == "finished";
            if (!finished)
                return;
            if (change.Kind == SessionEventKind.StateChanged)
                states.Add(WebUiContract.Event(change, runtime)["session"]!["runtimeState"]!);
            if (change.Kind == SessionEventKind.MessageCommitted)
                receipt ??= change.Data?["parts"]?[0]?["functionResponse"];
        };
        var host = new LocalSessionTurnHost(
            owner.Entry,
            owner.Registry.Store,
            new RequestChatService(new ActivityIndexTests.ScriptedChat([script]), owner),
            owner.Registry.HostFor(owner.Id).RuntimeTools,
            beforeContinuation: (_, _, _) =>
            {
                preparing = owner.RuntimeSnapshot();
                // A blocking compaction during continuation temporarily owns presentation.
                var phase = owner.BeginCompactPhase();
                owner.EndCompactPhase(phase);
                return Task.CompletedTask;
            }
        );
        Assert.True(await host.TryClaimBusyAsync());
        await host.ChatAsync("turn");
        await host.ReleaseBusyAsync();

        // The invocation and its clock finish before the receipt is published. Observe every
        // WebUI frame here, including the ones a probe inside the next request would miss.
        Assert.NotNull(receipt?["executionTiming"]?["completedAt"]);
        Assert.Null(receipt["response"]?["error"]);
        var busy = states.Where(state => state["busy"]!.GetValue<bool>()).ToArray();
        Assert.NotEmpty(busy);
        Assert.All(
            busy,
            state =>
            {
                Assert.NotEqual("unknown", SessionWait.Text(state["active"]?["phase"]));
                Assert.Null(state["tool"]);
                Assert.Equal("Collect results", SessionWait.Text(state["activity"]?["tool"]));
            }
        );
        if (wait)
        {
            Assert.Null(preparing);
            Assert.DoesNotContain(
                busy,
                state => SessionWait.Text(state["state"]) == "requesting-model"
            );
        }
        else
        {
            Assert.Equal("normal-turn", SessionWait.Text(preparing?["active"]?["phase"]));
            Assert.Contains(busy, state => SessionWait.Text(state["active"]?["phase"]) == "compaction");
            Assert.Equal("normal-turn", SessionWait.Text(busy[^1]["active"]?["phase"]));
        }
        Assert.Equal(wait ? "waiting" : "idle", SessionWait.Text(states[^1]["state"]));
        Assert.Null(states[^1]["activity"]);
    }
}
