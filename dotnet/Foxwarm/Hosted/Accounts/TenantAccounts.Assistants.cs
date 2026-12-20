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

    private static (string Stem, string Display) AssistantName(string name, string acceptLanguage)
    {
        // An OAuth provider may fall back to the email address for a missing name.
        var person = name.Contains('@') ? "" : string.Join(' ', name.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        var slug = System.Text.RegularExpressions.Regex.Replace(person.ToLowerInvariant(), "[^a-z0-9]+", "-").Trim('-');
        if (slug.Length > 100) slug = slug[..100].TrimEnd('-');
        var chinese = FirstRunWelcome.Language(null, acceptLanguage) == FirstRunWelcome.Chinese;
        return (slug == "" ? "personal-assistant" : $"{slug}-assistant",
            person == "" ? (chinese ? "个人助手" : "Personal assistant")
            : chinese ? $"{person} 的助手" : $"{person}'s assistant");
    }

    // First entry and retries share the tenant owner's creation lane. If the owner restarted
    // between creation and the grant, only the Agent created for this membership may be reused.
    private async Task ProvisionAsync(Guid account, Guid? firstEntry, string acceptLanguage)
    {
        await provisioning.WaitAsync();
        try
        {
            if (await QueryAsync("""
                SELECT jsonb_build_object('scope',s.scope_id,'name',m.display_name)::text
                FROM foxwarm_work_access($1) m JOIN tenant_member_scopes s USING(scope_id)
                WHERE m.role='member' AND s.provision AND s.personal_agent IS NULL AND ($2::uuid IS NULL OR (m.pending AND s.scope_id=$2))
                """, account, firstEntry) is not string pending) return;
            var row = JsonNode.Parse(pending)!;
            var scope = row["scope"]!.GetValue<Guid>();
            var metadata = manager.AgentCatalog.MetadataSnapshot();
            var name = metadata.FirstOrDefault(pair => SessionWait.Text(pair.Value?["assistantScope"]) == scope.ToString()
                && manager.AgentCatalog.Exists(pair.Key)).Key;
            try
            {
                if (name is null)
                {
                    var template = await QueryAsync("SELECT template FROM tenant_member_settings WHERE tenant_id=$1", db.TenantId) as string;
                    if (template is null || !manager.AgentCatalog.Exists(template) || !manager.AgentInheritable(template))
                    {
                        await QueryAsync("UPDATE tenant_member_scopes SET provision_error='invalid_template' WHERE scope_id=$1 AND provision", scope);
                        return;
                    }
                    var source = metadata[template];
                    var (stem, display) = AssistantName(row["name"]!.GetValue<string>(), acceptLanguage);
                    name = stem;
                    for (var suffix = 2; metadata.ContainsKey(name) || manager.AgentCatalog.Exists(name); suffix++)
                        name = $"{stem}-{suffix}";
                    await manager.CreateAgentAsync(name, createMainSession: false, inherit: template,
                        rules: source?["rules"]?.DeepClone(), defaultNode: manager.AgentCatalog.DefaultNode(template),
                        displayName: display, assistantScope: scope);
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
