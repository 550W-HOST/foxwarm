using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Schema;
using Foxwarm.Net;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Logging;

namespace Foxwarm.Hosted.Accounts;

internal sealed partial class AccountServer(AccountSite site, AccountStore store, Dictionary<string, AccountOAuth> providers, HttpAssets? assets = null, string? pagePrefix = null,
    CloudflareRegistration? cloudflare = null, GitHubRegistration? githubApp = null)
{
    private const string SessionCookie = "__Host-foxwarm_account";
    private const string FlowCookie = "__Host-foxwarm_oauth";
    private readonly AccountRates clients = new();
    private readonly AccountRates rates = new();
    private readonly string origin = site.Origin.GetLeftPart(UriPartial.Authority);

    internal static async Task<int> RunAsync(string[] args, TextWriter error)
    {
        if (args is not ["accounts", "serve"])
        {
            await error.WriteLineAsync("Usage: foxwarm accounts serve");
            return 2;
        }
        try
        {
            var bootstrap = HostedBootstrap.FromEnvironment();
            // Read just the public URLs and account settings. Platform model, storage
            // and tenant encryption keys need not be mounted on this process.
            var path = bootstrap.DeploymentConfigPath ?? throw new HostedBootstrapException("Set FOXWARM_DEPLOYMENT_CONFIG.");
            var root = ConfigurationYaml.Parse(DeploymentConfiguration.ReadText(path).TrimStart('\uFEFF'), "deployment configuration");
            var site = AccountSite.Read(root);
            var settings = root["accounts"]!.AsObject();
            if (settings.Any(pair => pair.Key is not ("port" or "url" or "github" or "google" or "trustedProxies" or "cloudflare" or "githubApp"))
                || SessionWait.Number(settings["port"]) is not { } port || port != Math.Truncate(port) || port is < 1 or > 65535)
                throw new InvalidDataException("accounts needs port (1..65535), url, github and google.");
            var endpoint = new IPEndPoint(IPAddress.Parse(HttpServerSettings.ListenAddress(root["bot"]?["httpHost"])), (int)port);
            await using var db = new PgDatabase(bootstrap.RequireDatabaseUrl(), "foxwarm-accounts");
            await SchemaMigrator.RequireCompatibleAsync(db);
            var store = new AccountStore(db, site);
            await store.CheckAsync(default);
            using var client = EgressHttp.Client(EgressPolicy.Unguarded, EgressPurpose.Deployment,
                new EgressHandlerOptions { UseCookies = false, AllowAutoRedirect = false }, timeout: TimeSpan.FromSeconds(15));
            client.MaxResponseContentBufferSize = 256 * 1024;
            var providers = new[] { "github", "google" }.ToDictionary(name => name, name => AccountOAuth.Load(name, settings, site.Origin, client));
            // The pages are fixed static files from the WebUI distribution, like the operator console.
            var dist = HttpAssets.WebUiDirectory(HostPaths.Capture());
            var server = new AccountServer(site, store, providers,
                dist is null ? null : new HttpAssets(Path.GetDirectoryName(dist)!), Path.GetFileName(dist) + "/accounts/",
                CloudflareRegistration.Read(settings, site.Origin), GitHubRegistration.Read(settings, site.Origin));
            var builder = WebApplication.CreateSlimBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseKestrel(options =>
            {
                options.AddServerHeader = false;
                options.Limits.MaxRequestBodySize = 16384;
                options.Listen(endpoint);
            });
            await using var app = builder.Build();
            app.Run(server.DispatchAsync);
            await app.StartAsync();
            var cleanup = server.CleanAsync(app.Lifetime.ApplicationStopping);
            await app.WaitForShutdownAsync();
            await cleanup;
            return 0;
        }
        catch (Exception failure) when (failure is HostedBootstrapException or InvalidDataException or SchemaIncompatibleException
            or IOException or UnauthorizedAccessException or Npgsql.NpgsqlException)
        {
            await error.WriteLineAsync(failure is Npgsql.NpgsqlException ? "Accounts database operation failed." : failure.Message);
            return failure is Npgsql.NpgsqlException ? 1 : 78;
        }
    }

    private async Task CleanAsync(CancellationToken token)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(5));
        try
        {
            do
            {
                try { await store.CleanAsync(token); }
                catch (Npgsql.NpgsqlException) { Console.Error.WriteLine("Accounts expiry cleanup failed."); }
            } while (await timer.WaitForNextTickAsync(token));
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }

    private static CookieOptions Cookie(TimeSpan lifetime) => new()
    {
        Path = "/", HttpOnly = true, Secure = true, SameSite = SameSiteMode.Lax, MaxAge = lifetime,
    };

    internal async Task DispatchAsync(HttpContext context)
    {
        var request = context.Request;
        var response = context.Response;
        response.Headers.CacheControl = "no-store";
        response.Headers["Referrer-Policy"] = "no-referrer";
        response.Headers.ContentSecurityPolicy = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";
        if (!site.Origin.IdnHost.Equals(request.Host.Host, StringComparison.OrdinalIgnoreCase)
            || (request.Host.Port ?? 443) != site.Origin.Port)
        {
            response.StatusCode = 404;
            return;
        }
        if (request.Method is "GET" or "HEAD" && Page(request.Path.Value) is { } page)
        {
            if (assets is null)
            {
                response.StatusCode = 404;
                return;
            }
            // Avatars come from the identity providers' image hosts; the favicon is a data URL.
            response.Headers.ContentSecurityPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src https: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
            response.Headers.XContentTypeOptions = "nosniff";
            await assets.ServeAsync(context, pagePrefix + page);
            return;
        }
        try
        {
            if (request.Method is not ("GET" or "HEAD") && !string.Equals(request.Headers.Origin.ToString(), origin, StringComparison.OrdinalIgnoreCase))
                throw new AccountError(403, "invalid_origin");
            var result = await RouteAsync(context, context.RequestAborted);
            await result.ExecuteAsync(context);
        }
        catch (AccountError e) { await e.Result.ExecuteAsync(context); }
        catch (Exception e) when (e is JsonException or ArgumentException)
        {
            await new AccountError(400, "invalid_request").Result.ExecuteAsync(context);
        }
        catch (Npgsql.NpgsqlException)
        {
            await new AccountError(503, "unavailable").Result.ExecuteAsync(context);
        }
    }

    private async Task<IResult> RouteAsync(HttpContext context, CancellationToken token)
    {
        var request = context.Request;
        var response = context.Response;
        var client = site.ClientKey(context);
        var cookie = request.Cookies[SessionCookie];
        Task<Guid?> Session(string? provider = null) => cookie is { Length: 43 } ? store.SessionAsync(cookie, provider, token) : Task.FromResult<Guid?>(null);
        string? Query(string name) => request.Query[name].Count switch
        {
            0 => null, 1 => request.Query[name][0], _ => throw new AccountError(400, "invalid_request"),
        };
        void Limit(string route, Guid id) => rates.Check(route, id.ToString(), route == "apply" ? 5 : 30);
        var path = (request.Path.Value ?? "").Split('/');
        switch (request.Method, path)
        {
            case ("GET", ["", "connections", var service, "start" or "callback"]) when Registration(service) is not null:
                return ConnectionPage(response);
            case ("POST", ["", "connections", var service, "start" or "callback"]) when Registration(service) is not null:
            {
                clients.Check("connection", client, 120);
                var account = await Session() ?? throw new AccountError(401, "connection_signin_required");
                Limit("connection", account);
                return await ConnectionAsync(context, Registration(service)!, account, path[3] == "callback", token);
            }
            case ("GET", ["", "signin"]):
            {
                clients.Check("signin", client, 120);
                var provider = Query("provider") ?? "";
                if (!providers.TryGetValue(provider, out var oauth)) throw new AccountError(400, "invalid_provider");
                var slug = Query("tenant");
                var host = Query("host");
                if (slug is not null) _ = site.Target(slug, host);
                else if (host is not null) throw new AccountError(400, "invalid_tenant");
                var destination = new JsonObject { ["tenant"] = slug, ["host"] = host, ["return"] = AccountSite.ReturnPath(Query("return")) };
                if (await Session(provider) is { } account)
                {
                    Limit("signin", account);
                    return Results.Redirect(await store.GrantAsync(account, destination, token));
                }
                var state = AccountSecrets.New();
                var verifier = AccountSecrets.New();
                await store.StartAsync(provider, state, verifier, destination, token);
                response.Cookies.Append(FlowCookie, verifier, Cookie(TimeSpan.FromMinutes(10)));
                return Results.Redirect(oauth.Start(state, verifier));
            }
            case ("GET", ["", "auth", var provider, "callback"]) when providers.ContainsKey(provider):
            {
                clients.Check("callback", client, 120);
                if (request.Cookies[FlowCookie] is not { Length: 43 } verifier || Query("state") is not { Length: 43 } state)
                    throw new AccountError(400, "invalid_state");
                var destination = await store.ConsumeAsync(provider, state, verifier, token);
                response.Cookies.Delete(FlowCookie, Cookie(TimeSpan.Zero));
                if (Query("code") is not { Length: > 0 } code) throw new AccountError(400, "authorization_denied");
                AccountProfile profile;
                try { profile = await providers[provider].ExchangeAsync(code, verifier, token); }
                catch (Exception e) when (e is HttpRequestException or JsonException or FormatException or ArgumentException or TaskCanceledException)
                { throw AccountOAuth.Failed(); }
                rates.Check("callback", provider + ":" + profile.Subject, 30);
                var session = AccountSecrets.New();
                var account = await store.SignInAsync(profile, session, token);
                response.Cookies.Append(SessionCookie, session, Cookie(TimeSpan.FromDays(30)));
                return Results.Redirect(await store.GrantAsync(account, destination, token));
            }
            case ("POST", ["", "api", "signout"]):
                if (cookie is { Length: 43 }) await store.SignOutAsync(cookie, token);
                response.Cookies.Delete(SessionCookie, Cookie(TimeSpan.Zero));
                return Results.NoContent();
            case ("GET", ["", "api", "me"]):
                return Json(await store.MeAsync(await Session() ?? throw new AccountError(401, "unauthorized"), token));
            case ("POST", ["", "api", "applications"]):
            {
                clients.Check("apply", client, 30);
                var account = await Session() ?? throw new AccountError(401, "unauthorized");
                Limit("apply", account);
                var body = await JsonNode.ParseAsync(request.Body, cancellationToken: token) as JsonObject ?? throw new AccountError(400, "invalid_request");
                return Json(await store.ApplyAsync(account, body, token), 201);
            }
            case ("GET", ["", "api", "spaces", var slug, "enter"]):
            {
                clients.Check("signin", client, 120);
                var account = await Session() ?? throw new AccountError(401, "unauthorized");
                Limit("signin", account);
                var destination = new JsonObject { ["tenant"] = slug, ["return"] = AccountSite.ReturnPath(Query("return")) };
                return Results.Redirect(await store.GrantAsync(account, destination, token));
            }
            default: return Results.NotFound();
        }
    }

    private static string? Page(string? path) => path switch
    {
        "/" => "index.html",
        "/accounts/accounts.js" => "accounts.js",
        "/accounts/accounts.css" => "accounts.css",
        _ => null,
    };

    internal static IResult Json(JsonObject value, int status = 200) => Results.Content(value.ToJsonString(), "application/json", statusCode: status);
}
