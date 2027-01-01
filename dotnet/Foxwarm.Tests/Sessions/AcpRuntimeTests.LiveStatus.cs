using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AcpRuntimeTests
{
    [Fact]
    public async Task A_silent_agent_reports_how_long_ago_its_last_update_or_record_was()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var manager = f.Main.Manager;
        async Task<JsonObject> Generating() =>
            (await manager.ObserveAsync(f.Owner, "session", new JsonObject { ["sessionId"] = f.Owner.Id }))["runtime"]!["generating"]!.AsObject();
        async Task<string> View() =>
            SessionWait.Text((await manager.ObserveAsync(f.Owner, "view_session", new JsonObject { ["sessionId"] = f.Owner.Id }))["output"])!;
        async Task<JsonObject> Until(Func<JsonObject, bool> done)
        {
            for (var attempt = 0; attempt < 400; attempt++)
            {
                var value = await Generating();
                if (done(value))
                    return value;
                await Task.Delay(25);
            }
            throw new TimeoutException();
        }
        await f.RunAsync(
            "hello",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                var opening = await Until(value => SessionWait.Text(value["phase"]) == "waiting");
                Assert.False(opening.ContainsKey("lastOutputSeconds"));

                await peer.ChunkAsync("s", "Looking");
                await Until(value => SessionWait.Text(value["phase"]) == "text");
                Assert.Contains("[in progress, not yet saved to history] model:\nLooking", await View());

                // The tool call commits the text: nothing is being written, but the run isn't new.
                await peer.ToolCallAsync("s", "c1", "mcp_foxwarm_ctl", "pending");
                await InboundMcpFixture.CallAsync(mcp, "ctl", new JsonObject { ["command"] = "session status" });
                await Task.Delay(2100);
                var silent = await Generating();
                Assert.Equal("waiting", SessionWait.Text(silent["phase"]));
                Assert.Equal(7, SessionWait.Number(silent["characters"]!["text"]));
                Assert.InRange(SessionWait.Number(silent["lastOutputSeconds"])!.Value, 2, 20);
                Assert.True(SessionWait.Number(silent["seconds"]) >= SessionWait.Number(silent["lastOutputSeconds"]));
                var page = await View();
                Assert.DoesNotContain("in progress, not yet saved", page);
                Assert.Matches(@"generating \(\d+s\): waiting, 7 text characters, last output \d+s ago", page);

                // An update without text counts as well.
                await peer.ToolCallAsync("s", "c1", "mcp_foxwarm_ctl", "completed", update: true);
                await Until(value => SessionWait.Number(value["lastOutputSeconds"]) <= 1);
                await peer.ChunkAsync("s", "Done.");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Null(f.Owner.Live().Generation);
    }
}
