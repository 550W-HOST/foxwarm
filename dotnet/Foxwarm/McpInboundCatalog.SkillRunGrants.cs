using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;

namespace Foxwarm;

internal sealed partial class McpInboundCatalog
{
    private static bool ExternalSkillRun(string name) =>
        name is "run_skill" or "continue_script" or "get_toolscript_run";

    // These commands map one-to-one to external builtins. Keep their narrower parameter
    // sets, required flags and descriptions in one place. The internal tools keep their own
    // shapes; e.g. a granted question accepts a JSON answer and has no slice timeout.
    private static JsonObject ExternalSkillDefinition(string name, JsonObject definition)
    {
        var command = CtlRegistry.ForTarget("builtin", name, Ingress).Single();
        var properties = new JsonObject();
        var required = new JsonArray();
        foreach (var parameter in command.Parameters)
        {
            var schema =
                parameter.Type == "json"
                    ? new JsonObject()
                    : definition["parameters"]!["properties"]![parameter.Arg]!
                        .DeepClone()
                        .AsObject();
            schema["description"] = parameter.Help;
            properties[parameter.Arg] = schema;
            if (parameter.Required)
                required.Add((JsonNode?)parameter.Arg);
        }
        return new JsonObject
        {
            ["name"] = name,
            ["description"] = command.Summary,
            ["inputSchema"] = new JsonObject
            {
                ["type"] = "object",
                ["additionalProperties"] = false,
                ["properties"] = properties,
                ["required"] = required,
            },
        };
    }

    private SkillRunGrant RequireExternalSkillGrant(
        McpExternalContext context,
        ToolAuthorizationPolicy policy,
        JsonObject args
    )
    {
        context.Require();
        SkillRunGrant grant;
        try
        {
            grant = manager.RequireSkillRunGrant(policy, SkillRunRequester.For(context), args);
        }
        catch (ToolAuthorizationDeniedException error)
        {
            throw new McpInboundSafeException(error.Message);
        }
        var request = authorization.Request(context, "builtin", "run_skill", args);
        var resolved = new ResolvedTool("run_skill", "builtin", "run_skill", args);
        request = request with
        {
            Operations = OperationPlan.AuthorizationOperations(
                resolved,
                request,
                new("master") { SkillGrantAgent = id => manager.GrantAgent(policy, id) }
            ),
        };
        authorization.Require(context, request, policy);
        return grant;
    }

    private async Task<JsonObject> CallExternalSkillRunAsync(
        McpExternalContext context,
        string name,
        JsonObject args,
        CancellationToken token,
        Action<string, string> recordGrant
    )
    {
        var requester = SkillRunRequester.For(context);
        using var wait = CancellationTokenSource.CreateLinkedTokenSource(
            token,
            context.Lifetime.Token
        );
        var lifetime = context.Lifetime.Token;
        var detach = new ToolScriptDetach
        {
            Finished = async (outcome, _) =>
            {
                if (
                    !context.Available
                    || context.ReplyChannel is not { } channel
                    || SessionWait.Text(outcome["runId"]) is not { } id
                )
                    return;
                try
                {
                    await channel.NotifyAsync(
                        $"Granted skill run `{id}` settled. Use `ctl script get {id}` to retrieve its status or result.",
                        lifetime
                    );
                }
                catch (McpInboundSafeException)
                {
                    // The connection may have no notification receiver. Retrieval remains available.
                }
            },
        };
        if (name == "run_skill")
        {
            var policy = await manager.Authorization.LoadAsync(wait.Token);
            var grant = RequireExternalSkillGrant(context, policy, args);
            recordGrant(grant.Id, grant.RunAs);
            return await manager.StartGrantedSkillAsync(
                grant,
                requester,
                args,
                lifetime,
                context.Require,
                detach,
                wait.Token
            );
        }
        if (name == "get_toolscript_run")
            Keys(args, "runId");
        var runId = Text(args, "runId", true)!;
        var record = await manager.ToolScript.Store.ReadAsync(runId, wait.Token);
        if (record is null || !GrantedToolScript.MayAccess(record, requester))
            throw new McpInboundSafeException("Granted run is unavailable.");
        var metadata = record["skillRunGrant"]!;
        if (
            SessionWait.Text(metadata["grantId"]) is { } grantId
            && SessionWait.Text(record["ownerSessionId"]) is { } runAs
        )
            recordGrant(grantId, runAs);
        if (name == "get_toolscript_run")
            return GrantedToolScript.Project(record);
        var original = manager.GrantedSkillInvocation(record);
        var resumed = RequireExternalSkillGrant(
            context,
            await manager.Authorization.LoadAsync(wait.Token),
            original
        );
        return await manager.ContinueGrantedSkillAsync(
            record,
            resumed,
            requester,
            args,
            lifetime,
            context.Require,
            detach,
            wait.Token
        );
    }

    private bool ExternalSkillRunVisible(McpExternalContext context, ToolAuthorizationPolicy policy)
    {
        var requester = SkillRunRequester.For(context);
        foreach (var grant in policy.SkillRunGrants.Values)
        {
            if (!grant.Callers.Any(caller => caller.Matches(requester)))
                continue;
            var args = new JsonObject { ["skillName"] = grant.Skill, ["grant"] = grant.Id };
            // An argument-constrained rule can still permit a concrete call. Discovery does
            // not disclose the grant or its source; concrete help and calls check their facts.
            var request = authorization.Request(context, "builtin", "run_skill", args) with
            {
                Operations =
                [
                    new(
                        "skill.run_as",
                        new() { ["targetAgent"] = manager.GrantAgent(policy, grant.Id) },
                        new() { ["grant"] = grant.Id }
                    ),
                ],
            };
            if (manager.Authorization.GlobalLayers(policy).All(layer => ToolAuthorizationEvaluation.Visible(layer, request)))
                return true;
        }
        return false;
    }
}
