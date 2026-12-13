using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Code;
using Foxwarm.Limits;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http.Features;
using Yarp.ReverseProxy.Forwarder;

namespace Foxwarm.Previews;

/// <summary>
/// The HTTP side of previews. A request whose Host is under the preview domain is handled here
/// and never reaches the WebUI, the API, Code, MCP or any other route: the enter route, the
/// sign-in bounce, and the reverse proxy to the preview's Node port. The tenant-origin API
/// routes are ordinary authenticated administrator routes.
/// </summary>
internal sealed class PreviewHttp : IDisposable
{
    private readonly PreviewService previews;
    private readonly IHttpForwarder forwarder;
    private readonly HttpMessageInvoker invoker;
    private readonly PreviewTransformer transformer;
    private readonly CancellationToken credentialRevoked;
    private readonly long? uploadLimit;
#if FOXWARM_HOSTED
    internal Hosted.Accounts.TenantAccounts? Accounts { private get; set; }
#endif

    private static byte[]? LoginDigest(HttpContext context)
    {
#if FOXWARM_HOSTED
        return context.Features.Get<Hosted.Accounts.TenantAccounts.Login>()?.Digest;
#else
        return null;
#endif
    }

    private Task<IDisposable?> TrackAsync(HttpContext context, byte[]? digest)
    {
#if FOXWARM_HOSTED
        if (digest is not null && Accounts is { } accounts) return accounts.TrackPreviewAsync(context, digest);
#endif
        return Task.FromResult<IDisposable?>(null);
    }

    /// <param name="foxwarmCredential">Whether a bearer value is a credential this server accepts; such values never reach a preview.</param>
    /// <param name="credentialRevoked">Cancelled when the tenant's credential rotates: open preview connections end.</param>
    internal PreviewHttp(
        PreviewService previews,
        IHttpForwarder forwarder,
        Func<string, bool> foxwarmCredential,
        CancellationToken credentialRevoked,
        long? uploadLimit
    )
    {
        this.previews = previews;
        this.forwarder = forwarder;
        this.credentialRevoked = credentialRevoked;
        this.uploadLimit = uploadLimit;
        transformer = new PreviewTransformer(previews, foxwarmCredential);
        invoker = new HttpMessageInvoker(Handler(previews, previews.Tunnels.Idle));
    }

    // One upstream connection is one tunnel stream. The pool key is the preview, never the
    // port alone, so two Nodes' same port never share a connection.
    private static SocketsHttpHandler Handler(PreviewService previews, TimeSpan idle) =>
        new()
        {
            UseProxy = false,
            AllowAutoRedirect = false,
            AutomaticDecompression = DecompressionMethods.None,
            UseCookies = false,
            ActivityHeadersPropagator = null,
            PooledConnectionIdleTimeout = TimeSpan.FromSeconds(15),
            PooledConnectionLifetime = idle,
            ConnectTimeout = TimeSpan.FromSeconds(30),
            // More requests to one preview wait for a connection instead of failing at the
            // installation's stream limit.
            MaxConnectionsPerServer = 16,
            ConnectCallback = async (context, token) =>
            {
                var id = UpstreamId(context.DnsEndPoint.Host)
                    ?? throw new HttpRequestException("Unknown preview upstream.");
                var preview = previews.Get(id) ?? throw new HttpRequestException("The preview was removed.");
                return await previews.Tunnels.OpenAsync(preview.Node, preview.Port, token);
            },
        };

    /// <summary>The WebUI page that turns a sign-in into a preview grant (rendered by the WebUI).</summary>
    internal const string EnterPage = "/preview-enter";

    private const string UpstreamSuffix = ".preview.invalid";

    private static string UpstreamHost(string id) => "p-" + id + UpstreamSuffix;

    private static string? UpstreamId(string host) =>
        host.StartsWith("p-", StringComparison.Ordinal) && host.EndsWith(UpstreamSuffix, StringComparison.Ordinal)
            ? host[2..^UpstreamSuffix.Length]
            : null;

