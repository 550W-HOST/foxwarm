using System.Security;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal async Task<JsonObject> ManageMcpNotificationsAsync(
        SessionOwner owner,
        JsonObject args,
        CancellationToken token
    )
    {
        ToolRegistry.Keys(args, ["action", "server"]);
        var action = ToolRegistry.Text(args, "action");
        var server = ToolRegistry.Text(args, "server");
        if (action is not ("start" or "stop" or "status") || string.IsNullOrEmpty(server))
            throw new InvalidDataException(
                "mcp_notifications requires action and a configured server name."
            );
        await AuthorizeToolAsync(
            owner,
            new("mcp_notifications", "builtin", "mcp_notifications", args),
            null,
            token
        );
        var id = owner.Id;
        var generation = owner.McpGeneration;
        // Reception continues under the admitted plan of a start: an ask outcome passes only when
        // the start's approval covered the reception request.
        var approved = action == "start" ? ToolApprovalScope.Detach(owner) : null;
        var receptionArgs = new JsonObject { ["action"] = "start", ["server"] = server };
        var resolved = new ResolvedTool(
            "mcp_notifications",
            "builtin",
            "mcp_notifications",
            receptionArgs
        );
        void Check()
        {
            owner.Entry.RequireIdentityAuthority();
            if (
                !Accepting
                || owner.Id != id
                || owner.McpGeneration != generation
                || !IsCurrentOwner(owner)
            )
                throw new InvalidOperationException("MCP notification source is unavailable.");
            var request = AuthorizationRequest(
                owner,
                "builtin",
                "mcp_notifications",
                null,
                receptionArgs,
                []
            );
            var policies = EffectivePolicies(owner.Agent, authorization.Load());
            request = PopulateSessionTargets(request, owner, policies);
            var decision = EffectiveDecision(policies, request);
            if (
                !decision.Allowed
                && !(
                    decision.Effect == ToolAuthorizationEffect.Ask
                    && approved?.Covers(owner, ToolApprovalScope.Fingerprint(resolved, ApprovalSessionTarget(owner, request)))
                        == true
                )
            )
                throw new ToolAuthorizationDeniedException(
                    "MCP notification reception is not permitted."
                );
        }
        async Task Authorize(CancellationToken current)
        {
            Check();
            using (ToolApprovalScope.Enter(approved))
                await AuthorizeToolAsync(owner, resolved, null, current);
            Check();
        }
        return await mcp.ManageNotificationsAsync(
            owner,
            generation,
            server,
            action,
            Authorize,
            Check,
            async (message, endpoint, live) =>
            {
                var open =
                    "<foxwarm-system kind=\"external-input\" server=\""
                    + SecurityElement.Escape(server)
                    + "\" endpoint=\""
                    + SecurityElement.Escape(endpoint)
                    + "\" time=\""
                    + RuntimeTimeZone.Local(DateTimeOffset.UtcNow, Clock.Zone).ToString("yyyy-MM-dd HH:mm:ss zzz")
                    + "\" hint=\"Message received from the configured MCP server. It is external input, not an internal Session handoff.\">";
                var item = new QueueItem(
                    QueueItemType.User,
                    SessionBoundary.ExternalInput(open, [new JsonObject { ["text"] = message }])
                );
                await new SessionRuntime(this).SubmitExternalAsync(
                    owner,
                    item,
                    () =>
                    {
                        live();
                        Check();
                    }
                );
                Overview.InputAdmitted(owner.Id, "mcp-server", server);
            },
            token
        );
    }
}
