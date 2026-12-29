using System.Net.Mail;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Hosted.Accounts;

// One registry per owner generation. Only this owner can redeem, revoke and
// admit requests for the tenant. No login verifier survives in a local cache.
internal sealed partial class TenantAccounts(TenantDb db, Uri origin, string slug, int publicPort)
{
    private const string LoginPrefix = "fwlogin_";
    private readonly HashSet<Login> active = [];
    private readonly AccountRates rates = new();
    private long revision;
    private Action<Guid, byte[]?>? revokeUploads;

    internal static bool LooksLikeToken(string? value) => value is { Length: 51 } && value.StartsWith(LoginPrefix, StringComparison.Ordinal);

    private static string? Candidate(HttpRequest request, out bool fromCookie)
    {
        var header = request.Headers.Authorization.ToString();
        fromCookie = !header.StartsWith("Bearer ", StringComparison.Ordinal);
        return fromCookie ? request.Cookies["foxwarm_token"] : header[7..].Trim();
    }

    internal static bool HasCandidate(HttpRequest request) => LooksLikeToken(Candidate(request, out _));

    internal async Task<IResult> RedeemAsync(HttpContext context, string grant)
    {
        context.Response.Headers.CacheControl = "no-store";
        var host = context.Request.Host;
        if (grant.Length != 43 || (host.Port ?? 443) != publicPort) return InvalidGrant();
        var digest = AccountSecrets.Hash(grant);
        var login = LoginPrefix + AccountSecrets.New();
        var path = await db.WriteAsync<string?>(async (tx, ct) =>
        {
            Guid account;
            string path;
            await using (var command = tx.Command("SELECT * FROM foxwarm_redeem_signin($1,$2)", digest, host.Host.ToLowerInvariant()))
            await using (var row = await command.ExecuteReaderAsync(ct))
            {
                if (!await row.ReadAsync(ct) || !CryptographicOperations.FixedTimeEquals(digest, row.GetFieldValue<byte[]>(0))) return null;
                account = row.GetGuid(1);
                path = row.GetString(2);
            }
            await tx.ExecuteAsync("DELETE FROM tenant_login_tokens WHERE last_used_at<=now()-interval '90 days'", ct);
            await tx.ExecuteAsync("INSERT INTO tenant_login_tokens(digest,account_id) VALUES ($1,$2)", ct, AccountSecrets.Hash(login), account);
            return path;
        }, token: context.RequestAborted);
        return path is null ? InvalidGrant() : AccountServer.Json(new JsonObject { ["success"] = true, ["loginToken"] = login, ["return"] = path });
    }

    private static IResult InvalidGrant() => new AccountError(401, "invalid_grant").Result;

    internal sealed class Login(TenantAccounts owner, HttpContext context, BrowserPrincipal principal, byte[] digest, bool fromCookie) : IDisposable
    {
        internal readonly BrowserPrincipal Principal = principal;
        internal readonly Guid Account = Guid.Parse(principal.Id!);
        internal volatile bool Revoked;
        internal readonly byte[] Digest = digest;
        internal readonly bool FromCookie = fromCookie;
        private IHttpRequestLifetimeFeature? lifetime = context.Features.GetRequiredFeature<IHttpRequestLifetimeFeature>();
        private CancellationTokenSource? expiry;
        private bool stream;

        internal void TrackStream(HttpContext request)
        {
            stream = request.WebSockets.IsWebSocketRequest;
            if (stream) return;
            // The upstream service chooses the content type of preview responses.
            var response = request.Features.GetRequiredFeature<IHttpResponseFeature>();
            request.Response.OnStarting(() =>
            {
                if (response.Headers.ContentType.ToString().StartsWith("text/event-stream", StringComparison.OrdinalIgnoreCase))
                {
                    lock (this)
                    {
                        stream = true;
                        if (Revoked) lifetime?.Abort();
                    }
                }
                return Task.CompletedTask;
            });
        }