    /// <summary>Whether this request belongs to the preview domain; such requests go nowhere else.</summary>
    internal bool Owns(HttpContext context) => previews.Settings.Domain.Contains(context.Request.Host.Host);

    internal async Task HandleAsync(HttpContext context)
    {
        var request = context.Request;
        var response = context.Response;
        response.Headers.CacheControl = "no-store";
        var host = request.Host.Host.TrimEnd('.').ToLowerInvariant();
        var preview = previews.Settings.Domain.Parse(host, previews.Hosted) is { } parsed
            && parsed.Slug == previews.Settings.Slug
            ? previews.Get(parsed.Id)
            : null;
        if (preview is null || previews.Host(preview) != host)
        {
            response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }
        if (request.Path == PreviewService.EnterPath)
        {
            await EnterAsync(context, preview, host);
            return;
        }
        var verified = previews.Tickets.VerifyCookie(request.Cookies[previews.CookieName], preview.Id, host, out var digest);
        using var login = verified ? await TrackAsync(context, digest) : null;
        if (!verified || digest is not null && login is null)
        {
            if (Navigation(request))
            {
                response.StatusCode = StatusCodes.Status302Found;
                response.Headers.Location = previews.EnterUrl(host, Target(context));
                return;
            }
            response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }
        // Cookie-authenticated upgrades and writes come only from this preview's own origin.
        // Sibling previews are same-site, so SameSite alone doesn't separate them.
        if ((Upgrade(request) || request.Method is not ("GET" or "HEAD"))
            && !SameOrigin(request, previews.Origin(host)))
        {
            response.StatusCode = StatusCodes.Status403Forbidden;
            await response.WriteAsync("Cross-origin request refused.");
            return;
        }
        await ProxyAsync(context, preview, host);
    }

    private async Task EnterAsync(HttpContext context, Preview preview, string host)
    {
        var response = context.Response;
        if (context.Request.Method is not ("GET" or "HEAD"))
        {
            response.StatusCode = StatusCodes.Status405MethodNotAllowed;
            return;
        }
        var grant = previews.Tickets.Consume(context.Request.Query["grant"].FirstOrDefault(), preview.Id, host);
        using var login = await TrackAsync(context, grant?.Login);
        if (grant is not { } ticket || ticket.Login is not null && login is null)
        {
            response.StatusCode = StatusCodes.Status403Forbidden;
            response.ContentType = "text/plain; charset=utf-8";
            await response.WriteAsync("This preview link has expired or was already used. Open the preview again from Foxwarm.");
            return;
        }
        var secure = previews.Settings.PublicOrigin.Scheme == "https";
        response.Headers.Append(
            "Set-Cookie",
            previews.CookieName + "=" + previews.Tickets.Cookie(preview.Id, host, ticket.Login)
                + "; Path=/; Max-Age=" + (long)PreviewTickets.Lifetime.TotalSeconds
                + "; HttpOnly; SameSite=Lax" + (secure ? "; Secure" : "")
        );
        response.Headers["Referrer-Policy"] = "no-referrer";
        response.StatusCode = StatusCodes.Status303SeeOther;
        response.Headers.Location = ticket.Path;
    }

