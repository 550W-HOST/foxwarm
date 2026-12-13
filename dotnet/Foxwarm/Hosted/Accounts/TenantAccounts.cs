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
internal sealed class TenantAccounts(TenantDb db, Uri origin, string slug, int publicPort)
{
    private const string LoginPrefix = "fwlogin_";
    private readonly HashSet<Login> active = [];
    private readonly AccountRates rates = new();
    private long revision;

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

    internal sealed class Login(TenantAccounts owner, HttpContext context, Guid account, byte[] digest, bool fromCookie) : IDisposable
    {
        internal readonly Guid Account = account;
        internal readonly byte[] Digest = digest;
        internal readonly bool FromCookie = fromCookie;
        private IHttpRequestLifetimeFeature? lifetime = context.Features.GetRequiredFeature<IHttpRequestLifetimeFeature>();

        internal void Abort()
        {
            lock (this) lifetime?.Abort();
        }

        public void Dispose()
        {
            lock (owner.active) owner.active.Remove(this);
            lock (this) lifetime = null;
        }
    }

    internal async Task<Login?> AuthenticateAsync(HttpContext context)
    {
        var raw = Candidate(context.Request, out var fromCookie);
        if (!LooksLikeToken(raw)) return null;
        var digest = AccountSecrets.Hash(raw!);
        while (true)
        {
            long started;
            lock (active) started = revision;
            var account = await db.WriteAsync<Guid?>(async (tx, ct) =>
            {
                Guid account;
                bool touch;
                await using (var command = tx.Command("""
                    SELECT digest,account_id,foxwarm_member_role(account_id),last_used_at<=now()-interval '1 hour'
                    FROM tenant_login_tokens WHERE digest=$1 AND last_used_at>now()-interval '90 days'
                    """, digest))
                await using (var row = await command.ExecuteReaderAsync(ct))
                {
                    if (!await row.ReadAsync(ct) || !CryptographicOperations.FixedTimeEquals(digest, row.GetFieldValue<byte[]>(0))
                        || row.IsDBNull(2) || row.GetString(2) != "admin") return null;
                    account = row.GetGuid(1);
                    touch = row.GetBoolean(3);
                }
                if (touch) await tx.ExecuteAsync("UPDATE tenant_login_tokens SET last_used_at=now() WHERE digest=$1 AND last_used_at<=now()-interval '1 hour'", ct, digest);
                return account;
            }, token: context.RequestAborted);
            if (account is null) return null;
            lock (active)
            {
                // If a revocation crossed this lookup, the request must participate
                // in its abort or check again against the committed database state.
                if (started != revision) continue;
                var login = new Login(this, context, account.Value, digest, fromCookie);
                active.Add(login);
                context.Features.Set(login);
                return login;
            }
        }
    }

    private void Revoke(Guid account, byte[]? digest, Login? caller)
    {
        Login[] matches;
        lock (active)
        {
            revision++;
            matches = active.Where(item => item != caller && item.Account == account
                && (digest is null || CryptographicOperations.FixedTimeEquals(digest, item.Digest))).ToArray();
        }
        foreach (var match in matches) match.Abort();
    }

    internal void Register(WebApplication app)
    {
        app.MapGet("/api/auth/methods", () => AccountServer.Json(new JsonObject
        {
            ["accountsUrl"] = origin.GetLeftPart(UriPartial.Authority), ["tenant"] = slug,
            ["providers"] = new JsonArray("github", "google"),
        }));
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
    }

    private async Task MembersAsync(HttpContext context)
    {
        context.Response.Headers.CacheControl = "no-store";
        IResult result;
        try { result = await ChangeAsync(context); }
        catch (AccountError problem) { result = problem.Result; }
        catch (Exception e) when (e is JsonException or ArgumentException) { result = new AccountError(400, "invalid_request").Result; }
        catch (Npgsql.PostgresException e) when (e.SqlState == "23505") { result = new AccountError(409, "already_invited").Result; }
        await result.ExecuteAsync(context);
    }

    private Task<object?> QueryAsync(string sql, params object?[] parameters) => db.WriteAsync(async (tx, ct) =>
    {
        await using var command = tx.Command(sql, parameters);
        return await command.ExecuteScalarAsync(ct);
    });

    private async Task<IResult> ChangeAsync(HttpContext context)
    {
        var request = context.Request;
        var login = context.Features.Get<Login>();
        if (request.Method == "GET")
        {
            var value = (string)(await QueryAsync("SELECT foxwarm_members()::text"))!;
            return Results.Content(value, "application/json");
        }
        if (request.Method == "POST")
        {
            rates.Check("invite", context.Connection.RemoteIpAddress?.ToString() ?? "local", 60);
            rates.Check("invite", login?.Account.ToString() ?? "instance", 20);
            if (await JsonNode.ParseAsync(request.Body, cancellationToken: context.RequestAborted) is not JsonObject body
                || body.Count != 2 || SessionWait.Text(body["provider"]) is not ("github" or "google")
                || SessionWait.Text(body["value"]) is not { } raw) throw new AccountError(400, "invalid_invite");
            var provider = (string)body["provider"]!;
            var value = raw.Trim().ToLowerInvariant();
            if (provider == "github" ? value.Length > 39 || !TenantSlugs.IsValid(value) || value.Contains("--", StringComparison.Ordinal)
                : value.Length > 254 || !value.All(char.IsAscii) || !MailAddress.TryCreate(value, out var mail) || mail.Address != value)
                throw new AccountError(400, "invalid_invite");
            if (await QueryAsync("SELECT foxwarm_invite_member($1,$2,$3)", provider, value, login?.Account) is not Guid invite)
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
            object? outcome;
            try { outcome = await QueryAsync("SELECT foxwarm_remove_member($1)", id); }
            catch (CommitOutcomeUnknownException) { Revoke(id, null, login); throw; }
            if (outcome is "missing") throw new AccountError(404, "member_not_found");
            if (outcome is "last") throw new AccountError(409, "last_member");
            Revoke(id, null, login);
        }
        return Results.NoContent();
    }
}
