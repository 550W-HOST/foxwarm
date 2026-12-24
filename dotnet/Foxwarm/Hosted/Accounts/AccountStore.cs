using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;

namespace Foxwarm.Hosted.Accounts;

internal sealed partial class AccountStore(PgDatabase database, AccountSite site)
{
    private static async Task<object?> Scalar(PgTx tx, string sql, CancellationToken token, params object?[] values)
    {
        await using var command = tx.Command(sql, values);
        return await command.ExecuteScalarAsync(token);
    }

    internal Task CheckAsync(CancellationToken token) => database.ClusterAsync(async (tx, ct) =>
    {
        if (await Scalar(tx, "SELECT current_user=accounts_role FROM schema_info", ct) is not true)
            throw new HostedBootstrapException("The accounts service requires the accounts database role.");
        if (await Scalar(tx, "SELECT 1 FROM tenant_hostnames WHERE hostname=$1", ct, site.Origin.IdnHost) is int)
            throw new HostedBootstrapException("The accounts hostname is already assigned to a tenant.");
        return true;
    }, token);

    internal Task CleanAsync(CancellationToken token) => database.ClusterAsync((tx, ct) => tx.ExecuteAsync("""
        DELETE FROM account_oauth_flows WHERE expires_at<=now();
        DELETE FROM account_sessions WHERE expires_at<=now();
        DELETE FROM account_signin_grants WHERE expires_at<=now();
        DELETE FROM account_connection_flows WHERE expires_at<=now();
        DELETE FROM tenant_member_invites WHERE expires_at<=now();
        """, ct), token);

    internal Task StartAsync(string provider, string state, string verifier, JsonObject destination, CancellationToken token) =>
        database.ClusterAsync((tx, ct) => tx.ExecuteAsync(
            "INSERT INTO account_oauth_flows(digest,provider,destination) VALUES ($1,$2,$3)", ct,
            AccountSecrets.Hash(state + ":" + verifier), provider, destination.ToJsonString()), token);

    internal Task<JsonObject> ConsumeAsync(string provider, string state, string verifier, CancellationToken token) =>
        database.ClusterAsync(async (tx, ct) =>
        {
            var digest = AccountSecrets.Hash(state + ":" + verifier);
            await using var command = tx.Command("""
                DELETE FROM account_oauth_flows WHERE digest=$1 AND provider=$2 AND expires_at>now() RETURNING digest,destination
                """, digest, provider);
            await using var row = await command.ExecuteReaderAsync(ct);
            if (!await row.ReadAsync(ct) || !CryptographicOperations.FixedTimeEquals(digest, row.GetFieldValue<byte[]>(0)))
                throw new AccountError(400, "invalid_state");
            return JsonNode.Parse(row.GetString(1))!.AsObject();
        }, token);

