using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Net;
using Lib.Net.Http.WebPush;
using Lib.Net.Http.WebPush.Authentication;
using Microsoft.AspNetCore.WebUtilities;

namespace Foxwarm.Channels.WebUi;

/// <summary>The Web Push protocol boundary. The library never chooses a transport or retries.</summary>
internal sealed class WebPushSender : IDisposable
{
    private readonly HttpClient http;
    private readonly PushServiceClient client;
    // The library builds its own HTTP request. Carry only the platform into its handler,
    // scoped to this async send so concurrent deliveries keep their own labels.
    private static readonly AsyncLocal<string?> platform = new();
    private readonly Lazy<Task<string?>> subject;
    private readonly Lock tokenGate = new();
    private TokenCache? tokens;
    private TokenCache Tokens(string publicKey)
    {
        lock (tokenGate)
            return tokens?.Key == publicKey ? tokens : tokens = new(publicKey);
    }

    // One sender per installation generation. A reset can replace the signing key.
    private sealed class TokenCache(string key) : IVapidTokenCache
    {
        internal string Key => key;
        private readonly ConcurrentDictionary<string, (DateTimeOffset Until, string Token)> cache = new();
        public void Put(string audience, DateTimeOffset expiration, string token) => cache[audience] = (expiration, token);
        public string? Get(string audience) => cache.TryGetValue(audience, out var entry)
            && entry.Until > DateTimeOffset.UtcNow.AddMinutes(5) ? entry.Token : null;
    }

    private static async Task<string?> ContactAsync(Uri? origin, EgressPolicy policy)
    {
        if (origin is not { Scheme: "https", IsLoopback: false, HostNameType: UriHostNameType.Dns }
            || origin.UserInfo.Length != 0 || !origin.IdnHost.Contains('.')
            || origin.IdnHost.Split('.')[^1] is "local" or "lan" or "internal" or "home" or "arpa" or "test" or "invalid" or "localhost")
            return null;
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            // Apple rejects a token whose contact is a private name, but accepts one without a contact.
            await policy.PublicOnly.ResolveCheckedAsync(origin.IdnHost, timeout.Token);
            return origin.GetLeftPart(UriPartial.Authority);
        }
        catch { return null; } // The optional contact must not prevent delivery on a private site.
    }

    // The library reads error content after the response headers. Never hand it a live stream.
    private sealed class HeadersOnly(HttpMessageHandler inner) : DelegatingHandler(inner)
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var response = await base.SendAsync(request, token);
            if (response.IsSuccessStatusCode)
                MainLog.Diagnostic(Accepted(request.RequestUri!, response));
            response.Content.Dispose();
            response.Content = null;
            return response;
        }
    }

    internal WebPushSender(Uri? origin, EgressPolicy policy, HttpMessageHandler? handler = null)
    {
        subject = new(() => ContactAsync(origin, policy));
        http = EgressHttp.Client(new HeadersOnly(handler ?? EgressHttp.Handler(policy, EgressPurpose.WebPush,
            new() { AllowAutoRedirect = false, UseCookies = false, ConnectTimeout = TimeSpan.FromSeconds(5) })));
        client = new(http) { AutoRetryAfter = false };
    }

    internal static bool Allows(string? endpoint)
    {
        if (endpoint is not { Length: > 0 and <= 4096 } || !Uri.TryCreate(endpoint, UriKind.Absolute, out var url)
            || !url.IsWellFormedOriginalString() || url.Scheme != "https" || url.Port != 443
            || url.UserInfo.Length != 0 || url.Fragment.Length != 0 || url.AbsolutePath.Length < 2)
            return false;
        return url.IdnHost switch
        {
            "web.push.apple.com" or "fcm.googleapis.com" or "updates.push.services.mozilla.com" => true,
            var host => host.EndsWith(".notify.windows.com", StringComparison.OrdinalIgnoreCase),
        };
    }

    internal static bool ValidKeys(string? p256dh, string? auth)
    {
        if (p256dh is not { Length: 87 } || auth is not { Length: 22 }) return false;
        try
        {
            var point = WebEncoders.Base64UrlDecode(p256dh);
            if (point.Length != 65 || point[0] != 4 || WebEncoders.Base64UrlDecode(auth).Length != 16) return false;
            using var key = ECDiffieHellman.Create(new ECParameters
            {
                Curve = ECCurve.NamedCurves.nistP256,
                Q = new() { X = point[1..33], Y = point[33..] },
            });
            return true;
        }
        catch (Exception error) when (error is FormatException or CryptographicException or ArgumentException)
        {
            return false;
        }
    }

    internal static JsonObject GenerateKeys()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var parameters = key.ExportParameters(true);
        return new()
        {
            ["publicKey"] = WebEncoders.Base64UrlEncode([4, ..parameters.Q.X!, ..parameters.Q.Y!]),
            ["privateKey"] = WebEncoders.Base64UrlEncode(parameters.D!),
            ["devices"] = new JsonObject(),
        };
    }

    internal async Task<HttpStatusCode> SendAsync(JsonObject keys, JsonObject device, JsonObject payload, CancellationToken token)
    {
        var endpoint = (string)device["endpoint"]!;
        if (!Allows(endpoint)) return HttpStatusCode.BadRequest;
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(10));
            using var authentication = new VapidAuthentication((string)keys["publicKey"]!, (string)keys["privateKey"]!)
            {
                Subject = await subject.Value.WaitAsync(timeout.Token),
                TokenCache = Tokens((string)keys["publicKey"]!),
            };
            var subscription = new PushSubscription
            {
                Endpoint = endpoint,
                Keys = new Dictionary<string, string> { ["p256dh"] = (string)device["p256dh"]!, ["auth"] = (string)device["auth"]! },
            };
            var message = new PushMessage(payload.ToJsonString()) { TimeToLive = 120, Topic = (string)payload["tag"]! };
            platform.Value = (string?)device["platform"] is "iphone" or "ipad" or "android" ? (string)device["platform"]! : "desktop";
            await client.RequestPushMessageDeliveryAsync(subscription, message, authentication, timeout.Token);
            return HttpStatusCode.Created;
        }
        catch (PushServiceClientException failure)
        {
            Warn(endpoint, $"HTTP {(int)failure.StatusCode}");
            return failure.StatusCode;
        }
        catch (Exception error)
        {
            Warn(endpoint, error is OperationCanceledException
                ? token.IsCancellationRequested ? "canceled" : "timed out"
                : EgressFailure.Reason(error) ?? MainLog.SafeFailure(error));
            return HttpStatusCode.BadGateway;
        }
    }

    // Record the provider's actual response before the library normalizes successful sends.
    private static string Accepted(Uri endpoint, HttpResponseMessage response)
    {
        var line = $"Web Push to {endpoint.IdnHost} accepted: HTTP {(int)response.StatusCode}, platform={platform.Value}";
        if (endpoint.IdnHost == "web.push.apple.com" && response.Headers.TryGetValues("apns-id", out var values)
            && values.FirstOrDefault() is { Length: 36 } id && Guid.TryParseExact(id, "D", out _))
            line += $", apns-id={id}";
        return line;
    }

    // Exception messages and the endpoint's path can contain the endpoint capability.
    private static void Warn(string endpoint, string reason) =>
        Console.Error.WriteLine($"Warning: Web Push to {new Uri(endpoint).IdnHost} failed: {reason}");

    public void Dispose() => http.Dispose();
}
