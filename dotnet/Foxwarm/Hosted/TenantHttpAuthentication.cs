using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Runtimes;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Hosted;

/// <summary>One serving generation's credential snapshot and live account logins.</summary>
internal sealed class TenantHttpAuthentication : IHttpAuthentication
{
    private readonly PgInstanceCredentials? credentials;
    private readonly TenantAccounts? accounts;
    private readonly TenantConnections? connections;
    private readonly string? reservedOperatorHost;

    // Every tenant serving the WebUI answers the sign-in page's methods request, with or without
    // account sign-in, so the page leaves out self-hosted guidance.
    private readonly bool signInMethods;

    internal TenantHttpAuthentication(
        IStorageContext storage,
        TenantServer? server,
        string? reservedOperatorHost,
        bool webUiEnabled
    )
    {
        this.reservedOperatorHost = reservedOperatorHost;
        credentials = storage.Credentials as PgInstanceCredentials;
        if (credentials is not null && credentials.CaptureVersionedHttp())
            Credential = new(credentials.Matches, credentials.DownloadKey!, credentials.Version, credentials.Revoked);

        if (server is null)
            return;
        PublicHost = new(server.PublicUrl, server.OwnsHostname, server.Slug, "tenant-" + server.TenantId);
        signInMethods = webUiEnabled;
        if (webUiEnabled && storage is PostgresStorageContext tenant
            && server is { AccountsOrigin: { } origin, Slug: { } slug })
        {
            accounts = new(tenant.Database, origin, slug, server.PublicUrl.Port);
            connections = tenant.Connections;
        }
    }

    public HttpCredential? Credential { get; }
    public HttpPublicHost? PublicHost { get; }

    public void UseReservedPaths(WebApplication app) =>
        app.Use(async (context, next) =>
        {
            if (context.Request.Path.StartsWithSegments(OperatorServer.Path)
                || OperatorListener.CanonicalHost(context.Request.Host.Host) == reservedOperatorHost)
                context.Response.StatusCode = StatusCodes.Status404NotFound;
            else
                await next();
        });

    public void Register(WebApplication app, WebUiAccess access)
    {
        if (signInMethods)
            app.MapGet(
                "/api/auth/methods",
                () => AccountServer.Json(accounts?.Methods() ?? new JsonObject { ["hosted"] = true })
            );
        accounts?.Register(app, access);
        connections?.Register(app);
    }

    public bool IsPublicAuthRoute(HttpRequest request) =>
        signInMethods && request.Method == "GET" && request.Path == "/api/auth/methods";

    public bool HasLoginCandidate(HttpRequest request) =>
        accounts is not null && TenantAccounts.HasCandidate(request);

    public bool LooksLikeLoginToken(string candidate) =>
        accounts is not null && TenantAccounts.LooksLikeToken(candidate);

    public async ValueTask<HttpLogin?> TryLoginAsync(HttpContext context)
    {
        if (accounts is not null && await accounts.AuthenticateAsync(context) is { } login)
            return new(login.Principal, login.FromCookie, login, login.Digest, () => !login.Revoked);
        return null;
    }

    public void TrackInstanceStream(HttpContext context)
    {
        // Legacy plaintext tokens can also be rotated to a new generation.
        if (credentials is null)
            return;
        var revoked = credentials.Revoked;
        // The front can start a bodyless response after the tenant HttpContext has been
        // disposed. Keep only features owned by the transport here.
        var upgrade = context.WebSockets.IsWebSocketRequest;
        var transfer = context.Request.Path.StartsWithSegments("/api/agent-transfers");
        var response = context.Features.GetRequiredFeature<IHttpResponseFeature>();
        var lifetime = context.Features.GetRequiredFeature<IHttpRequestLifetimeFeature>();
        context.Response.OnStarting(() =>
        {
            var type = response.Headers.ContentType.ToString();
            if (upgrade || type.StartsWith("text/event-stream", StringComparison.OrdinalIgnoreCase)
                || transfer && type.Equals("application/octet-stream", StringComparison.OrdinalIgnoreCase))
            {
                var registration = revoked.Register(lifetime.Abort);
                response.OnCompleted(static state => ((CancellationTokenRegistration)state).DisposeAsync().AsTask(), registration);
            }
            return Task.CompletedTask;
        });
    }

    public async ValueTask<IResult?> TryRedeemAsync(
        HttpContext context,
        JsonObject body,
        string? token,
        AccessConfiguration access
    )
    {
        if (accounts is not null && SessionWait.Text(body["grant"]) is { } grant)
            return await accounts.RedeemAsync(context, grant);
        if (Credential is null || token is null
            || !token.StartsWith(OperatorStore.SetupPrefix, StringComparison.Ordinal)
            || access.Authenticate(token) is not null)
            return null;
        context.Response.Headers.CacheControl = "no-store";
        var (outcome, accessToken) = await credentials!.RedeemAsync(token, context.RequestAborted);
        return outcome == "redeemed"
            ? Results.Ok(new JsonObject { ["success"] = true, ["instanceToken"] = accessToken })
            : Results.Json(new JsonObject { ["code"] = "setup_" + outcome }, JsonData.WebOptions, statusCode: 401);
    }

    public byte[]? LoginDigest(HttpContext context) => context.Features.Get<TenantAccounts.Login>()?.Digest;

    public Task<BrowserPrincipal?> PushPrincipalAsync(byte[] digest, CancellationToken token) =>
        accounts?.PushPrincipalAsync(digest, token) ?? Task.FromResult<BrowserPrincipal?>(null);

    public Task<JsonObject?> SignedInAccountAsync(HttpContext context) =>
        accounts?.SignedInAccountAsync(context) ?? Task.FromResult<JsonObject?>(null);

    public Task<IDisposable?> TrackPreviewAsync(HttpContext context, byte[] digest) =>
        accounts?.TrackPreviewAsync(context, digest) ?? Task.FromResult<IDisposable?>(null);
}
