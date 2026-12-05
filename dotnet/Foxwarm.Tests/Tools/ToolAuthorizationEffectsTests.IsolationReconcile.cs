using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// R2 startup reconciliation of already migrated Agents with the legacy fence that older
// releases still write, and startup with an unreadable layer elsewhere.
public sealed partial class ToolAuthorizationEffectsTests
{
    private static string AgentsPath(string root) =>
        Path.Combine(root, "data", "state", "agents.json");

    private static async Task<(bool MasterExec, bool BoundExec, bool OtherExec)> NodeExecAuthority(
        SessionManager manager,
        string root
    )
    {
        var owner = await manager.RequiredAsync("opaque");
        var execution = Executor(manager, owner, root);
        await using var mcp = execution.Mcp;
        async Task<bool> Exec(string node) =>
            await Permits(manager, owner, execution.Files, "node", "exec", """{"command":"id"}""", node);
        return (await Exec("master"), await Exec("bound-node"), await Exec("node-two"));
    }

    private static JsonObject SingleEntry(SessionManager manager) =>
        manager.StartupIsolationMigration!["agents"]!.AsArray().Single()!.AsObject();
}
