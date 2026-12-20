using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Hosted.Accounts;

internal sealed partial class TenantAccounts
{
    private SessionManager manager = null!;
    private readonly SemaphoreSlim provisioning = new(1);

    private async Task<IResult> SetTemplateAsync(HttpContext context)
    {
        if (await JsonNode.ParseAsync(context.Request.Body, cancellationToken: context.RequestAborted)
            is not JsonObject { Count: 1 } body || !body.ContainsKey("template"))
            throw new AccountError(400, "invalid_request");
        if (body["template"] is null)
            await QueryAsync("DELETE FROM tenant_member_settings WHERE tenant_id=$1", db.TenantId);
        else
        {
            var name = SessionWait.Text(body["template"]);
            if (name is null || !manager.Agents().Contains(name) || !manager.AgentInheritable(name))
                throw new AccountError(400, "invalid_template");
            await QueryAsync("""
                INSERT INTO tenant_member_settings(tenant_id,template) VALUES ($1,$2)
                ON CONFLICT (tenant_id) DO UPDATE SET template=excluded.template
                """, db.TenantId, name);
        }
        return Results.NoContent();
    }

    // The owner generation serializes first entry and explicit retries. The opaque key survives
    // a restart between Agent creation and granting access, but a new membership gets a new key.
    private async Task ProvisionAsync(Guid account, Guid? firstEntry)
    {
        await provisioning.WaitAsync();
        try
        {
            if (await QueryAsync("""
                SELECT s.scope_id FROM foxwarm_work_access($1) m JOIN tenant_member_scopes s USING(scope_id)
                WHERE m.role='member' AND s.provision AND s.personal_agent IS NULL AND ($2::uuid IS NULL OR (m.pending AND s.scope_id=$2))
                """, account, firstEntry) is not Guid scope) return;
            var name = "personal-" + scope.ToString("N")[..16];
            try
            {
                if (!manager.AgentCatalog.Exists(name))
                {
                    var template = await QueryAsync("SELECT template FROM tenant_member_settings WHERE tenant_id=$1", db.TenantId) as string;
                    if (template is null || !manager.AgentCatalog.Exists(template) || !manager.AgentInheritable(template))
                    {
                        await QueryAsync("UPDATE tenant_member_scopes SET provision_error='invalid_template' WHERE scope_id=$1 AND provision", scope);
                        return;
                    }
                    var source = manager.AgentCatalog.MetadataSnapshot()[template];
                    await manager.CreateAgentAsync(name, createMainSession: false, inherit: template,
                        rules: source?["rules"]?.DeepClone(), defaultNode: manager.AgentCatalog.DefaultNode(template));
                }
            }
            catch (Exception error)
            {
                await QueryAsync("UPDATE tenant_member_scopes SET provision_error=$2 WHERE scope_id=$1 AND provision",
                    scope, MainLog.SafeFailure(error));
                return;
            }
            if (await QueryAsync("""
                UPDATE tenant_member_scopes SET personal_agent=$2,provision_error=NULL,
                    agents=CASE WHEN $2=ANY(agents) THEN agents ELSE array_prepend($2,agents) END
                WHERE scope_id=$1 AND provision AND personal_agent IS NULL RETURNING true
                """, scope, name) is true)
                Revoke(account, null, null, accessChanged: true);
        }
        finally { provisioning.Release(); }
    }

    private async Task AddAgentMembershipsAsync(JsonObject list)
    {
        var entries = list["members"]!.AsArray().Concat(list["invites"]!.AsArray()).OfType<JsonObject>().ToArray();
        await manager.Catalog.QueryAsync(() =>
        {
            foreach (var entry in entries)
            {
                var agents = new HashSet<string>(StringComparer.Ordinal);
                foreach (var binding in entry["sessions"]!.AsArray().Select(SessionWait.Text).OfType<string>())
                    if (AccessConfiguration.ScopeAgent(binding) is { } agent)
                        agents.Add(agent);
                    else if (manager.ResolveTaskSessionId(binding) is { } id
                        && SessionWait.Text(manager.Catalog.Get(id)?["agent"]) is { } owner)
                        agents.Add(owner);
                entry["chatAgents"] = JsonData.WebNode(agents);
            }
            return true;
        });
    }
}
