using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// A pending approval is decided under the approval requirements in effect when the decision
// arrives: a policy change while it waits can narrow who may approve.
public sealed partial class ToolAuthorizationEffectsTests
{

    private static string ScriptAsk(string approvers) =>
        $"version: 1\ndefaultAction: allow\nrules:\n- id: confirm-scripts\n  action: ask\n  tool: {{source: builtin, name: run_script}}\n  approval: {{approvers: [{approvers}]}}\n";

    private static JsonObject Identity(string id) => new() { ["kind"] = "identity", ["id"] = id };

    [Fact]
    [Trait("Backend", "neutral")]
    public async Task A_ceiling_ask_that_starts_to_apply_narrows_the_approvers_of_a_pending_approval()
    {
        await using var fixture = await MainToolScriptTests.Fixture.Create();
        var manager = fixture.Manager;
        var owner = fixture.Owner;
        await File.WriteAllTextAsync(Path.Combine(fixture.Work, "job.py"), "return 'ran'");
        await Policy(manager, ScriptAsk("dev"));
        var source = new CeilingSource(null);
        manager.Authorization.CeilingSource = source;
        manager.Authorization.Invalidate();
        var script = fixture.Call("run_script", Obj("""{"filePath":"job.py"}"""));
        var pending = await PendingApprovalAsync(owner);
        var id = SessionWait.Text(pending["id"])!;
        Assert.Equal(["dev"], ApprovalStagingSupport.Approvers(pending));

        source.Text = "version: 1\nrules:\n- id: operator-scripts\n  action: ask\n  tool: {source: builtin, name: run_script}\n  approval: {approvers: [ops]}\n";
        manager.Authorization.OperatorCeilingChanged();
        // No identity is admitted by both asks now; the tenant administrator still decides.
        await Assert.ThrowsAsync<ToolApprovalNotAllowedException>(() =>
            manager.DecideToolApprovalAsync(owner, id, true, null, Identity("dev"))
        );
        await Assert.ThrowsAsync<ToolApprovalNotAllowedException>(() =>
            manager.DecideToolApprovalAsync(owner, id, true, null, Identity("ops"))
        );
        await ApprovalStagingSupport.Approve(manager, owner, pending);
        Assert.Null(Error(await script.WaitAsync(TimeSpan.FromSeconds(30))));
    }
}