    private async Task ProxyAsync(HttpContext context, Preview preview, string host)
    {
        if (context.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } body)
            body.MaxRequestBodySize = uploadLimit;
        using var revoked = CancellationTokenSource.CreateLinkedTokenSource(previews.Revocation(preview.Id), credentialRevoked);
        using var abort = revoked.Token.Register(context.Abort);
        if (revoked.IsCancellationRequested)
            return;
        context.Items[PreviewTransformer.ItemKey] = new PreviewTransformer.Target(preview, host);
        var error = await forwarder.SendAsync(
            context,
            "http://" + UpstreamHost(preview.Id) + ":" + preview.Port + "/",
            invoker,
            new ForwarderRequestConfig
            {
                ActivityTimeout = previews.Tunnels.Idle,
                Version = HttpVersion.Version11,
                VersionPolicy = HttpVersionPolicy.RequestVersionExact,
            },
            transformer
        );
        if (error != ForwarderError.None && !context.Response.HasStarted)
        {
            var failure = context.Features.Get<IForwarderErrorFeature>()?.Exception;
            var limit = Find<TenantLimitException>(failure);
            var service = Find<CodeServiceException>(failure);
            context.Response.Clear();
            context.Response.StatusCode = limit is not null ? StatusCodes.Status429TooManyRequests
                : service?.Code == "UnsupportedService" ? StatusCodes.Status501NotImplemented
                : service?.Code is "NodeUnavailable" ? StatusCodes.Status503ServiceUnavailable
                : StatusCodes.Status502BadGateway;
            context.Response.ContentType = "text/plain; charset=utf-8";
            await context.Response.WriteAsync(
                limit?.Message
                    ?? service?.Message
                    ?? $"The service on port {preview.Port} of {preview.Node} didn't answer."
            );
        }
    }

    private static T? Find<T>(Exception? error) where T : Exception
    {
        for (var current = error; current is not null; current = current.InnerException)
            if (current is T found)
                return found;
        return null;
    }

    // A WebSocket (or other protocol) upgrade, in HTTP/1.1 or as an HTTP/2 extended CONNECT.
    private static bool Upgrade(HttpRequest request) =>
        request.Headers.Upgrade.Count > 0
        || request.Headers.Connection.Any(value => value?.Contains("upgrade", StringComparison.OrdinalIgnoreCase) == true)
        || request.Method == "CONNECT";

    private static bool SameOrigin(HttpRequest request, string expected) =>
        request.Headers.Origin is { Count: 1 } origin
        && string.Equals(origin[0], expected, StringComparison.OrdinalIgnoreCase);

    // A top-level navigation can be bounced through the WebUI sign-in; anything else gets 401.
    private static bool Navigation(HttpRequest request)
    {
        if (request.Method != "GET")
            return false;
        var mode = request.Headers["Sec-Fetch-Mode"].ToString();
        if (mode.Length > 0)
            return mode == "navigate" && request.Headers["Sec-Fetch-Dest"].ToString() is "" or "document";
        return request.Headers.Accept.ToString().Contains("text/html", StringComparison.OrdinalIgnoreCase);
    }

    private static string Target(HttpContext context)
    {
        var raw = context.Features.Get<IHttpRequestFeature>()?.RawTarget;
        var target = raw is { Length: > 0 } && raw[0] == '/' ? raw : context.Request.Path.ToUriComponent() + context.Request.QueryString;
        return PreviewTickets.LocalPath(target) ? target : "/";
    }

    // Tenant-origin API: ordinary WebUI authentication and its cookie Origin check have run;
    // scoped identities are refused by the administrator-only default.
    internal void RegisterApi(WebApplication app)
    {
        // Explicit RequestDelegates that write their own result: a lambda returning a value
        // and taking only HttpContext would bind as a RequestDelegate and discard it.
        void Map(string method, string pattern, Func<HttpContext, Task<JsonObject>> action) =>
            app.MapMethods(pattern, [method], (RequestDelegate)(context => ServeAsync(context, action)));
        string Route(HttpContext context, string name) => Uri.UnescapeDataString((string)context.Request.RouteValues[name]!);

        Map("GET", "/api/previews", _ => Task.FromResult(new JsonObject { ["previews"] = Presented(previews.List()) }));
        Map("GET", "/api/nodes/{node}/ports", async context =>
        {
            var id = Route(context, "node");
            var ports = await previews.ListeningAsync(id, context.RequestAborted);
            return new JsonObject
            {
                ["ports"] = ports ?? [],
                ["previews"] = Presented(previews.List(id)),
                ["discoverySupported"] = ports is not null,
            };
        });
        Map("POST", "/api/previews", async context =>
        {
            var body = await Body(context);
            var node = SessionWait.Text(body["node"]) ?? throw new CodeServiceException("InvalidArgument", "node is required.", 400);
            var port = PreviewTools.Port(body["port"]);
            return previews.Present(await previews.CreateAsync(node, port, context.RequestAborted));
        });
        Map("DELETE", "/api/previews/{id}", context =>
        {
            var id = Route(context, "id");
            return Task.FromResult(previews.Delete(id) ? new JsonObject { ["id"] = id, ["deleted"] = true } : throw NotFound());
        });
        Map("POST", "/api/previews/grant", async context =>
        {
            var body = await Body(context);
            var host = (SessionWait.Text(body["host"]) ?? "").Trim().TrimEnd('.').ToLowerInvariant();
            var path = SessionWait.Text(body["path"]) ?? "/";
            var parsed = previews.Settings.Domain.Parse(host, previews.Hosted);
            var preview = parsed is { } found && found.Slug == previews.Settings.Slug ? previews.Get(found.Id) : null;
            if (preview is null || previews.Host(preview) != host)
                throw NotFound();
            return new JsonObject { ["url"] = previews.Grant(preview, path, LoginDigest(context)), ["preview"] = previews.Present(preview) };
        });
        Map("POST", "/api/previews/{id}/grant", async context =>
        {
            var body = await Body(context);
            var path = SessionWait.Text(body["path"]) ?? "/";
            var preview = previews.Get(Route(context, "id")) ?? throw NotFound();
            return new JsonObject { ["url"] = previews.Grant(preview, path, LoginDigest(context)), ["preview"] = previews.Present(preview) };
        });
    }

    private static CodeServiceException NotFound() => new("PreviewNotFound", "This preview doesn't exist.", 404);

    private JsonArray Presented(IEnumerable<Preview> list)
    {
        var array = new JsonArray();
        foreach (var preview in list.OrderBy(item => item.Node, StringComparer.Ordinal).ThenBy(item => item.Port))
            array.Add((JsonNode)previews.Present(preview));
        return array;
    }

    private static async Task<JsonObject> Body(HttpContext context)
    {
        try
        {
            return await JsonNode.ParseAsync(context.Request.Body, cancellationToken: context.RequestAborted) as JsonObject
                ?? throw new CodeServiceException("InvalidArgument", "The request body must be a JSON object.", 400);
        }
        catch (JsonException)
        {
            throw new CodeServiceException("InvalidArgument", "The request body must be a JSON object.", 400);
        }
    }

    private static IResult Json(JsonObject value, int status = 200) =>
        Results.Content(value.ToJsonString(), "application/json; charset=utf-8", System.Text.Encoding.UTF8, status);

    private static async Task ServeAsync(HttpContext context, Func<HttpContext, Task<JsonObject>> action)
    {
        context.Response.Headers.CacheControl = "no-store";
        await (await Guard(() => action(context))).ExecuteAsync(context);
    }

    private static async Task<IResult> Guard(Func<Task<JsonObject>> action)
    {
        try
        {
            return Json(await action());
        }
        catch (CodeServiceException error)
        {
            return Json(new JsonObject { ["error"] = error.Message, ["code"] = error.Code }, error.Status);
        }
        catch (TenantLimitException error)
        {
            return Json(new JsonObject { ["error"] = error.Message, ["code"] = "limit", ["limit"] = error.Limit }, 429);
        }
        catch (InvalidDataException error)
        {
            return Json(new JsonObject { ["error"] = error.Message, ["code"] = "InvalidArgument" }, 400);
        }
        catch (InvalidOperationException error) when (error.Message.StartsWith("Node is not available", StringComparison.Ordinal))
        {
            return Json(new JsonObject { ["error"] = error.Message, ["code"] = "NodeUnavailable" }, 404);
        }
    }

    public void Dispose()
    {
        invoker.Dispose();
        previews.Dispose();
    }
}

