using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.ChatGpt;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.AspNetCore.Server.Kestrel.Transport.Sockets;

namespace Foxwarm;

internal sealed class HttpServer
{
    internal static bool IsBrandAsset(PathString path) =>
        path.Value
            is "/favicon.svg"
                or "/favicon-32x32.png"
                or "/favicon-64x64.png"
                or "/favicon-128x128.png"
                or "/icon.svg"
                or "/icon-192.png"
                or "/icon-512.png"
                or "/icon-maskable-192.png"
                or "/icon-maskable-512.png"
                or "/apple-touch-icon.png"
                or "/manifest.json";

    public WebApplication App { get; }
    internal McpInboundHttp InboundMcp { get; }
    internal bool WebUiEnabled { get; }
    internal Channels.WebUi.WebUiDownloadSignatures Downloads { get; }
    internal Foxwarm.Previews.PreviewHttp? Previews { get; }

    public HttpServer(
        string[] args,
        int port,
        string apiToken,
        string? distRoot,
        SessionManager sessions,
        Foxwarm.Terminal.TerminalRegistry? terminals,
        PublicWebAddress? publicAddress = null,
        bool? webUiEnabled = null,
        string bindAddress = "127.0.0.1",
        bool desktop = false,
        TimeSpan? shutdownTimeout = null,
        Microsoft.AspNetCore.Hosting.Server.IServer? server = null,
        bool shutdownAvailable = true,
        IHttpAuthentication? authentication = null,
        MainPhaseTimeline? phases = null
    )
    {
        var address = publicAddress ?? PublicWebAddress.Capture(port, bindAddress: bindAddress);
        var publicHost = authentication?.PublicHost;
        var publicOriginOnly = sessions.Capabilities.PublicOriginOnly;
        var cookieOrigin = address.HasConfiguredOrigin ? new Uri(address.Origin)
            : publicHost?.Origin ?? (publicOriginOnly ? new Uri(address.Origin) : null);
        // Preview hosts are never an origin of this installation, whatever else matches.
        var previewDomain = sessions.Models.ConfigurationOwner?.PreviewDomain;
        var credential = authentication?.Credential;
        var signingKey = credential?.SigningKey ?? apiToken;
        Func<string, bool> matches = credential?.Matches ?? (candidate => apiToken.Length > 0 && Equal(candidate, apiToken));
        Downloads = new(signingKey);
        var accessConfiguration =
            sessions.Models.ConfigurationOwner?.Access ?? new AccessConfiguration(new JsonObject());
        if (credential is not null) accessConfiguration.ReserveInstanceVerifier(matches);
        else accessConfiguration.ReserveInstanceToken(apiToken);
        var access = new WebUiAccess(new SessionRuntime(sessions), accessConfiguration);
        access.Start();
        WebUiEnabled =
            webUiEnabled ?? HttpServerSettings.Enabled(sessions.Models.ConfigurationOwner);
        var signInEnabled = WebUiEnabled || credential is not null;
        var browserCookie = credential is not null ? null : Convert
            .ToHexString(
                HMACSHA256.HashData(
                    Encoding.UTF8.GetBytes(apiToken),
                    Encoding.UTF8.GetBytes("foxwarm-experiment-cookie-v1")
                )
            )
            .ToLowerInvariant();
        phases?.Mark("httpAccess");
        var builder = WebApplication.CreateBuilder(
            new WebApplicationOptions
            {
                Args = HostArguments(args),
                ContentRootPath =
                    sessions.Models.ConfigurationOwner?.Paths.ApplicationRoot
                    ?? AppContext.BaseDirectory,
            }
        );
        // Node authentication uses Source-compatible query credentials. Do not log request URLs.
        builder.Logging.AddFilter("Microsoft.AspNetCore.Hosting.Diagnostics", LogLevel.Warning);
        builder.WebHost.UseUrls($"http://{HttpServerSettings.UrlHost(bindAddress)}:{port}");
        var networkEndpoints = new Foxwarm.Nodes.NetworkEndpoints();
        ((IConfigurationBuilder)builder.Configuration).Add(networkEndpoints);
        if (desktop)
            builder.WebHost.UseSockets(options =>
                options.CreateBoundListenSocket = endpoint =>
                {
                    try
                    {
                        return SocketTransportOptions.CreateDefaultBoundListenSocket(endpoint);
                    }
                    catch (SocketException error)
                        when (error.SocketErrorCode == SocketError.AddressAlreadyInUse)
                    {
                        // Retry only the socket bind, not host or Session initialization.
                        return SocketTransportOptions.CreateDefaultBoundListenSocket(
                            new IPEndPoint(IPAddress.Loopback, 0)
                        );
                    }
                }
            );
        builder.Logging.ClearProviders();
        if (server is not null)
        {
            // A tenant runtime of a multi-tenant replica: no listener of its own, and the
            // replica alone owns the process signals.
            builder.Services.AddSingleton(server);
            builder.Services.AddSingleton<
                Microsoft.Extensions.Hosting.IHostLifetime,
                HostControlledLifetime
            >();
        }
        if (shutdownTimeout is { } timeout)
            builder.Services.Configure<Microsoft.Extensions.Hosting.HostOptions>(options =>
                options.ShutdownTimeout = timeout
            );
        builder.WebHost.ConfigureKestrel(server =>
            server.Limits.MaxRequestBodySize = 2 * 1024 * 1024
        );
        builder.Services.ConfigureHttpJsonOptions(options =>
        {
            options.SerializerOptions.Encoder = JsonText.Encoder;
            options.SerializerOptions.TypeInfoResolver = MainJsonContext.Default;
            options.SerializerOptions.Converters.Add(new Foxwarm.Images.ImageTransportConverter());
        });
        builder.Services.Configure<Microsoft.AspNetCore.Http.Features.FormOptions>(options =>
            options.MultipartBodyLengthLimit = 51L * 1024 * 1024
        );
        builder.Services.AddSingleton<
            IResponseCompressionProvider,
            HttpResponseCompressionProvider
        >();
        builder.Services.AddResponseCompression(options =>
        {
            options.EnableForHttps = true;
            options.MimeTypes = ResponseCompressionDefaults.MimeTypes.Append("image/svg+xml");
            options.ExcludedMimeTypes = ["text/event-stream"];
        });
        InboundMcp = new(accessConfiguration, new McpInboundCatalog(sessions));
        builder.Services.AddSingleton<IHostedService>(InboundMcp);
        var previewsEnabled = previewDomain is not null && WebUiEnabled;
        if (previewsEnabled)
            builder.Services.AddHttpForwarder();
        phases?.Mark("httpBuilder");
        var app = builder.Build();
        phases?.Mark("httpBuild");
        Foxwarm.Previews.PreviewHttp? previewHttp = null;
        if (previewsEnabled)
        {
            var origin = cookieOrigin ?? new Uri(address.Origin);
            var previewService = new Foxwarm.Previews.PreviewService(
                sessions,
                new(
                    previewDomain!, origin, origin.GetLeftPart(UriPartial.Authority) + address.CookiePath,
                    publicHost?.Slug, publicHost?.Identity ?? "file", signingKey, credential?.Version ?? 0
                ),
                listening => Foxwarm.Nodes.LoopbackListeners.OwnPorts().Contains(listening)
                    || listening == port
                    || app.Urls.Any(url => Uri.TryCreate(url.Replace("*", "localhost").Replace("+", "localhost"), UriKind.Absolute, out var bound) && bound.Port == listening)
            );
            bool IsCredential(string candidate) =>
                authentication?.LooksLikeLoginToken(candidate) == true
                || matches(candidate)
                || WebUiEnabled && accessConfiguration.Authenticate(candidate) is not null;
            previewHttp = new(
                previewService,
                app.Services.GetRequiredService<Yarp.ReverseProxy.Forwarder.IHttpForwarder>(),
                IsCredential,
                authentication,
                sessions.Capabilities.Limits?.UploadBytes ?? 1024L * 1024 * 1024
            );
            sessions.Previews = previewService;
            app.Lifetime.ApplicationStopped.Register(previewHttp.Dispose);
        }
        Previews = previewHttp;
        app.Lifetime.ApplicationStopped.Register(access.Dispose);
        // Without a master Node the workbench serves only the tenant's Nodes, and its per-Node
        // workspaces are a state document instead of files under the data directory.
        var code = WebUiEnabled && sessions.Capabilities.CodeWorkbench
            ? new Foxwarm.Code.CodeWorkbench(
                sessions,
                address,
                true // The extension also serves advertised remote PTYs on non-PTY Main hosts.
            )
            : null;
        phases?.Mark("httpCode");
        app.Lifetime.ApplicationStopping.Register(sessions.BeginShutdown);
        app.Use(HttpRequestTrace.InvokeAsync);
        app.Use(
            async (context, next) =>
            {
                var path = context.Request.Path;
                var pathBase = context.Request.PathBase;
                if (
                    address.Prefix.HasValue
                    && path.StartsWithSegments(
                        address.Prefix,
                        StringComparison.Ordinal,
                        out var rest
                    )
                )
                {
                    context.Request.PathBase = pathBase + address.Prefix;
                    context.Request.Path = rest;
                }
                try
                {
                    await next();
                }
                finally
                {
                    context.Request.Path = path;
                    context.Request.PathBase = pathBase;
                }
            }
        );
        authentication?.UseReservedPaths(app);
        app.UseRouting();
        app.UseWebSockets(
            new WebSocketOptions
            {
                KeepAliveInterval = TimeSpan.FromSeconds(30),
                KeepAliveTimeout = TimeSpan.FromSeconds(10),
            }
        );
        // The tenant's request rate and WebSocket limits (none in file mode).
        // A preview host serves only the preview routes: nothing below ever sees it. Preview
        // traffic is bounded by the tenant's preview stream limit rather than its API request
        // rate: a dev server's page load alone can exceed the API burst.
        if (previewHttp is { } previewRoutes)
            app.Use(async (context, next) =>
            {
                if (previewRoutes.Owns(context))
                {
                    HttpRequestTrace.MarkProxy();
                    await previewRoutes.HandleAsync(context);
                }
                else
                    await next();
            });
        if (sessions.Admission is { } admission)
            app.Use((context, next) => Foxwarm.Limits.RequestLimits.InvokeAsync(context, admission, next));
        app.UseResponseCompression();
        accessConfiguration.AcpRuntimeAvailable = !sessions.NodeProviders.HasProvider(AcpBinding.Provider);
        app.Lifetime.ApplicationStopping.Register(() => accessConfiguration.AcpRuntimeAvailable = false);
        var pairing = WebUiEnabled && sessions.Models.ConfigurationOwner is { } configuration
            ? new AcpPairing(sessions, configuration) : null;
        if (pairing is not null)
            app.MapMethods("/api/acp/editors", ["GET", "POST"], async (HttpContext context) =>
                await (await pairing.ManageAsync(context)).ExecuteAsync(context));
        app.Use(async (context, next) =>
        {
            if (context.Request.Path == AcpWire.PairRoute && pairing is not null)
                await pairing.AcceptAsync(context, app.Lifetime.ApplicationStopping);
            else if (context.Request.Path == AcpWire.Route)
            {
                if (pairing is not null)
                    await pairing.AwaitInstallAsync(context);
                await AcpEditorConnection.AcceptAsync(context, sessions, accessConfiguration, app.Lifetime.ApplicationStopping);
            }
            else
                await next();
        });
        var resources = new HttpAssets(sessions.Models.ConfigurationOwner?.Paths.ResourceRoot ?? AppContext.BaseDirectory);
        var dist = WebUiEnabled && distRoot is not null ? new HttpAssets(Path.GetDirectoryName(distRoot)!) : null;
        app.Use(
            async (context, next) =>
            {
                if (
                    context.Request.Path == "/runtime/mcp"
                    || context.Request.Path == "/mcp"
                    || context.Request.Path == "/node_ws"
                    || Foxwarm.Nodes.NodeConnectionHub.IsShellPath(context.Request.Path)
                    || context.Request.Path.StartsWithSegments("/node/transfer")
                    || Foxwarm.Nodes.NodeBootstrap.IsPublicPath(context.Request.Path)
                    || McpOAuthRoutes.IsPublic(context.Request)
                    || ChatGptRoutes.IsPublic(context.Request)
                    || code?.IsCapabilityRequest(context) == true
                    || McpNodeFileDownload.IsRequest(context.Request)
                        && authentication?.HasLoginCandidate(context.Request) != true
                        && !context.Request.Query.ContainsKey("sessionId")
                    || WebhookHttp.IsRequest(context.Request.Path)
                )
                {
                    await next();
                    return;
                }
                if (
                    WebUiEnabled
                    && distRoot is not null
                    && !context.Request.Path.HasValue
                    && context.Request.PathBase.HasValue
                    && context.Request.Method == "GET"
                )
                {
                    context.Response.Redirect(address.CookiePath + context.Request.QueryString);
                    return;
                }
                if (
                    signInEnabled
                    && context.Request.Path == "/api/auth"
                    && context.Request.Method == "POST"
                )
                {
                    await next();
                    return;
                }
                // Worker updates must keep working after a login expires. Serve only
                // these two fixed, credential-free scripts, never a login document.
                if (dist is not null && context.Request.Method == "GET"
                    && context.Request.Path.Value is "/push/worker.js" or "/sw.js")
                {
                    context.Response.Headers.CacheControl = "no-cache";
                    await dist.ServeAsync(context, Path.GetFileName(distRoot) + context.Request.Path.Value);
                    return;
                }
                if (authentication?.IsPublicAuthRoute(context.Request) == true)
                {
                    await next();
                    return;
                }
                var admin = Authorized(context.Request, matches, browserCookie, out var adminCookie);
                HttpLogin? login = null;
                if (admin)
                    authentication?.TrackInstanceStream(context);
                else if (authentication is not null)
                    login = await authentication.TryLoginAsync(context);
                using var lease = login?.Lease;
                var principal = admin ? BrowserPrincipal.Instance : login?.Principal;
                var scoped = principal is null && WebUiEnabled ? access.Authenticate(context) : null;
                if (scoped is not null) principal = scoped.Principal;
                if (login is { Principal.Administrator: false } account)
                    scoped = access.Scope(context, account.Principal, Convert.ToHexString(account.Digest), account.FromCookie, account.Current);
                if (principal is not null) context.Features.Set(principal);
                if ((adminCookie || login?.FromCookie == true || scoped?.FromCookie == true)
                    && (context.WebSockets.IsWebSocketRequest || context.Request.Method is "POST" or "PUT" or "PATCH" or "DELETE")
                    && !await CookieOriginAllowedAsync(context, cookieOrigin, publicOriginOnly, publicHost?.OwnsHostname, previewDomain))
                {
                    context.Response.StatusCode = StatusCodes.Status403Forbidden;
                    await context.Response.WriteAsync("Cross-origin request refused.");
                    return;
                }
                var staticEntry =
                    WebUiEnabled
                    && distRoot is not null
                    && context.Request.Method == "GET"
                    && (
                        context.Request.Path == "/"
                        || previewHttp is not null && context.Request.Path == Foxwarm.Previews.PreviewHttp.EnterPage
                        || context.Request.Path == "/login.html"
                        || context.Request.Path.StartsWithSegments("/assets")
                    );
                if (staticEntry && (principal is null || context.Request.Path == "/login.html"))
                {
                    context.Response.ContentType = "text/html; charset=utf-8";
                    context.Response.Headers.ContentSecurityPolicy = "frame-ancestors 'self'";
                    context.Response.Headers.CacheControl = "no-store";
                    await resources.ServeAsync(context, "packages/webui/login.html");
                    return;
                }
                var resource = WebUiEnabled && Downloads.Authorizes(context);
                // A restored Code frame is a document navigation. Keep the API error
                // contract for fetches, including file and terminal requests.
                async Task DeniedAsync(int status, JsonObject error)
                {
                    context.Response.StatusCode = status;
                    if (code is not null && context.Request.Headers.Accept.ToString().Contains("text/html")
                        && (context.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText == Foxwarm.Code.CodeWorkbench.RoutePath)
                    {
                        context.Response.Headers.CacheControl = "no-store";
                        context.Response.ContentType = "text/html; charset=utf-8";
                        await context.Response.WriteAsync(code.UnavailableHtml(context, denied: true));
                        return;
                    }
                    await context.Response.WriteAsJsonAsync(error);
                }
                if (principal is null && !resource)
                {
                    await DeniedAsync(401, new JsonObject { ["error"] = "Unauthorized" });
                    return;
                }
                if (!resource && !principal!.AllowsRoute(context))
                {
                    await DeniedAsync(403, new JsonObject { ["error"] = "Forbidden" });
                    return;
                }
                if (scoped is not null && !resource)
                {
                    try
                    {
                        if (WebUIChannel.RouteIdentity(context.Request) is { } requested)
                        {
                            scoped.Bind(requested);
                            // The Simple-mode subtree is another catalog view: its root may be chat-only.
                            if (WebUiAccess.WorkRoute(context) && (context.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText != "/api/sessions/{id}/subtree")
                                scoped.RequireWork(requested);
                        }
                        using var tracked = access.Track(context, scoped);
                        scoped.Require();
                        await MemberNodeAccess.InvokeAsync(context, scoped, sessions, next);
                    }
                    catch (WebUiAccessException) when (!context.Response.HasStarted)
                    {
                        await DeniedAsync(403,
                            new JsonObject
                            {
                                ["error"] = "Session access denied.",
                                ["code"] = "WEBUI_SESSION_NOT_ALLOWED",
                            }
                        );
                    }
                    return;
                }
                await next();
            }
        );
        if (dist is not null && distRoot is not null)
        {
            var prefix = Path.GetFileName(distRoot) + "/";
            // A cold WebUI loads its chunks and editor workers independently of tenant API traffic.
            app.MapMethods(
                "/assets/{**path}",
                ["GET", "HEAD"],
                (HttpContext context) => dist.ServeAsync(
                    context, prefix + context.Request.Path.Value!.TrimStart('/'), immutableIfHashed: true
                )
            ).DisableRateLimiting();
            app.Use(async (context, next) =>
            {
                var path = context.Request.Path;
                if (context.Request.Method is not "GET" and not "HEAD")
                {
                    await next();
                    return;
                }
                if (path != "/manifest.json" && IsBrandAsset(path))
                {
                    context.Response.Headers.CacheControl = "private, no-cache";
                    await dist.ServeAsync(context, prefix + path.Value!.TrimStart('/'));
                    return;
                }
                if (context.Request.Method == "GET" && path == "/manifest.json" && dist.Exists(prefix + "manifest.json"))
                {
                    var manifest = JsonNode.Parse(await dist.ReadTextAsync(prefix + "manifest.json", context.RequestAborted))!.AsObject();
                    var color = context.Request.Cookies["foxwarm_canvas"];
                    if (color is not null && (color.Length == 6 || color.Length == 8) && color.All(Uri.IsHexDigit))
                    {
                        manifest["theme_color"] = "#" + color;
                        manifest["background_color"] = "#" + color;
                    }
                    context.Response.Headers.CacheControl = "private, no-store";
                    context.Response.Headers.Vary = "Cookie";
                    context.Response.ContentType = "application/manifest+json";
                    await context.Response.WriteAsync(manifest.ToJsonText(), context.RequestAborted);
                    return;
                }
                if (context.Request.Method == "GET" && (path == "/" || previewHttp is not null && path == Foxwarm.Previews.PreviewHttp.EnterPage))
                {
                    var html = await dist.ReadTextAsync(prefix + "index.html", context.RequestAborted);
                    context.Response.ContentType = "text/html; charset=utf-8";
                    context.Response.Headers.ContentSecurityPolicy = "frame-ancestors 'self'";
                    context.Response.Headers.CacheControl = "no-store";
                    await context.Response.WriteAsync(html, context.RequestAborted);
                    return;
                }
                await next();
            });
        }
        authentication?.Register(app, access);
        if (WebUiEnabled && sessions.Models.ConfigurationOwner is { } owner)
        {
            var document = sessions.Storage.Documents.Open(Storage.StateDocumentName.WebPush);
            var push = new WebPush(new(document, owner.Secrets), new(cookieOrigin, sessions.Capabilities.Egress), signingKey,
                authentication, app.Lifetime.ApplicationStopping);
            push.Register(app, access);
        }
        if (signInEnabled)
        {
            app.MapPost(
                "/api/auth",
                async (HttpContext context) =>
                {
                    JsonObject? body;
                    try
                    {
                        body = await JsonNode.ParseAsync(context.Request.Body) as JsonObject;
                    }
                    catch (JsonException)
                    {
                        return Results.BadRequest(new JsonObject { ["error"] = "Invalid JSON" });
                    }
                    if (body is not { Count: 1 })
                        return Results.Unauthorized();
                    var submitted = body["token"] is JsonValue value && value.TryGetValue<string>(out var text)
                        ? text : null;
                    if (authentication is not null
                        && await authentication.TryRedeemAsync(context, body, submitted, accessConfiguration) is { } result)
                        return result;
                    if (submitted is null || !matches(submitted) && (!WebUiEnabled || accessConfiguration.Authenticate(submitted) is null))
                        return Results.Unauthorized();
                    return Results.Ok(new JsonObject { ["success"] = true });
                }
            );
        }
        if (WebUiEnabled)
        {
            app.MapGet(
                "/api/auth/session",
                async (HttpContext context) =>
                {
                    var payload = WebUiAccess.AuthPayload(context);
                    if (WebUiAccess.Request(context) is not null)
                        payload["sendKeyDefault"] = WebUIChannel.SendKeyDefault(sessions);
                    if (payload["accountId"] is not null && authentication is not null)
                    {
                        // The profile only labels the menu; sign-in doesn't depend on it.
                        try
                        {
                            if (await authentication.SignedInAccountAsync(context) is { } account)
                                payload["account"] = account;
                        }
                        catch (Exception error) when (!context.RequestAborted.IsCancellationRequested)
                        {
                            System.Diagnostics.Trace.TraceWarning("Signed-in account profile unavailable: {0}", error.Message);
                        }
                    }
                    return Results.Ok(JsonData.WebNode(payload));
                }
            );
            app.MapGet("/api/sessions/{id}/node-access", async (HttpContext context) =>
            {
                if (WebUiAccess.Request(context) is not { } viewer || WebUIChannel.RouteIdentity(context.Request) is not { } session)
                    return Results.NotFound();
                var access = await MemberNodeAccess.ResolveAsync(sessions, viewer, session, context.RequestAborted);
                return Results.Ok(new JsonObject
                {
                    ["nodeId"] = access?.NodeId,
                    ["cwd"] = access?.Cwd,
                    ["code"] = access?.Code == true && code?.Prepared == true,
                    ["terminal"] = access?.Terminal == true,
                });
            });
            code?.Register(app);
        }
        McpNodeFileDownload.Register(
            app,
            sessions,
            accessConfiguration,
            request => MemberNodeAccess.For(request.HttpContext) is not null
                || request.HttpContext.Features.Get<BrowserPrincipal>() is { Kind: "account", Role: "admin" }
                || Authorized(request, matches, browserCookie, out _),
            context => Foxwarm.Code.CodeWorkbench.DownloadAsync(context, sessions.NodeProviders, code)
        );
        app.MapGet("/health", () => Results.Ok(new JsonObject { ["status"] = "ready" }));
        app.MapPost(
            "/admin/shutdown",
            (IHostApplicationLifetime lifetime) =>
            {
                if (!shutdownAvailable)
                    return Results.Json(
                        new JsonObject { ["error"] = "Shutting down isn't available in this deployment." },
                        statusCode: StatusCodes.Status403Forbidden
                    );
                sessions.BeginShutdown();
                lifetime.StopApplication();
                return Results.Accepted();
            }
        );
        new WebhookHttp(accessConfiguration, new SessionRuntime(sessions)).Register(app, address);
        // A hosted runtime's listener sits behind its ingress, and its operator restarts it; only
        // an installation's own listener and restart are described.
        Foxwarm.Nodes.NetworkAccess? networkAccess = null;
        if (!publicOriginOnly && sessions.Models.ConfigurationOwner is { } installation)
        {
            var container = !desktop && Foxwarm.Nodes.NodeListener.DetectContainer();
            sessions.Restart = () => InstallationRestart.Detect(installation.Paths.ApplicationRoot, desktop, container);
            networkAccess = new(
                installation,
                new(bindAddress, Configurable: !desktop, Container: container),
                networkEndpoints,
                port,
                () => app.Urls
            );
        }
        Foxwarm.Nodes.NodeRoutes.Register(
            app,
            sessions,
            address,
            usePublicTemplateUrl: publicOriginOnly,
            networkAccess
        );
        previewHttp?.RegisterApi(app);
        McpOAuthRoutes.Register(app, sessions.OutboundMcp);
        if (sessions.Models.ConfigurationOwner?.ChatGpt is { } chatGpt)
            ChatGptRoutes.Register(app, chatGpt);
        InboundMcp.Register(app);
        new RuntimeMcpService(sessions.RuntimeCredentials).Register(app);
        app.Lifetime.ApplicationStarted.Register(() =>
        {
            var bound = new Uri(app.Urls.First());
            sessions.RuntimeMcpEndpoint = new UriBuilder(
                "http",
                HttpServerSettings.LocalHost(bindAddress),
                bound.Port,
                address.Prefix.ToString() + "/runtime/mcp"
            ).Uri;
        });
        if (port == 0 || desktop)
            app.Lifetime.ApplicationStarted.Register(() =>
                address.Origin = app.Urls.Single().TrimEnd('/')
            );
        App = app;
        phases?.Mark("httpRoutes");
    }

    /// <summary>
    /// Host arguments that load the default configuration files once without watching them.
    /// Reload-on-change makes the builder watch its content root, the installation root,
    /// recursively: on Linux one inotify watch per directory, added synchronously during
    /// builder creation, so startup time grows with the installation's directory count and
    /// file-system cache state. Main reads no reloadable host configuration.
    /// </summary>
    internal static string[] HostArguments(string[] args) =>
        ["--hostBuilder:reloadConfigOnChange=false", .. args];

    private static async Task<bool> CookieOriginAllowedAsync(HttpContext context, Uri? configured, bool publicOriginOnly,
        Func<string, CancellationToken, Task<bool>>? ownsHostname, Foxwarm.Previews.PreviewDomain? previewDomain = null)
    {
        var request = context.Request;
        var upgrade = context.WebSockets.IsWebSocketRequest;
        if (!publicOriginOnly && !upgrade && request.Headers["Sec-Fetch-Site"] is { Count: 1 } site && site[0] == "same-origin") return true;
        if (!request.Headers.TryGetValue("Origin", out var values)) return true;
        var text = values.Count == 1 ? values[0] : null;
        bool Mismatch()
        {
            if (publicOriginOnly || configured is not null) return false;
            if (Interlocked.Exchange(ref warnedUnconfiguredOrigin, 1) == 0)
                Console.Error.WriteLine(
                    upgrade
                        ? "WebSocket origin checks need the public URL; set `url` to enable them."
                        : "Request origin refused. Behind a reverse proxy, set `url` to the public URL or forward Host or X-Forwarded-Host."
                );
            return upgrade;
        }
        if (!Uri.TryCreate(text, UriKind.Absolute, out var origin) || origin.Scheme is not ("http" or "https")) return Mismatch();
        // Preview content runs on its own hosts and must never act as the installation.
        if (previewDomain?.Contains(origin.IdnHost) == true) return false;
        var authority = origin.GetLeftPart(UriPartial.Authority);
        if (origin.UserInfo.Length != 0 || !(string.Equals(text, authority, StringComparison.OrdinalIgnoreCase)
            || origin.IsDefaultPort && string.Equals(text, authority + ":" + origin.Port, StringComparison.OrdinalIgnoreCase))) return Mismatch();
        if (configured is not null && origin.Scheme == configured.Scheme && origin.Port == configured.Port)
        {
            if (ownsHostname is not null)
                return await ownsHostname(origin.IdnHost, context.RequestAborted).ConfigureAwait(false);
            if (origin.IdnHost == configured.IdnHost) return true;
        }
        if (publicOriginOnly) return false;
        if (Uri.TryCreate(request.Scheme + "://" + request.Host.ToUriComponent(), UriKind.Absolute, out var direct)
            && direct.Scheme == origin.Scheme && direct.IdnHost == origin.IdnHost && direct.Port == origin.Port) return true;
        // A reverse proxy may preserve the public Host separately while terminating TLS.
        var forwarded = request.Headers["X-Forwarded-Host"];
        if (forwarded.Count == 1 && string.Equals(forwarded[0], origin.Authority, StringComparison.OrdinalIgnoreCase)) return true;
        return Mismatch();
    }

    private static int warnedUnconfiguredOrigin;

    private static bool Authorized(HttpRequest request, Func<string, bool> matches, string? derived, out bool cookie)
    {
        cookie = false;
        if (
            request.Headers.Authorization.Count == 1
            && request.Headers.Authorization.ToString() is { } authorization
            && authorization.StartsWith("Bearer ", StringComparison.Ordinal) && matches(authorization[7..])
        )
            return true;
        foreach (var header in request.Headers.Cookie)
        foreach (var entry in (header ?? "").Split(';'))
        {
            var separator = entry.IndexOf('=');
            if (separator < 0 || entry[..separator].Trim() != "foxwarm_token")
                continue;
            string candidate;
            try
            {
                candidate = Uri.UnescapeDataString(entry[(separator + 1)..].Trim());
            }
            catch (UriFormatException)
            {
                continue;
            }
            if (matches(candidate) || derived is not null && Equal(candidate, derived))
            {
                cookie = true;
                return true;
            }
        }
        return false;
    }

    static bool Equal(string left, string right) =>
        CryptographicOperations.FixedTimeEquals(
            Encoding.UTF8.GetBytes(left),
            Encoding.UTF8.GetBytes(right)
        );
}
