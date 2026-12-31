using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

internal static partial class OperationDeclarations
{
    // Null arguments ask about the declaration: a mixed tool advertises the control even
    // though a particular read-only action needs no confirmation.
    internal static bool NeedsConfirmation(string name, JsonObject? args)
    {
        if (name == "ctl" && args is not null)
        {
            // Help, discovery and syntax errors have no effect. A command uses its target's
            // action, including one supplied through a bound value or tool descriptor.
            return CtlParser.Describe(args) is { } target
                && NeedsConfirmation(Find(target.Source, target.Name), target.Args);
        }
        return NeedsConfirmation(Find("builtin", name) ?? Find("node", name), args);
    }

    internal static bool NeedsConfirmation(OperationDeclaration? declaration, JsonObject? args)
    {
        if (declaration is null || declaration.FrontEnd is not null
            || declaration.Obligations.Any(o => o.Kind == ObligationKind.Nested))
            return true;
        var action = args is not null && declaration.HasActions
            ? SessionWait.Text(OperationPlan.Normalize(declaration, args)["action"])
            : null;
        return declaration.Branches.Any(branch =>
            (action is null || branch.Action is null || branch.Action == action)
            && HasEffect(declaration.Capability, branch));
    }

    private static bool HasEffect(string capability, ActionBranch branch) => capability switch
    {
        // Owner-local effects and writes performed by sub-requests of an otherwise read-only op.
        "builtin:cancel_toolscript_run" or "builtin:cancel_transfer" or "builtin:exec_stop"
            or "builtin:submit_compact_plan" or "builtin:fast_thread" or "builtin:review_session" => true,
        "builtin:artifact" => branch.Action != "get",
        "builtin:skill" => branch.Action == "copy",
        "builtin:proposals" => branch.Action is "accept" or "reject" or "proposeSkill",
        "builtin:list_timers" or "builtin:node_pair_list" or "node:port_list" or "node:port_list_published" => false,
        "builtin:mcp_notifications" => branch.Action != "status",
        _ => branch.Operations.Any(operation => operation.Op is not (
            "env.read" or "node.list" or "node.view" or "session.list" or "session.view"
            or "history.read" or "history.search" or "agent.list" or "agent.view"
            or "task.list" or "task.read" or "config.read" or "secret.list"
            or "connection.list" or "mcp.list")),
    };
}