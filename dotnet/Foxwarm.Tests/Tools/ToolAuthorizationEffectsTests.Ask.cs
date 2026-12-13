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
