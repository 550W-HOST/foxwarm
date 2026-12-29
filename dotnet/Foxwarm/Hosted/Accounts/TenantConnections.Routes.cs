using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;

namespace Foxwarm.Hosted.Accounts;

internal sealed partial class TenantConnections
{
    private const string Prefix = "/api/setup/connections/";
    private static CookieOptions Cookie(TimeSpan life) => new()
    {
        Path = "/", Secure = true, HttpOnly = true, SameSite = SameSiteMode.Lax, MaxAge = life,
    };

    internal void Register(WebApplication app)
    {
        if (cloudflare is not null) Map("cloudflare");
        if (github is not null) Map("github");
        void Map(string provider)
        {
            app.MapGet(Prefix + provider, DispatchAsync);
            foreach (var action in new[] { "authorize", "complete", "confirm", "cancel", "update", "disconnect" })
                app.MapPost(Prefix + provider + "/" + action, DispatchAsync);
            if (provider == "github")
            {
                app.MapPost(Prefix + provider + "/installations", DispatchAsync);
                app.MapPost(Prefix + provider + "/repositories", DispatchAsync);
            }
        }
    }

    // As with Members, the enclosing WebUI gate admits administrators only.
    // A new OAuth grant additionally needs an account login on both origins.
    internal async Task DispatchAsync(HttpContext context)
    {
        context.Response.Headers.CacheControl = "no-store";
        IResult result;
        try { result = AccountServer.Json(await HandleAsync(context)); }
        catch (AccountError error) { result = error.Result; }
        catch (Exception error) when (error is JsonException or ArgumentException or FormatException)
        { result = new AccountError(400, "invalid_request").Result; }
        catch (Exception error) when (error is Npgsql.NpgsqlException or TenantFencedException or CommitOutcomeUnknownException)
        { result = new AccountError(503, "unavailable").Result; }
        await result.ExecuteAsync(context);
    }

    private static AccountError InvalidRequest() => new(400, "invalid_request");

