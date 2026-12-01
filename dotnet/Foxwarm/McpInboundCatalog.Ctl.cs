using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm;

// `ctl` for external MCP clients: the same command grammar as the model's ctl, restricted to
// commands with external ingress. Each command is written as the call of the existing wrapper
// that owns it, so validation, the external principal, policy, ownership, budgets and activity
// records are the wrappers' own.
internal sealed partial class McpInboundCatalog
{
    private const string Ingress = "external";

    private async Task<JsonObject> CtlAsync(
        McpExternalContext context,
        JsonObject args,
        CancellationToken token
    )
    {
        Keys(args, "command", "values");
        var visible = new Func<CtlCommand, bool>(command => CtlVisible(context, command));
        switch (CtlParser.Parse(args, Ingress))
        {
            case CtlHelpRequest request:
                return CtlHelp.Render(request, visible, Ingress) is { } help
                    ? Result(JsonValue.Create(help))
                    : Error(CtlHelp.Error(CtlHelp.Unknown(request, Ingress), visible, Ingress));
            case CtlError error:
                return Error(CtlHelp.Error(error, visible, Ingress));
            case CtlSearch search:
                return await DiscoverAsync(context, search.Args, token, commands: true);
            case CtlToolHelp toolHelp:
            {
                if (CtlParser.DescribeCall(toolHelp.Descriptor) is not { } target)
                    return Error(CtlHelp.Error(new CtlError("Invalid tool ID.", toolHelp.Command), visible, Ingress));
                if (target.Source == "node" && target.Node is null or "current")
                    return Error("Give the Node with --node-id or in the tool ID.");
                if (target.Source == "mcp" && string.IsNullOrEmpty(target.Server))
                    return Error("Give the MCP server with --server or in the tool ID.");
                return await ToolHelpAsync(context, target, token);
            }
            case CtlSkillHelp skillHelp:
            {
                var policy = await manager.Authorization.LoadAsync(token);
                var grant = RequireExternalSkillGrant(context, policy, skillHelp.Args);
                var agent = manager.GrantAgent(policy, grant.Id)!;
                var entry = await manager.SkillCatalog.ReadGrantedEntryAsync(
                    grant.Skill,
                    agent,
                    token
                );
                var request = new CtlHelpRequest(skillHelp.Command.Noun, skillHelp.Command.Verb);
                var skillUsage =
                    CtlHelp.Render(request, visible, Ingress) ?? skillHelp.Command.Summary;
                return Result(
                    JsonValue.Create(
                        CtlHelp.Skill(skillUsage, entry.Info, entry.Run!, granted: true)
                    )
                );
            }
            case CtlCall call:
                if (CtlParser.DescribeCall(call.Descriptor) is not { } described)
                    return Error(CtlHelp.Error(new CtlError("Invalid tool ID.", call.Command), visible, Ingress));
                var scope = described.Source switch
                {
                    "mcp" => described.Server,
                    "node" => described.Node is "current" ? null : described.Node,
                    _ => null,
                };
                if (described.Source != "builtin" && scope is null)
                    return Error(
                        described.Source == "node"
                            ? "Give the Node with --node-id or in the tool ID."
                            : "Give the MCP server with --server or in the tool ID."
                    );
                return await CallTargetAsync(
                    context,
                    described.Source,
                    scope,
                    described.Name,
                    described.Args,
                    token
                );
            case CtlLocal { Local: "exec-result" } local:
                return await CallAsync(context, "foxwarm_exec_result", local.Args, token);
            case CtlTarget target:
                var mapped = (JsonObject)target.Args.DeepClone();
                switch (target.Command.Path)
                {
                    case "session list":
                        return await CallAsync(context, "foxwarm_session", mapped, token);
                    case "session view":
                        mapped["action"] = "read";
                        return await CallAsync(context, "foxwarm_session", mapped, token);
                    case "session send":
                        mapped["action"] = "send";
                        return await CallAsync(context, "foxwarm_session", mapped, token);
                    case "node list" or "node status" or "node select":
                        return await CallAsync(context, "foxwarm_node", mapped, token);
                    case "skill run" or "script continue" or "script get":
                    case "node pending" or "node approve":
                        return await CallTargetAsync(context, "builtin", null, target.Name, mapped, token);
                }
                break;
        }
        return Error("Command is not available.");
    }

    private async Task<JsonObject> CallTargetAsync(
        McpExternalContext context,
        string source,
        string? scope,
        string name,
        JsonObject args,
        CancellationToken token
    )
    {
        try
        {
            context.Require();
            var result = await CallRecordedAsync(context, source, scope, name, args, token);
            context.Require();
            return result;
        }
        catch (McpInboundSafeException error)
        {
            return Error(error.Message);
        }
    }

    // Help lists a command unless external policy definitely denies its capability; the tool
    // commands are filtered by discovery itself.
    private bool CtlVisible(McpExternalContext context, CtlCommand command) =>
        command.Source != "builtin"
        || (
            ExternalSkillRun(command.Name!)
                ? ExternalSkillRunVisible(context, manager.Authorization.Load())
                : authorization.Visible(
                    context,
                    authorization.Request(
                        context,
                        "builtin",
                        command.Name!,
                        command.Fixed is { } fixedArgs
                            ? (JsonObject)fixedArgs.DeepClone()
                            : new JsonObject()
                    )
                )
        );
}