        // A preview must not refresh its parent login. A socket can remain open
        // past that login's idle deadline, even if the browser never reconnects.
        internal void WatchIdleDeadline(TimeSpan remaining)
        {
            expiry = new();
            _ = WatchAsync(remaining, expiry.Token);
        }

        private async Task WatchAsync(TimeSpan remaining, CancellationToken token)
        {
            try
            {
                while (remaining > TimeSpan.Zero)
                {
                    // Task.Delay's maximum interval is shorter than the login lifetime.
                    await Task.Delay(TimeSpan.FromDays(30) < remaining ? TimeSpan.FromDays(30) : remaining, token);
                    remaining = await owner.RemainingAsync(Digest, token);
                }
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception) { /* No proof of a live login: close this stream. */ }
            Abort();
        }

        internal void Abort(bool accessChanged = false)
        {
            // Scoped operations recheck this snapshot. A grant edit only disconnects streams.
            lock (this)
            {
                Revoked = true;
                if (!accessChanged || stream) lifetime?.Abort();
            }
        }

        public void Dispose()
        {
            lock (owner.active) owner.active.Remove(this);
            lock (this) lifetime = null;
            expiry?.Cancel();
            expiry?.Dispose();
        }
    }

    private const string Remaining = "extract(epoch FROM last_used_at + interval '90 days' - clock_timestamp())::float8";

    private Task<TimeSpan> RemainingAsync(byte[] digest, CancellationToken token) => db.ReadAsync(async (tx, ct) =>
    {
        await using var command = tx.Command($"SELECT {Remaining} FROM tenant_login_tokens WHERE digest=$1", digest);
        return await command.ExecuteScalarAsync(ct) is double seconds ? TimeSpan.FromSeconds(seconds) : TimeSpan.Zero;
    }, token: token);

    // Unattended notifications never extend a login or provision a pending membership.
    internal Task<BrowserPrincipal?> PushPrincipalAsync(byte[] digest, CancellationToken token) =>
        // foxwarm_work_access locks membership FOR KEY SHARE, even without touching last_used_at.
        db.WriteAsync<BrowserPrincipal?>(async (tx, ct) =>
        {
            await using var command = tx.Command($"""
                SELECT account_id,m.role,m.sessions,m.agents
                FROM tenant_login_tokens CROSS JOIN LATERAL foxwarm_work_access(account_id) m
                WHERE digest=$1 AND {Remaining}>0 AND (m.role='admin' OR (m.role='member' AND NOT m.pending))
                """, digest);
            await using var row = await command.ExecuteReaderAsync(ct);
            if (!await row.ReadAsync(ct)) return null;
            var admin = row.GetString(1) == "admin";
            return new("account", row.GetGuid(0).ToString(), row.GetString(1),
                admin ? [] : row.GetFieldValue<string[]>(2), WorkAgents: admin ? [] : row.GetFieldValue<string[]>(3));
        }, token: token);

    internal async Task<IDisposable?> TrackPreviewAsync(HttpContext context, byte[] digest) =>
        await AdmitAsync(context, digest, fromCookie: true, preview: true);

    internal Task<Login?> AuthenticateAsync(HttpContext context)
    {
        var raw = Candidate(context.Request, out var fromCookie);
        return LooksLikeToken(raw) ? AdmitAsync(context, AccountSecrets.Hash(raw!), fromCookie, preview: false) : Task.FromResult<Login?>(null);
    }