/// <summary>
/// Request and response rewriting for one preview: dev servers see their own localhost
/// origin, the browser sees the preview origin, and no Foxwarm credential crosses in either
/// direction.
/// </summary>
internal sealed class PreviewTransformer(PreviewService previews, Func<string, bool> foxwarmCredential) : HttpTransformer
{
    internal const string ItemKey = "foxwarm.preview";

    internal sealed record Target(Preview Preview, string Host);

    // Cookie names Foxwarm authenticates with, plus the preview cookie in both spellings.
    internal static readonly string[] CredentialCookies = ["foxwarm_token", "foxwarm_preview", "__Host-foxwarm_preview"];

    public override async ValueTask TransformRequestAsync(
        HttpContext context,
        HttpRequestMessage proxy,
        string destinationPrefix,
        CancellationToken token
    )
    {
        await base.TransformRequestAsync(context, proxy, destinationPrefix, token);
        var target = (Target)context.Items[ItemKey]!;
        var port = target.Preview.Port;
        var origin = previews.Origin(target.Host);
        var headers = proxy.Headers;
        foreach (var name in headers.Select(header => header.Key).ToArray())
            if (name.StartsWith("X-Forwarded-", StringComparison.OrdinalIgnoreCase) || name.Equals("Forwarded", StringComparison.OrdinalIgnoreCase))
                headers.Remove(name);
        // Credentials first, then the host and origin rewrites.
        headers.Remove("Cookie");
        var cookies = context.Request.Headers.Cookie
            .SelectMany(header => (header ?? "").Split(';'))
            .Select(part => part.Trim())
            .Where(part => part.Length > 0 && !CredentialCookies.Contains(CookieName(part), StringComparer.Ordinal))
            .ToArray();
        if (cookies.Length > 0)
            headers.TryAddWithoutValidation("Cookie", string.Join("; ", cookies));
        if (context.Request.Headers.Authorization.ToString() is { Length: > 7 } authorization
            && authorization.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
            && foxwarmCredential(authorization[7..].Trim()))
            headers.Authorization = null;
        headers.Host = "localhost:" + port;
        if (context.Request.Headers.Origin is { Count: 1 } sent && string.Equals(sent[0], origin, StringComparison.OrdinalIgnoreCase))
        {
            headers.Remove("Origin");
            headers.TryAddWithoutValidation("Origin", "http://localhost:" + port);
        }
        headers.TryAddWithoutValidation("X-Forwarded-Host", target.Host + (previews.Settings.PublicOrigin.IsDefaultPort ? "" : ":" + previews.Settings.PublicOrigin.Port));
        headers.TryAddWithoutValidation("X-Forwarded-Proto", previews.Settings.PublicOrigin.Scheme);
        if (context.Connection.RemoteIpAddress is { } remote)
            headers.TryAddWithoutValidation("X-Forwarded-For", remote.ToString());
    }

