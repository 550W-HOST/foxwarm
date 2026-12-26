using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

internal sealed partial class SessionToolExecutor
{
    // Screen denials and invalid child inputs before creating anything. Each effect still
    // dispatches through its own full approval gate and repeats its live checks.
    private async Task<JsonNode?> CreateChildWithAgentAsync(
        JsonObject call,
        ResolvedTool resolved,
        CancellationToken token,
        Activity? span,
        ToolApprovalScope scope
    )
    {
        var args = resolved.Args;
        var assessment = await sessions.AssessToolAsync(hosted, resolved, Files, token);
        if (assessment.Denied is not null)
        {
            sessions.Overview.ToolDenied(hosted.Id, resolved, assessment);
            throw SessionManager.Denial(hosted, resolved, assessment);
        }
        await sessions.ValidateNewAgentChildAsync(hosted, args);
        if (args["newAgent"] is not JsonObject settings)
            throw new InvalidDataException("newAgent must be an object.");
        ToolRegistry.Keys(settings, ["name", "displayName", "description", "rules", "rulesFrom",
            "inherit", "inheritMemory", "copySkills", "defaultNode", "defaultCwd"]);
        var name = sessions.AgentCatalog.NewChildAgentName(args);
        var create = (JsonObject)settings.DeepClone();
        create.Remove("name");
        create["agentName"] = name;
        create["temporary"] = true;
        create["createMainSession"] = false;
        var agent = await ExecuteAsync(new JsonObject
        {
            ["id"] = call["id"]?.DeepClone(), ["name"] = "create_agent", ["args"] = create,
        }, token);
        if (agent is not JsonObject receipt || receipt["error"] is not null)
            return agent;

        scope.CreatedChildAgent = name;
        JsonObject result;
        try
        {
            result = (await ExecuteCoreAsync(call, token, span, scope))!.AsObject();
        }
        catch (Exception error) when (error is ToolAuthorizationDeniedException or InvalidDataException or InvalidOperationException or IOException)
        {
            result = error is ToolAuthorizationDeniedException denied ? denied.ToolError() : ToolFailure.Result(error.Message);
        }
        result["agentName"] = name;
        var created = SessionWait.Text(receipt["output"]);
        if (result["error"] is not null)
        {
            var status = result["sessionId"] is null ? "Child Session creation failed" : "Child Session creation committed with an error";
            result["error"] = $"{created} {status}: {result["error"]}";
        }
        else
            result["output"] = $"{created}\n{result["output"]}";
        return result;
    }
}