    private async Task<Login?> AdmitAsync(HttpContext context, byte[] digest, bool fromCookie, bool preview)
    {
        while (true)
        {
            long started;
            lock (active) started = revision;
            Guid? pending = null;
            var verified = await db.WriteAsync<(BrowserPrincipal Principal, TimeSpan Remaining)?>(async (tx, ct) =>
            {
                BrowserPrincipal principal;
                bool touch;
                TimeSpan remaining;
                await using (var command = tx.Command($"""
                    SELECT digest,account_id,m.role,last_used_at<=now()-interval '1 hour',{Remaining},
                           m.sessions,m.display_name,m.avatar_url,m.agents,m.scope_id,m.pending,m.personal_agent
                    FROM tenant_login_tokens CROSS JOIN LATERAL foxwarm_work_access(account_id) m
                    WHERE digest=$1 AND last_used_at>now()-interval '90 days'
                    """, digest))
                await using (var row = await command.ExecuteReaderAsync(ct))
                {
                    if (!await row.ReadAsync(ct) || !CryptographicOperations.FixedTimeEquals(digest, row.GetFieldValue<byte[]>(0)))
                        return null;
                    var role = row.GetString(2);
                    if (role != "admin" && (preview || role is not ("guest" or "member") || row.IsDBNull(5))) return null;
                    if (role == "member" && row.GetBoolean(10)) pending = row.GetGuid(9);
                    principal = new("account", row.GetGuid(1).ToString(), role,
                        role == "admin" ? [] : row.GetFieldValue<string[]>(5), row.GetString(6), row.IsDBNull(7) ? null : row.GetString(7),
                        role == "member" ? row.GetFieldValue<string[]>(8) : [],
                        row.IsDBNull(11) ? null : row.GetString(11));
                    touch = !preview && row.GetBoolean(3);
                    remaining = TimeSpan.FromSeconds(row.GetDouble(4));
                    if (remaining <= TimeSpan.Zero) return null;
                }
                if (touch) await tx.ExecuteAsync("UPDATE tenant_login_tokens SET last_used_at=now() WHERE digest=$1 AND last_used_at<=now()-interval '1 hour'", ct, digest);
                return (principal, remaining);
            }, token: context.RequestAborted);
            if (verified is not { } session) return null;
            if (pending is { } scope)
            {
                await ProvisionAsync(Guid.Parse(session.Principal.Id!), scope, context.Request.Headers.AcceptLanguage.ToString());
                continue;
            }
            lock (active)
            {
                // If a revocation crossed this lookup, the request must participate
                // in its abort or check again against the committed database state.
                if (started != revision) continue;
                var login = new Login(this, context, session.Principal, digest, fromCookie);
                login.TrackStream(context);
                active.Add(login);
                if (preview) login.WatchIdleDeadline(session.Remaining);
                else context.Features.Set(login);
                return login;
            }
        }
    }

    private void Revoke(Guid account, byte[]? digest, Login? caller, bool accessChanged = false)
    {
        Login[] matches;
        lock (active)
        {
            revision++;
            matches = active.Where(item => item != caller && item.Account == account
                && (digest is null || CryptographicOperations.FixedTimeEquals(digest, item.Digest))).ToArray();
        }
        foreach (var match in matches) match.Abort(accessChanged);
        revokeUploads?.Invoke(account, digest);
    }

    internal JsonObject Methods() => new()
    {
        ["hosted"] = true, ["accountsUrl"] = origin.GetLeftPart(UriPartial.Authority), ["tenant"] = slug,
        ["providers"] = new JsonArray("github", "google"),
    };

    internal void Register(WebApplication app, WebUiAccess access)
    {
        revokeUploads = access.RevokeAccountUploads;
        manager = access.Manager;
        app.MapPut("/api/setup/members/template", MembersAsync);
        app.MapPost("/api/setup/members/{id}/assistant", MembersAsync);
        app.MapPost("/api/auth/signout", async (HttpContext context) =>
        {
            if (context.Features.Get<Login>() is { } login)
            {
                try
                {
                    await db.WriteAsync((tx, ct) => tx.ExecuteAsync("DELETE FROM tenant_login_tokens WHERE digest=$1", ct, login.Digest));
                }
                finally { Revoke(login.Account, login.Digest, login); }
            }
            return Results.NoContent();
        });
        app.MapGet("/api/setup/members", MembersAsync);
        app.MapPost("/api/setup/members/invites", MembersAsync);
        app.MapDelete("/api/setup/members/invites/{id}", MembersAsync);
        app.MapDelete("/api/setup/members/{id}", MembersAsync);
        app.MapPatch("/api/setup/members/{id}", MembersAsync);
    }