    public override async ValueTask<bool> TransformResponseAsync(
        HttpContext context,
        HttpResponseMessage? proxy,
        CancellationToken token
    )
    {
        var result = await base.TransformResponseAsync(context, proxy, token);
        var target = (Target)context.Items[ItemKey]!;
        var headers = context.Response.Headers;
        foreach (var name in new[] { "Location", "Content-Location" })
            if (headers[name] is { Count: 1 } value && value[0] is { } location && Rewrite(location, target) is { } rewritten)
                headers[name] = rewritten;
        if (headers.SetCookie.Count > 0)
        {
            var kept = headers.SetCookie
                .Where(cookie => !CredentialCookies.Contains(CookieName(cookie ?? ""), StringComparer.Ordinal))
                .ToArray();
            headers.SetCookie = kept;
        }
        return result;
    }

    private static string CookieName(string cookie)
    {
        var end = cookie.IndexOfAny(['=', ';']);
        return (end < 0 ? cookie : cookie[..end]).Trim();
    }

    // Absolute URLs naming the upstream's own loopback authority become the preview origin.
    private string? Rewrite(string location, Target target)
    {
        if (!Uri.TryCreate(location, UriKind.Absolute, out var uri)
            || uri.Scheme is not ("http" or "https")
            || uri.Port != target.Preview.Port
            || uri.Host is not ("localhost" or "127.0.0.1" or "[::1]"))
            return null;
        return previews.Origin(target.Host) + uri.PathAndQuery + uri.Fragment;
    }
}
