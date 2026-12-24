using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// A turn held for a tool approval counts as waiting, not running, and its recorded wait stays
// apart from the call's own time.
public sealed class ApprovalWaitingStateTests
{
    [Fact]
    public async Task A_held_turn_is_waiting_in_every_count_and_its_wait_is_recorded_apart()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = f.Owner;
        var view = new SessionListQueries(new SessionRuntime(f.Manager));
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes("version: 1\nrules:\n- {id: confirm, tool: {source: node, name: exec}, action: ask}\n"),
            CancellationToken.None
        );
        var host = new LocalSessionTurnHost(
            owner.Entry,
            owner.Registry.Store,
            new RequestChatService(
                new ActivityIndexTests.ScriptedChat([ActivityIndexTests.Call("held", "exec", new JsonObject { ["summary"] = "Synthetic check", ["command"] = "true" })]),
                owner
            ),
            owner.Registry.HostFor(owner.Id).RuntimeTools
        );
        Assert.True(await host.TryClaimBusyAsync());
        var turn = host.ChatAsync("turn");
        JsonObject? pending = null;
        for (var attempt = 0; attempt < 400 && pending is null; attempt++)
        {
            await Task.Delay(25);
            pending = owner.Entry.WithState(state => SessionApprovals.Pending(state.Meta).FirstOrDefault()?.DeepClone() as JsonObject);
            if (!SessionCatalog.Flag(owner.RuntimeSnapshot()["awaitingApproval"]))
                pending = null;
        }
        Assert.NotNull(pending);

        var held = owner.RuntimeSnapshot();
        Assert.True(SessionCatalog.Flag(held["busy"]));
        var wait = Assert.Single(held["approvalWaits"]!.AsArray())!;
        Assert.Null(wait["end"]);
        Assert.Equal(0, SessionWait.Number((await view.GlobalSummaryAsync())["busy"]));
        Assert.True(SessionCatalog.Flag(view.Projection(owner.Id)!["runtimeState"]!["awaitingApproval"]));

        await Task.Delay(1500);
        await f.Manager.DecideToolApprovalAsync(owner, SessionWait.Text(pending["id"])!, true, null, new JsonObject { ["kind"] = "administrator" });
        await turn.WaitAsync(TimeSpan.FromSeconds(30));
        var after = owner.RuntimeSnapshot();
        Assert.False(after.ContainsKey("awaitingApproval"));
        wait = Assert.Single(after["approvalWaits"]!.AsArray())!;
        Assert.True(SessionWait.Number(wait["end"]) >= SessionWait.Number(wait["start"]) + 1400);
        Assert.Equal(1, SessionWait.Number((await view.GlobalSummaryAsync())["busy"]));
        await host.ReleaseBusyAsync();
        Assert.False(owner.RuntimeSnapshot().ContainsKey("approvalWaits"));

        var page = new SessionSequenceProjection(new SessionRuntime(f.Manager), f.Manager.Storage.Archive).BuildPage(new(), null);
        var call = page["events"]!.AsArray().Single(item => SessionWait.Text(item!["kind"]) == "tool")!;
        var start = SessionWait.Number(call["approval"]!["start"]);
        var end = SessionWait.Number(call["approval"]!["end"]);
        Assert.True(end >= start + 1400);
        // The call's own time may include the moment of preparation before it asked, never the wait.
        Assert.True(SessionWait.Number(call["start"]) > start + 700);
    }
}
