using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Hosted.Accounts;

internal abstract record ConnectionRegistration(Uri Origin, string ClientId, string Provider)
{
    internal string PathPrefix => "/connections/" + Provider;
    internal string Callback => new Uri(Origin, PathPrefix + "/callback").AbsoluteUri;
    internal abstract string Identity { get; }
    internal abstract string Authorize(string state, string challenge);
}

internal sealed partial class AccountStore
{
    // The apex can only advance an existing flow, never choose the tenant,
    // administrator, redirect host or PKCE challenge. Recheck all four on return.
    internal Task<string> AdvanceConnectionAsync(ConnectionRegistration config, Guid account, byte[] digest,
        string next, string? code, bool callback, CancellationToken token) => database.ClusterAsync(async (tx, ct) =>
    {
        await using var command = tx.Command("""
            UPDATE account_connection_flows f SET digest=$1, code=$2,
                phase=CASE WHEN $3 THEN 'return' ELSE 'consent' END,
                expires_at=CASE WHEN $3 THEN now()+interval '60 seconds' ELSE f.expires_at END
            FROM tenants t JOIN tenant_members m USING(tenant_id) JOIN tenant_hostnames h USING(tenant_id)
            WHERE f.digest=$4 AND f.phase=CASE WHEN $3 THEN 'consent' ELSE 'start' END AND f.expires_at>clock_timestamp()
                AND t.tenant_id=f.tenant_id AND t.state='active' AND h.hostname=f.hostname
                AND m.account_id=f.account_id AND m.account_id=$5 AND m.role='admin' AND m.authority=f.authority
                AND f.provider=$7 AND f.registration=$6
            RETURNING t.name,h.hostname,f.challenge
            """, AccountSecrets.Hash(next), code, callback, digest, account, config.Identity, config.Provider);
        await using var row = await command.ExecuteReaderAsync(ct);
        if (!await row.ReadAsync(ct)) throw new AccountError(400, "invalid_state");
        var target = site.Target(row.GetString(0), row.GetString(1));
        return callback ? target.AbsoluteUri.TrimEnd('/') + (config.Provider == "github" ? "/#github-connection=" : "/#connection=") + next : row.GetString(2);
    }, token);
}

internal sealed partial class AccountServer
{
    private ConnectionRegistration? Registration(string provider) => provider switch
    {
        "github" => githubApp, "cloudflare" => cloudflare, _ => null,
    };

    // A navigation itself never changes authority. Clear the URL before a
    // first-party POST and do not echo any provider query into the document.
    private static IResult ConnectionPage(HttpResponse response)
    {
        var nonce = AccountSecrets.New();
        response.Headers.ContentSecurityPolicy = $"default-src 'none'; script-src 'nonce-{nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";
        return Results.Content($$"""
            <!doctype html><meta charset="utf-8"><title>Foxwarm</title><body><script nonce="{{nonce}}">
            (async () => {
              const start = location.pathname.endsWith('/start');
              const params = new URLSearchParams(start ? location.hash.slice(1) : location.search);
              history.replaceState(null, '', location.pathname);
              const body = {};
              for (const key of start ? ['ticket'] : ['state','code','error']) {
                const values = params.getAll(key);
                if (values.length > 1) throw Error();
                if (values.length) body[key] = values[0];
              }
              const response = await fetch(location.pathname, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
              const result = await response.json();
              if (response.status === 401 && result.code === 'connection_signin_required')
                return location.replace(location.pathname.startsWith('/connections/github/') ? '/?error=github_connection_signin_required' : '/?error=connection_signin_required');
              if (!response.ok) throw Error();
              location.replace(result.url);
            })().catch(() => location.replace('/?error=connection_failed'));
            </script>
            """, "text/html; charset=utf-8");
    }

    private async Task<IResult> ConnectionAsync(HttpContext context, ConnectionRegistration config, Guid account, bool callback, CancellationToken token)
    {
        var request = context.Request;
        if (!request.HasJsonContentType() || await JsonNode.ParseAsync(request.Body, cancellationToken: token) is not JsonObject body)
            throw new AccountError(400, "invalid_request");
        var cookieName = config.Provider == "github" ? "__Host-foxwarm_github_connection" : "__Host-foxwarm_connection";
        string url;
        if (!callback)
        {
            if (SessionWait.Text(body["ticket"]) is not { Length: 43 } ticket) throw new AccountError(400, "invalid_state");
            var cookie = AccountSecrets.New();
            var state = AccountSecrets.New();
            var challenge = await store.AdvanceConnectionAsync(config, account, AccountSecrets.Hash(ticket), state + cookie, null, false, token);
            context.Response.Cookies.Append(cookieName, cookie, Cookie(TimeSpan.FromMinutes(10)));
            url = config.Authorize(state, challenge);
        }
        else
        {
            if (request.Cookies[cookieName] is not { Length: 43 } cookie
                || SessionWait.Text(body["state"]) is not { Length: 43 } state) throw new AccountError(400, "invalid_state");
            var code = SessionWait.Text(body["code"]);
            if (body.ContainsKey("error") || code is not { Length: > 0 and <= 4096 } || code.Any(char.IsControl)) code = null;
            url = await store.AdvanceConnectionAsync(config, account, AccountSecrets.Hash(state + cookie), AccountSecrets.New(), code, true, token);
            context.Response.Cookies.Delete(cookieName, Cookie(TimeSpan.Zero));
        }
        return Json(new JsonObject { ["url"] = url });
    }
}