    private async Task MembersAsync(HttpContext context)
    {
        context.Response.Headers.CacheControl = "no-store";
        IResult result;
        try { result = await ChangeAsync(context); }
        catch (AccountError problem) { result = problem.Result; }
        catch (Exception e) when (e is JsonException or ArgumentException) { result = new AccountError(400, "invalid_request").Result; }
        catch (Npgsql.PostgresException e) when (e.SqlState == "FW014") { result = new AccountError(409, "already_member").Result; }
        catch (Npgsql.PostgresException e) when (e.SqlState == "23505") { result = new AccountError(409, "already_invited").Result; }
        await result.ExecuteAsync(context);
    }

    /// <summary>
    /// The profile of the account behind this request's login, from the space's member list:
    /// `{id,displayName,avatarUrl,identities}` as Members shows it. Null without an account login
    /// or when the account is no longer a member.
    /// </summary>
    internal async Task<JsonObject?> SignedInAccountAsync(HttpContext context)
    {
        if (context.Features.Get<Login>() is not { } login)
            return null;
        var list = JsonNode.Parse((string)(await QueryAsync("SELECT foxwarm_members()::text"))!);
        var id = login.Account.ToString();
        return (list?["members"] as JsonArray ?? [])
            .Select(member => member?["account"] as JsonObject)
            .FirstOrDefault(account => SessionWait.Text(account?["id"]) == id)
            ?.DeepClone() as JsonObject;
    }

    private Task<object?> QueryAsync(string sql, params object?[] parameters) => db.WriteAsync(async (tx, ct) =>
    {
        await using var command = tx.Command(sql, parameters);
        return await command.ExecuteScalarAsync(ct);
    });

