using System.Globalization;
using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Forwarding;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Postgres;

namespace Foxwarm.Hosted.Operator;

internal sealed partial class OperatorStore
{
    private const int DomainLimit = 16;
    private const string TxtPrefix = "_foxwarm.";
    private const string InvalidHostname = "Enter a DNS hostname without a port, wildcard or path.";

    internal static string DomainName(string text)
    {
        var raw = text.EndsWith('.') ? text[..^1] : text;
        if (raw.Length > 253 - TxtPrefix.Length || !raw.Contains('.') || raw.Any(c => !char.IsAscii(c)))
            throw new OperatorProblem(400, InvalidHostname);
        var name = raw.ToLowerInvariant();
        if (IPAddress.TryParse(name, out _) || !name.Split('.').All(TenantSlugs.IsValid))
            throw new OperatorProblem(400, InvalidHostname);
        return name;
    }

    private static void RequireAvailableName(OperatorListener listener, string name)
    {
        if (name == listener.Host || MatchesTenantHostname(listener.Deployment, name))
            throw new OperatorProblem(400, "That hostname is reserved by this deployment.");
    }

    private static bool MatchesTenantHostname(DeploymentConfiguration deployment, string name)
    {
        var url = (string)deployment.Root["url"]!;
        var authority = url[(url.IndexOf("://", StringComparison.Ordinal) + 3)..].Split([':', '/'], 2)[0];
        var template = authority.TrimEnd('.').Split('.');
        var labels = name.Split('.');
        var start = template.Length - labels.Length;
        if (start is not (0 or 1)) return false; // whole primary hostname, or its base

        // Infer the slug from the first varying label in *this* pattern. In the
        // base, even the first label can be a literal. A fixed base needs no slug.
        const string placeholder = DeploymentConfiguration.SlugPlaceholder;
        var index = Array.FindIndex(template, start, label => label.Contains(placeholder, StringComparison.Ordinal));
        var slug = "tenant";
        if (index >= 0)
        {
            var pieces = template[index].Split(placeholder, StringSplitOptions.None);
            var label = labels[index - start];
            if (template[index].Any(c => !char.IsAscii(c)))
            {
                try { label = new IdnMapping().GetUnicode(label); }
                catch (ArgumentException) { return false; }
            }
            var length = label.Length - pieces.Sum(piece => piece.Length);
            var copies = pieces.Length - 1;
            if (length < copies || length % copies != 0) return false;
            slug = label.Substring(pieces[0].Length, length / copies);
            if (!TenantSlugs.IsValid(slug)) return false;
        }
        // Check every literal and repeated placeholder against the real expansion,
        // using the same IDN hostname representation as primary provisioning.
        if (!Uri.TryCreate(deployment.TenantOrigin(slug), UriKind.Absolute, out var origin)) return false;
        var primary = OperatorListener.CanonicalHost(origin.IdnHost);
        return name == (start == 0 ? primary : primary[(primary.IndexOf('.') + 1)..]);
    }

    private const string DomainsForTenant = """
        SELECT hostname, 'active' AS status, NULL::text AS txt_value FROM tenant_hostnames WHERE tenant_id=t.tenant_id AND kind='custom'
        UNION ALL SELECT hostname, 'pending', txt_value FROM operator_domain_challenges WHERE tenant_id=t.tenant_id
        """;
    private const string DomainsSummary = "(SELECT coalesce(jsonb_agg(jsonb_build_object('hostname',hostname,'status',status) ORDER BY hostname),'[]') FROM (" + DomainsForTenant + ") d)";

    internal Task<JsonNode> ReadDomainsAsync(string slug, CancellationToken token) => database.ClusterAsync(async (tx, ct) =>
        JsonNode.Parse((string?)await Scalar(tx, $$"""
            SELECT (SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('hostname',hostname,'status',status,
                'txtValue',txt_value,'txtName',CASE WHEN txt_value IS NOT NULL THEN '_foxwarm.'||hostname END)) ORDER BY hostname),'[]')
            FROM ({{DomainsForTenant}}) d)::text FROM tenants t WHERE name=$1
            """, ct, slug) ?? throw Missing())!, token);

    private static async Task<int> LockDomainTenant(PgTx tx, string slug, CancellationToken ct) =>
        (int?)await Scalar(tx, "SELECT tenant_id FROM tenants WHERE name=$1 AND state<>'deleting' FOR UPDATE", ct, slug) ?? throw Missing();

