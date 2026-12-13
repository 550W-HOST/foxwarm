using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class ToolAuthorizationEffectsTests
{

    private static (
        SessionToolExecutor Tools,
        WorkspaceTools Files,
        Foxwarm.McpClient Mcp,
        ToolRegistry Registry
    ) TimerExecutor(
        SessionManager manager,
        SessionOwner owner,
        string root,
        IEnumerable<JsonNode?>? extra = null
    )
    {
        var execution = Executor(manager, owner, root, extra);
        foreach (var definition in TimerToolDefinitions.Definitions().OfType<JsonObject>())
        {
            var name = definition["name"]!.GetValue<string>();
            execution.Registry.Register(
                definition,
                "builtin",
                false,
                (caller, args, token) =>
                    manager.ExecuteTimerToolAsync(caller.Hosted, name, args, token)
            );
        }
        return execution;
    }

    private static JsonObject FreshTimer(string? agent = null, string? owner = null)
    {
        var args = Obj("""{"afterSeconds":3600,"message":"scheduled work","newSession":true}""");
        if (agent is not null)
            args["agentName"] = agent;
        if (owner is not null)
            args["sessionId"] = owner;
        return args;
    }
}