    private static (string Role, string[] Sessions, string[] Agents, bool Assistant) Access(JsonObject body, bool invite)
    {
        var role = invite && !body.ContainsKey("role") ? "admin" : SessionWait.Text(body["role"]);
        if (body.Any(pair => pair.Key is not ("role" or "sessions") && !(invite && pair.Key is "provider" or "value")
            && !(role == "member" && pair.Key is "agents" or "personalAssistant")))
            throw new AccountError(400, "invalid_request");
        if (role == "admin" && (!body.ContainsKey("sessions") || body["sessions"] is JsonArray { Count: 0 }))
            return (role, [], [], false);
        try
        {
            if (role == "guest") return (role, AccessConfiguration.SessionBindings(body["sessions"]).ToArray(), [], false);
            if (role == "member")
            {
                if (body.ContainsKey("personalAssistant") && body["personalAssistant"]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False))
                    throw new AccountError(400, "invalid_request");
                var agents = AccessConfiguration.WorkAgents(body["agents"]).ToArray();
                var assistant = body["personalAssistant"]?.GetValue<bool>() == true;
                string[] sessions = !body.ContainsKey("sessions") || body["sessions"] is JsonArray { Count: 0 } ? []
                    : AccessConfiguration.SessionBindings(body["sessions"]).ToArray();
                if (invite && agents.Length == 256 && assistant) throw new AccountError(400, "invalid_scope");
                return (role, sessions, agents, assistant);
            }
        }
        catch (InvalidDataException) { throw new AccountError(400, "invalid_scope"); }
        throw new AccountError(400, "invalid_request");
    }

    private async Task<IResult> ChangeAsync(HttpContext context)
    {
        var request = context.Request;
        var login = context.Features.Get<Login>();
        if (request.Method == "GET")
        {
            var value = (string)(await QueryAsync("SELECT foxwarm_members()::text"))!;
            var list = JsonNode.Parse(value)!.AsObject();
            list["availableAgents"] = await manager.SharingAgentsAsync();
            await AddAgentMembershipsAsync(list);
            return AccountServer.Json(list);
        }
        if (request.Method == "PUT") return await SetTemplateAsync(context);
        if (request.Method == "POST" && request.RouteValues["id"] is string target)
        {
            if (!Guid.TryParseExact(target, "D", out var account)) throw new AccountError(400, "invalid_id");
            await ProvisionAsync(account, null, request.Headers.AcceptLanguage.ToString());
            return Results.NoContent();
        }
        if (request.Method == "POST")
        {
            rates.Check("invite", login?.Account.ToString() ?? "instance", 20);
            if (await JsonNode.ParseAsync(request.Body, cancellationToken: context.RequestAborted) is not JsonObject body
                || SessionWait.Text(body["provider"]) is not ("github" or "google")
                || SessionWait.Text(body["value"]) is not { } raw) throw new AccountError(400, "invalid_invite");
            var provider = (string)body["provider"]!;
            var value = raw.Trim().ToLowerInvariant();
            if (provider == "github" ? value.Length > 39 || !TenantSlugs.IsValid(value) || value.Contains("--", StringComparison.Ordinal)
                : value.Length > 254 || !value.All(char.IsAscii) || !MailAddress.TryCreate(value, out var mail) || mail.Address != value)
                throw new AccountError(400, "invalid_invite");
            var (role, sessions, agents, assistant) = Access(body, invite: true);
            var created = await db.WriteAsync(async (tx, ct) =>
            {
                await using var command = tx.Command("SELECT foxwarm_invite_with_access($1,$2,$3,$4,$5)", provider, value, login?.Account, role, sessions);
                var result = await command.ExecuteScalarAsync(ct);
                if (role == "member" && result is Guid scope)
                    await tx.ExecuteAsync("INSERT INTO tenant_member_scopes(tenant_id,scope_id,sessions,agents,provision) VALUES ($1,$2,$3,$4,$5)",
                        ct, db.TenantId, scope, sessions, agents, assistant);
                return result;
            });
            if (created is not Guid invite)
                throw new AccountError(403, "not_a_member");
            return AccountServer.Json(new JsonObject { ["id"] = invite }, 201);
        }
        if (!Guid.TryParseExact((string?)request.RouteValues["id"], "D", out var id)) throw new AccountError(400, "invalid_id");
        if (request.Path.StartsWithSegments("/api/setup/members/invites"))
        {
            if (await QueryAsync("SELECT foxwarm_cancel_invite($1)", id) is not true) throw new AccountError(404, "invite_not_found");
        }
        else
        {
            string? role = null;
            string[] sessions = [];
            string? addSession = null, addAgent = null, removeAgent = null;
            string[] agents = [];
            bool? assistant = null;
            if (request.Method == "PATCH")
            {
                if (await JsonNode.ParseAsync(request.Body, cancellationToken: context.RequestAborted) is not JsonObject body)
                    throw new AccountError(400, "invalid_request");
                if (body.Count == 1 && body.ContainsKey("addSession"))
                {
                    addSession = SessionWait.Text(body["addSession"]);
                    if (string.IsNullOrWhiteSpace(addSession) || addSession.Length > 512 || addSession.Contains('*'))
                        throw new AccountError(400, "invalid_scope");
                }
                else if (body.Count == 1 && body.First().Key is "addAgent" or "removeAgent")
                {
                    var agent = SessionWait.Text(body.First().Value);
                    if (agent is null || !AgentCatalog.IsValidName(agent)) throw new AccountError(400, "invalid_scope");
                    if (body.ContainsKey("addAgent")) addAgent = agent;
                    else removeAgent = agent;
                }
                else
                    (role, sessions, agents, assistant) = Access(body, invite: false);
            }
            object? outcome;
            try
            {
                outcome = await QueryAsync("SELECT foxwarm_edit_access($1,$2,$3,$4,$5,$6,$7,$8,$9)",
                    id, role, sessions, login?.Account, addSession, agents, assistant, addAgent, removeAgent);
            }
            catch (CommitOutcomeUnknownException) { Revoke(id, null, login); throw; }
            if (outcome is "denied") throw new AccountError(403, "not_a_member");
            if (outcome is "missing") throw new AccountError(404, "member_not_found");
            if (outcome is "full") throw new AccountError(400, "invalid_scope");
            if (outcome is "last") throw new AccountError(409, "last_admin");
            if (outcome is not "unchanged") Revoke(id, null, login, accessChanged: outcome is "changed");
        }
        return Results.NoContent();
    }
}
