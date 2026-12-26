using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

internal sealed partial class SessionToolExecutor
{
    // Run the Agent creation as a separate invocation with its own approval scope. Then the
    // original invocation dispatches an ordinary cross-Agent child, with a concrete target for
    // both version-1 argument rules and operation rules (including the Agent's default Node).
    private async Task<JsonNode?> CreateChildWithAgentAsync(
        JsonObject call,
        JsonObject args,
        CancellationToken token,
        Activity? span,
        ToolApprovalScope scope
    )
    {
        if (args.ContainsKey("agentName") || args.ContainsKey("fork"))
            throw new InvalidDataException("newAgent cannot be combined with agentName or fork.");
        if (args["newAgent"] is not JsonObject settings)
            throw new InvalidDataException("newAgent must be an object.");
        ToolRegistry.Keys(settings, ["name", "displayName", "description", "rules", "rulesFrom",
            "inherit", "inheritMemory", "copySkills", "defaultNode", "defaultCwd"]);
        var suffix = SessionWait.Text(args["suffix"]) ?? "";
        AgentCatalog.ValidateName(suffix);
        var stem = settings.ContainsKey("name") ? SessionWait.Text(settings["name"]) ?? "" : suffix;
        AgentCatalog.ValidateName(stem);
        AgentCatalog.ValidateNewName(stem);
        var catalog = sessions.AgentCatalog;
        var metadata = catalog.MetadataSnapshot();
        var name = stem;
        for (var serial = 2; catalog.Exists(name) || metadata.ContainsKey(name) || catalog.DirectoryReserved(name); serial++)
        {
            var tail = "_" + serial.ToString(System.Globalization.CultureInfo.InvariantCulture);
            name = stem[..Math.Min(stem.Length, AgentCatalog.MaxNewNameLength - tail.Length)] + tail;
        }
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

        var child = (JsonObject)args.DeepClone();
        child.Remove("newAgent");
        child["agentName"] = name;
        var request = new JsonObject
        {
            ["id"] = call["id"]?.DeepClone(), ["name"] = "create_child_session", ["args"] = child,
        };
        JsonObject result;
        try
        {
            result = (await ExecuteCoreAsync(request, token, span, scope))!.AsObject();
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
