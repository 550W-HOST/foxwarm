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
    private readonly string? subject;

    internal WebPushSender(Uri? origin, EgressPolicy policy, HttpMessageHandler? handler = null)
    {
        subject = origin is { Scheme: "https", IsLoopback: false } ? origin.GetLeftPart(UriPartial.Authority) : null;
        http = EgressHttp.Client(handler ?? EgressHttp.Handler(policy, EgressPurpose.WebPush,
            new() { AllowAutoRedirect = false, UseCookies = false, ConnectTimeout = TimeSpan.FromSeconds(5) }),
            TimeSpan.FromSeconds(10));
        http.MaxResponseContentBufferSize = 16 * 1024;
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
            "web.push.apple.com" => true,
            "fcm.googleapis.com" => url.AbsolutePath.StartsWith("/fcm/send/", StringComparison.Ordinal)
                || url.AbsolutePath.StartsWith("/wp/", StringComparison.Ordinal),
            "updates.push.services.mozilla.com" => url.AbsolutePath.StartsWith("/wpush/", StringComparison.Ordinal),
            var host => host.EndsWith(".notify.windows.com", StringComparison.OrdinalIgnoreCase)
                && url.AbsolutePath.StartsWith("/w/", StringComparison.Ordinal),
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
            using var authentication = new VapidAuthentication((string)keys["publicKey"]!, (string)keys["privateKey"]!)
            {
                Subject = subject,
            };
            var subscription = new PushSubscription
            {
                Endpoint = endpoint,
                Keys = new Dictionary<string, string> { ["p256dh"] = (string)device["p256dh"]!, ["auth"] = (string)device["auth"]! },
            };
            var message = new PushMessage(payload.ToJsonString()) { TimeToLive = 120, Topic = (string)payload["tag"]! };
            await client.RequestPushMessageDeliveryAsync(subscription, message, authentication, token);
            return HttpStatusCode.Created;
        }
        catch (PushServiceClientException failure) { return failure.StatusCode; }
        // Exceptions and response bodies can contain the endpoint capability.
        catch (Exception) { return HttpStatusCode.BadGateway; }
    }

    public void Dispose() => http.Dispose();
}
