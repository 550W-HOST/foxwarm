using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;

namespace Foxwarm;

internal delegate IHttpAuthentication HttpAuthenticationFactory(bool webUiEnabled);

/// <summary>
/// Optional authentication supplied by the host. The ordinary installation token, scoped
/// identities and the order in which the server admits requests stay in HttpServer.
/// </summary>
internal interface IHttpAuthentication
{
    HttpCredential? Credential { get; }
    HttpPublicHost? PublicHost { get; }

    void UseReservedPaths(WebApplication app);
    void Register(WebApplication app, WebUiAccess access);
    bool IsPublicAuthRoute(HttpRequest request);
    bool HasLoginCandidate(HttpRequest request);
    bool LooksLikeLoginToken(string candidate);

    void TrackInstanceStream(HttpContext context);
    ValueTask<HttpLogin?> TryLoginAsync(HttpContext context);
    ValueTask<IResult?> TryRedeemAsync(
        HttpContext context,
        JsonObject body,
        string? token,
        AccessConfiguration access
    );

    byte[]? LoginDigest(HttpContext context);
    Task<BrowserPrincipal?> PushPrincipalAsync(byte[] digest, CancellationToken token);

    /// <summary>The signed-in account's profile for an account login, otherwise null.</summary>
    Task<JsonObject?> SignedInAccountAsync(HttpContext context);
    Task<IDisposable?> TrackPreviewAsync(HttpContext context, byte[] digest);
}

internal sealed record HttpCredential(
    Func<string, bool> Matches,
    string SigningKey,
    long Version,
    CancellationToken Revoked
);

internal sealed record HttpPublicHost(
    Uri Origin,
    Func<string, CancellationToken, Task<bool>>? OwnsHostname,
    string? Slug,
    string Identity
);

internal readonly record struct HttpLogin(
    BrowserPrincipal Principal, bool FromCookie, IDisposable Lease, byte[] Digest, Func<bool> Current
);