    private static JsonObject DomainResult(string name, string? challenge)
    {
        var result = new JsonObject { ["hostname"] = name, ["status"] = challenge is null ? "active" : "pending" };
        if (challenge is not null)
        {
            result["txtName"] = TxtPrefix + name;
            result["txtValue"] = challenge;
        }
        return result;
    }

    internal Task<JsonObject> AddDomainAsync(OperatorListener listener, string slug, string hostname, CancellationToken token)
    {
        var name = DomainName(hostname);
        RequireAvailableName(listener, name);
        return database.ClusterAsync(async (tx, ct) =>
        {
            var id = await LockDomainTenant(tx, slug, ct);
            var count = (long)(await Scalar(tx, """
                SELECT (SELECT count(*) FROM tenant_hostnames WHERE tenant_id=$1 AND kind='custom') +
                       (SELECT count(*) FROM operator_domain_challenges WHERE tenant_id=$1)
                """, ct, id))!;
            if (count >= DomainLimit) throw new OperatorProblem(409, "This tenant already has 16 custom domains.");
            var challenge = RandomToken("foxwarm-domain=");
            await tx.ExecuteAsync("INSERT INTO operator_domain_challenges(hostname,tenant_id,txt_value) VALUES ($1,$2,$3)", ct, name, id, challenge);
            // Reserve first, then read active claims: if a concurrent verification just moved
            // the previous reservation into tenant_hostnames, this new statement sees it.
            if (await Scalar(tx, "SELECT 1 FROM tenant_hostnames WHERE hostname=$1", ct, name) is int)
                throw new OperatorProblem(409, "That tenant slug or hostname is already in use.");
            return DomainResult(name, challenge);
        }, token);
    }

    internal async Task<JsonObject> VerifyDomainAsync(OperatorListener listener, string slug, string hostname, CancellationToken token)
    {
        var name = DomainName(hostname);
        RequireAvailableName(listener, name);
        var (tenantId, challenge) = await database.ClusterAsync(async (tx, ct) =>
        {
            var id = await LockDomainTenant(tx, slug, ct);
            var value = (string?)await Scalar(tx, "SELECT txt_value FROM operator_domain_challenges WHERE tenant_id=$1 AND hostname=$2", ct, id, name);
            if (value is null && await Scalar(tx, "SELECT 1 FROM tenant_hostnames WHERE tenant_id=$1 AND hostname=$2 AND kind='custom'", ct, id, name) is null)
                throw DomainMissing();
            return (id, value);
        }, token);
        if (challenge is null) return DomainResult(name, null);
        try
        {
            if (!await (dnsResolver ?? new CustomDomainDns()).ContainsAsync(TxtPrefix + name, challenge, token))
                throw new OperatorProblem(409, "The verification TXT record was not found.");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new OperatorProblem(503, "DNS verification is unavailable. Try again.");
        }
        return await database.ClusterAsync(async (tx, ct) =>
        {
            if (await LockDomainTenant(tx, slug, ct) != tenantId || await Scalar(tx, """
                DELETE FROM operator_domain_challenges WHERE tenant_id=$1 AND hostname=$2 AND txt_value=$3 RETURNING 1
                """, ct, tenantId, name, challenge) is null)
                throw new OperatorProblem(409, "The custom domain changed. Check its current status and try again.");
            await tx.ExecuteAsync("INSERT INTO tenant_hostnames(tenant_id,hostname,kind) VALUES ($1,$2,'custom')", ct, tenantId, name);
            return DomainResult(name, null);
        }, token);
    }

    private static OperatorProblem DomainMissing() => new(404, "Custom domain not found.");

    internal Task<JsonObject> RemoveDomainAsync(string slug, string hostname, CancellationToken token)
    {
        var name = DomainName(hostname);
        return database.ClusterAsync(async (tx, ct) =>
        {
            var id = await LockDomainTenant(tx, slug, ct);
            if (await Scalar(tx, "DELETE FROM operator_domain_challenges WHERE tenant_id=$1 AND hostname=$2 RETURNING 1", ct, id, name) is null
                && await Scalar(tx, "DELETE FROM tenant_hostnames WHERE tenant_id=$1 AND hostname=$2 AND kind='custom' RETURNING 1", ct, id, name) is null)
                throw DomainMissing();
            return new JsonObject { ["hostname"] = name };
        }, token);
    }
}
