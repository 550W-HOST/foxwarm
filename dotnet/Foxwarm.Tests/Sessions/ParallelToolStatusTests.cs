using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// What a parallel batch shows before its results commit together: how each call ended, and a
// status that names a call that still runs.
public sealed class ParallelToolStatusTests
{
    private static JsonObject Exec(string id, string command) =>
        ActivityIndexTests.Call(id, "exec", new JsonObject { ["summary"] = id, ["command"] = command, ["timeout"] = 30 });

    [Fact]
    public async Task Each_call_reports_its_end_and_the_status_moves_to_a_running_call()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = f.Owner;
        var ends = new List<(string Id, JsonObject Outcome, bool Committed)>();
        var states = new List<JsonObject>();
        JsonObject? receipt = null;
        owner.Changed += change =>
        {
            lock (states)
            {
                if (change.Kind == SessionEventKind.ModelStream && SessionWait.Text(change.Data?["status"]) == "finished")
                    ends.Add((SessionWait.Text(change.Data!["callId"])!, change.Data["outcome"]!.DeepClone().AsObject(), receipt is not null));
                if (change.Kind == SessionEventKind.MessageCommitted && change.Data?["parts"]?[0]?["functionResponse"] is not null)
                    receipt = change.Data.DeepClone().AsObject();
                if (change.Kind == SessionEventKind.StateChanged)
                    states.Add(owner.RuntimeSnapshot());
            }
        };
        var host = new LocalSessionTurnHost(
            owner.Entry,
            owner.Registry.Store,
            new RequestChatService(
                new ActivityIndexTests.ScriptedChat([Exec("tests", "sleep 2"), Exec("fails", "sleep 1; exit 3"), Exec("count", "true")]),
                owner
            ),
            owner.Registry.HostFor(owner.Id).RuntimeTools
        );
        Assert.True(await host.TryClaimBusyAsync());
        await host.ChatAsync("turn");
        await host.ReleaseBusyAsync();

        lock (states)
        {
            Assert.Equal(["count", "fails", "tests"], ends.Select(end => end.Id));
            Assert.All(ends, end =>
            {
                Assert.False(end.Committed);
                // A command that ends with another exit code did run: the call itself succeeded.
                Assert.Null(end.Outcome["failed"]);
                Assert.Equal("completed", SessionWait.Text(end.Outcome["exec"]!["state"]));
                Assert.NotNull(SessionWait.Number(end.Outcome["executionTiming"]!["durationMs"]));
            });
            Assert.Equal(3, SessionWait.Number(ends[1].Outcome["exec"]!["exitCode"]));
            // Results still commit once, in call order.
            Assert.Equal(["tests", "fails", "count"], receipt!["parts"]!.AsArray().Select(part => SessionWait.Text(part!["functionResponse"]!["tool_use_id"])));

            var shown = states
                .Select(state => (Text: SessionWait.Text(state["activity"]?["tool"]), Tool: SessionWait.Text(state["tool"]?["id"]), More: SessionWait.Number(state["moreRunning"])))
                .Where(state => state.Text is not null)
                .ToArray();
            Assert.Contains(("fails", "fails", 1d), shown);
            Assert.Contains(("tests", "tests", null), shown);
            // The last shown text stays once the batch has ended.
            Assert.Equal("tests", shown[^1].Text);
            Assert.Null(shown[^1].More);
        }
        var stored = receipt!["parts"]![1]!["functionResponse"]!;
        Assert.Equal(3, SessionWait.Number(stored["__meta"]!["exec"]!["exitCode"]));
        // The display facts stay beside the response the model reads.
        Assert.Equal(["output"], stored["response"]!.AsObject().Select(field => field.Key));
        var wire = ConcreteRequestHistory.Prepare([receipt], "model").Single();
        Assert.DoesNotContain("exitCode", wire.ToJsonString());
    }

    [Fact]
    public void A_running_call_without_a_summary_keeps_the_text_before_it()
    {
        LiveActivityItem[] items = [new(false, "Run tests", "a"), new(false, null, "b"), new(false, "Count lines", "c")];
        var segment = new LiveActivitySegment(items, null);
        var kept = SessionLiveActivity.Select(segment, [], null, "b", running: true)!;
        Assert.Equal("Run tests", kept.Tool);
        Assert.Equal("a", kept.CallId);
        // After the batch: the call shown last, then whatever is newer.
        Assert.Equal("Run tests", SessionLiveActivity.Select(segment, [], null, "a", running: false)!.Tool);
        Assert.Equal("Next", SessionLiveActivity.Select(segment, [new(false, "Next", null)], 1, "a", running: false)!.Tool);
        Assert.Equal("Count lines", SessionLiveActivity.Select(segment, [], null, null, running: false)!.Tool);
    }
}