    internal Task<Guid> SignInAsync(AccountProfile profile, string session, CancellationToken token) => database.ClusterAsync(async (tx, ct) =>
    {
        // Two first sign-ins to the same provider subject must create only one account.
        await tx.ExecuteAsync("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ct, profile.Provider + ":" + profile.Subject);
        var existing = await Scalar(tx, "SELECT account_id FROM account_identities WHERE provider=$1 AND subject=$2", ct, profile.Provider, profile.Subject);
        var id = existing is Guid account ? account : Guid.NewGuid();
        await tx.ExecuteAsync("""
            INSERT INTO accounts(account_id,display_name,avatar_url) VALUES ($1,$2,$3)
            ON CONFLICT(account_id) DO UPDATE SET display_name=$2,avatar_url=$3
            """, ct, id, profile.DisplayName, profile.AvatarUrl);
        await tx.ExecuteAsync("""
            INSERT INTO account_identities(account_id,provider,subject,handle,email_verified) VALUES ($1,$2,$3,$4,$5)
            ON CONFLICT(provider,subject) DO UPDATE SET handle=$4,email_verified=$5
            """, ct, id, profile.Provider, profile.Subject, profile.Handle, profile.Verified);
        await tx.ExecuteAsync("SELECT foxwarm_accept_invites($1,$2)", ct, id, profile.Provider);
        await tx.ExecuteAsync("INSERT INTO account_sessions(digest,account_id) VALUES ($1,$2)", ct, AccountSecrets.Hash(session), id);
        return id;
    }, token);

    internal Task<Guid?> SessionAsync(string session, string? provider, CancellationToken token) => database.ClusterAsync<Guid?>(async (tx, ct) =>
    {
        var digest = AccountSecrets.Hash(session);
        // A fresh provider response is required to claim an invite. A cached handle
        // only decides whether to start that flow, never whether to grant membership.
        await using var command = tx.Command("""
            SELECT s.digest,s.account_id FROM account_sessions s WHERE s.digest=$1 AND s.expires_at>now()
              AND ($2::text IS NULL OR EXISTS (SELECT FROM account_identities i
                WHERE i.account_id=s.account_id AND i.provider=$2 AND NOT EXISTS (
                  SELECT FROM tenant_member_invites v WHERE v.provider=i.provider AND v.value=lower(i.handle) AND v.expires_at>now())))
            """, digest, provider);
        await using var row = await command.ExecuteReaderAsync(ct);
        return await row.ReadAsync(ct) && CryptographicOperations.FixedTimeEquals(digest, row.GetFieldValue<byte[]>(0)) ? row.GetGuid(1) : null;
    }, token);

    internal Task SignOutAsync(string session, CancellationToken token) => database.ClusterAsync((tx, ct) =>
        tx.ExecuteAsync("DELETE FROM account_sessions WHERE digest=$1", ct, AccountSecrets.Hash(session)), token);

    internal Task<JsonObject> MeAsync(Guid account, CancellationToken token) => database.ClusterAsync(async (tx, ct) =>
    {
        const string sql = """
            SELECT jsonb_build_object('account',foxwarm_account_info($1),
                'spaces',coalesce((SELECT jsonb_agg(jsonb_build_object('slug',t.name,'state',t.state,'role',m.role) ORDER BY t.name)
                    FROM tenant_members m JOIN tenants t USING(tenant_id) WHERE m.account_id=$1),'[]'),
                'application',(SELECT jsonb_build_object('id',id,'slug',slug,'note',note,'state',state,'createdAt',created_at,'decidedAt',decided_at)
                    FROM account_applications WHERE account_id=$1 ORDER BY created_at DESC LIMIT 1))::text
            """;
        var result = JsonNode.Parse((string)(await Scalar(tx, sql, ct, account))!)!.AsObject();
        foreach (var space in result["spaces"]!.AsArray())
            space!["url"] = site.Primary((string)space["slug"]!).AbsoluteUri;
        // The application form shows the address a requested name gets.
        result["tenantUrl"] = site.Template;
        return result;
    }, token);

    internal Task<JsonObject> ApplyAsync(Guid account, JsonObject body, CancellationToken token) => database.ClusterAsync(async (tx, ct) =>
    {
        if (body.Any(pair => pair.Key is not ("slug" or "note")) || SessionWait.Text(body["slug"]) is not { } slug || !TenantSlugs.IsValid(slug))
            throw new AccountError(400, "invalid_slug");
        if (TenantSlugs.Reserved(slug) || site.Primary(slug).IdnHost == site.OperatorHost
            || site.Previews?.Contains(site.Primary(slug).IdnHost) == true) throw new AccountError(400, "reserved_slug");
        var note = SessionWait.Text(body["note"]);
        if (note is null && body["note"] is not null || note is { Length: > 2000 } || note?.Contains('\0') == true)
            throw new AccountError(400, "invalid_note");
        if (await Scalar(tx, "SELECT 1 FROM tenants WHERE name=$1", ct, slug) is int) throw new AccountError(409, "slug_taken");
        var id = await Scalar(tx, """
            INSERT INTO account_applications(account_id,slug,note) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id
            """, ct, account, slug, note ?? "");
        if (id is not Guid application) throw new AccountError(409, "application_pending");
        return new JsonObject { ["id"] = application, ["state"] = "pending" };
    }, token);

    internal Task<string> GrantAsync(Guid account, JsonObject destination, CancellationToken token) => database.ClusterAsync(async (tx, ct) =>
    {
        if (SessionWait.Text(destination["tenant"]) is not { } slug) return "/";
        var target = site.Target(slug, SessionWait.Text(destination["host"]));
        var grant = AccountSecrets.New();
        var path = AccountSite.ReturnPath(SessionWait.Text(destination["return"]));
        var count = await tx.ExecuteAsync("""
            INSERT INTO account_signin_grants(digest,tenant_id,account_id,hostname,return_path)
            SELECT $1,t.tenant_id,m.account_id,h.hostname,$5 FROM tenants t JOIN tenant_members m USING(tenant_id)
              JOIN tenant_hostnames h USING(tenant_id) WHERE t.name=$2 AND m.account_id=$3 AND h.hostname=$4
            """, ct, AccountSecrets.Hash(grant), slug, account, target.IdnHost, path);
        return count == 1 ? target.AbsoluteUri.TrimEnd('/') + "/login.html#grant=" + grant : "/?error=not_a_member";
    }, token);
}
