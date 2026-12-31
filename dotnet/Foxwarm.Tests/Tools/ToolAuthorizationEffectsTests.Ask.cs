using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class ToolAuthorizationEffectsTests
{

    private static ResolvedTool Exec(string command) =>
        new("exec", "node", "exec", new JsonObject { ["command"] = command });

    private static async Task<JsonObject> PendingApprovalAsync(SessionOwner owner)
    {
        for (var attempt = 0; attempt < 400; attempt++)
        {
            var pending = owner.Entry.WithState(state =>
                SessionApprovals.Pending(state.Meta).FirstOrDefault()?.DeepClone() as JsonObject
            );
            if (pending is not null)
                return pending;
            await Task.Delay(25);
        }
        throw new TimeoutException("No pending approval appeared.");
    }

    [Theory]
    [InlineData("return []", "Current rule count: 0")]
    [InlineData("return 123", "Current rules: unavailable")]
    public async Task Replacement_approval_distinguishes_empty_and_unreadable_script_layers(
        string script, string expected
    )
    {
        using var temp = new TempDirectory();
        await Seed(temp.Path, new JsonObject { ["rules"] = new JsonObject { ["script"] = script } });
        await using var manager = Manager(temp.Path);
        await manager.LoadAsync();
        var owner = await manager.RequiredAsync("foreign");
        var execution = Executor(manager, owner, temp.Path);
        await using var mcp = execution.Mcp;
        await Policy(manager, "version: 1\nrules:\n- {tool: set_config, action: ask}\n");
        var call = Call(execution.Tools, "set_agent_rules", new() { ["agentName"] = "alpha", ["rules"] = new JsonArray() });
        var pending = await PendingApprovalAsync(owner);
        Assert.Contains(expected, (string?)pending["summary"]);
        await Approve(manager, owner, (string)pending["id"]!);
        Assert.Null(Error(await call));
    }

    private static int ApprovalCount(SessionOwner owner) =>
        owner.Entry.WithState(state => SessionApprovals.Records(state.Meta).Length);

    private static Task Approve(SessionManager manager, SessionOwner owner, string id) =>
        manager.DecideToolApprovalAsync(
            owner,
            id,
            true,
            null,
            new JsonObject { ["kind"] = "administrator" }
        );
}