    private async Task<JsonObject> HandleAsync(HttpContext context)
    {
        var request = context.Request;
        var login = context.Features.Get<TenantAccounts.Login>();
        if (login is not null && (login.Principal.Role != "admin" || login.Revoked)) throw new AccountError(403, "admin_required");
        ConnectionRegistration registration = request.Path.StartsWithSegments(Prefix + "github", StringComparison.OrdinalIgnoreCase)
            ? GitHub.Registration : Client.Registration;
        var provider = registration.Provider;
        if (request.Method == "GET") return List(login is not null, provider);
        if (!string.Equals(request.Headers.Origin.ToString(), "https://" + request.Host.Value, StringComparison.OrdinalIgnoreCase))
            throw new AccountError(403, "invalid_origin");
        if (!request.HasJsonContentType() || await JsonNode.ParseAsync(request.Body, cancellationToken: context.RequestAborted) is not JsonObject body)
            throw InvalidRequest();
        var action = request.Path.Value!.Split('/')[^1];
        Guid Id(string key) => Guid.TryParseExact(SessionWait.Text(body[key]), "D", out var id) ? id : throw InvalidRequest();
        string[] Names() => body["agents"] is JsonArray { Count: <= 256 } names
            ? names.Select(item => SessionWait.Text(item) is { } name && AgentCatalog.IsValidName(name) ? name : throw InvalidRequest()).ToArray()
            : throw InvalidRequest();
        if (action == "update")
        {
            if (body.Any(p => p.Key is not ("id" or "version" or "agents" or "paused"))
                || !body.ContainsKey("agents") && !body.ContainsKey("paused")
                || body.ContainsKey("paused") && body["paused"]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False)) throw InvalidRequest();
            return Change(login, provider, Id("id"), Id("version"), body.ContainsKey("agents") ? Names() : null, (bool?)body["paused"]);
        }
        if (action == "disconnect") return await DisconnectAsync(login, provider, Id("id"), Id("version"));
        if (login is null) throw new AccountError(403, "account_required");
        rates.Check(action, login.Account.ToString(), 30);
        var host = request.Host.Host.ToLowerInvariant();
        switch (action)
        {
            case "authorize":
                return Start(context, login, registration, host, body.Count == 0 ? null : Id("id"), body.Count == 0 ? null : Id("version"));
            case "complete":
                if (SessionWait.Text(body["ticket"]) is not { Length: 43 } ticket) throw InvalidRequest();
                return await CompleteAsync(context, login, registration, host, ticket);
            case "installations" or "repositories" or "confirm" when provider == "github":
                return await SelectGitHubAsync(login, action, Id("candidate"), body, action == "confirm" ? Names() : [], context.RequestAborted);
            case "confirm":
                return Confirm(login, provider, Id("candidate"), SessionWait.Text(body["accountId"]) ?? throw InvalidRequest(), Names());
            case "cancel":
                return Confirm(login, provider, Id("candidate"), null, []);
            default: throw InvalidRequest();
        }
    }

    private static void RequireLogin(PgTx tx, TenantAccounts.Login login, Guid? expected = null)
    {
        if (login.Revoked || Authority(tx, login.Account) is not Guid authority || expected is not null && expected != authority
            || tx.Scalar("SELECT 1 FROM tenant_login_tokens WHERE digest=$1 AND account_id=$2", login.Digest, login.Account) is null)
            throw new AccountError(403, "admin_required");
    }

    private JsonObject Start(HttpContext context, TenantAccounts.Login login, ConnectionRegistration registration, string host, Guid? prior, Guid? version)
    {
        var verifier = AccountSecrets.New();
        var ticket = AccountSecrets.New();
        var cookie = "__Host-foxwarm_" + registration.Provider;
        db.Write(tx =>
        {
            RequireLogin(tx, login);
            if (prior is { } id) CheckVersion(Get(tx, id, registration.Provider), version!.Value);
            return tx.Scalar("SELECT foxwarm_begin_provider_connection($1,$2,$3,$4,$5,$6,$7,$8,$9)", login.Account, host,
                AccountSecrets.Hash(ticket), registration.Identity, AccountSecrets.Challenge(verifier), login.Digest, prior, version, registration.Provider);
        });
        context.Response.Cookies.Append(cookie, verifier, Cookie(TimeSpan.FromMinutes(11)));
        return new() { ["url"] = new Uri(registration.Origin, registration.PathPrefix + "/start#ticket=" + ticket).AbsoluteUri };
    }

    private async Task<JsonObject> CompleteAsync(HttpContext context, TenantAccounts.Login login, ConnectionRegistration registration, string host, string ticket)
    {
        var cookie = "__Host-foxwarm_" + registration.Provider;
        if (context.Request.Cookies[cookie] is not { Length: 43 } verifier) throw new AccountError(400, "invalid_ticket");
        var claimed = db.Write(tx =>
        {
            using var command = tx.Command("SELECT * FROM foxwarm_claim_provider_connection($1,$2,$3,$4,$5,$6,$7)", login.Account, host,
                AccountSecrets.Hash(ticket), registration.Identity, AccountSecrets.Challenge(verifier), login.Digest, registration.Provider);
            using var reader = command.ExecuteReader();
            if (!reader.Read()) throw new AccountError(400, "invalid_ticket");
            return (Code: reader[0] as string, Replacement: reader[1] as Guid?, Authority: reader.GetGuid(2), Prior: reader[3] as Guid?);
        });
        context.Response.Cookies.Delete(cookie, Cookie(TimeSpan.Zero));
        if (claimed.Code is null) throw new AccountError(400, "authorization_denied");
        var token = context.RequestAborted;
        var id = Guid.NewGuid();
        var candidate = new Connection(login.Account, claimed.Authority, registration.Identity, [], null,
            new(login.Digest, claimed.Replacement, claimed.Prior), null, [], Guid.NewGuid());
        JsonObject result;
        if (registration.Provider == "github")
        {
            var grant = await GitHub.ExchangeAsync(claimed.Code, verifier, token);
            candidate = candidate with { GitHub = grant };
            result = await InstallationChoicesAsync(grant, token);
        }
        else
        {
            var grant = await Client.ExchangeAsync(claimed.Code, verifier, token);
            candidate = candidate with { Accounts = await Client.AccountsAsync(grant, claimed.Code, token), Grant = grant };
            result = new() { ["accounts"] = Choices(candidate), ["expiresAt"] = grant.Expires, ["refreshable"] = grant.Refresh is not null };
        }
        db.Write(tx =>
        {
            RequireLogin(tx, login, claimed.Authority);
            tx.Execute("DELETE FROM tenant_connections WHERE pending_until<=now()");
            Save(tx, id, candidate);
            return true;
        });
        result["candidate"] = id;
        result["replaces"] = claimed.Replacement;
        return result;
    }

    private Connection Pending(PgTx tx, TenantAccounts.Login login, string provider, Guid id)
    {
        var value = Get(tx, id, provider, candidate: true);
        if (value.Pending is not { } pending || value.Creator != login.Account
            || !CryptographicOperations.FixedTimeEquals(pending.Login, login.Digest)) throw new AccountError(403, "invalid_candidate");
        RequireLogin(tx, login, value.Authority);
        return value;
    }

    private JsonObject Confirm(TenantAccounts.Login login, string provider, Guid id, string? account, string[] names,
        GitHubGrant? selected = null, Dictionary<string, long>? previousAgents = null) => db.Write(tx =>
    {
        var value = Pending(tx, login, provider, id);
        var pending = value.Pending!;
        tx.Execute("DELETE FROM tenant_connections WHERE id=$1", id);
        if (account is null) return new JsonObject();
        if (ReconnectReason(tx, id, value) is not (null or "insufficient_lifetime")) throw new AccountError(409, "reconnect_required");
        if (selected is null && !value.Accounts.Any(item => item.Id == account)) throw new AccountError(400, "invalid_account");
        if (pending.Replacement is { } target) CheckVersion(Get(tx, target, provider), pending.PriorVersion!.Value);
        var agents = SelectAgents(tx, names);
        if (previousAgents is not null && agents.Any(p => previousAgents[p.Key] != p.Value)) throw new AccountError(409, "invalid_agent");
        var saved = value with { Account = account, Pending = null, Agents = agents, GitHub = selected };
        var connectionId = pending.Replacement ?? id;
        Save(tx, connectionId, saved);
        return Summary(tx, connectionId, saved, Agents(tx));
    });
}
