using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Secrets;
using Foxwarm.Net;
using Foxwarm.Storage;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;

namespace Foxwarm.Tests;

public sealed class WebPushTests
{
    [Theory]
    [InlineData("https://web.push.apple.com/example", true)]
    [InlineData("https://updates.push.services.mozilla.com/wpush/v2/example", true)]
    [InlineData("https://fcm.googleapis.com/fcm/send/example", true)]
    [InlineData("https://a.notify.windows.com/w/?token=example", true)]
    [InlineData("http://web.push.apple.com/example", false)]
    [InlineData("https://web.push.apple.com:444/example", false)]
    [InlineData("https://web.push.apple.com.example.org/a", false)]
    [InlineData("https://127.0.0.1/test", false)]
    [InlineData("https://example.org@web.push.apple.com/a", false)]
    [InlineData("https://fcm.googleapis.com/other", false)]
    public void Only_push_service_endpoints_are_allowed(string endpoint, bool allowed) =>
        Assert.Equal(allowed, WebPushSender.Allows(endpoint));

    internal sealed class Gateway : HttpMessageHandler
    {
        internal HttpStatusCode Status = HttpStatusCode.Created;
        internal readonly List<byte[]> Bodies = [];
        internal string? Authorization;
        internal string? Encoding;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Authorization = request.Headers.Authorization?.ToString();
            Encoding = request.Content!.Headers.ContentEncoding.Single();
            Bodies.Add(await request.Content.ReadAsByteArrayAsync(cancellationToken));
            return new(Status) { Content = new StringContent("private endpoint details") };
        }
    }

    internal static JsonObject Subscription(JsonObject state) => new()
    {
        ["publicKey"] = (string)state["publicKey"]!,
        ["endpoint"] = "https://web.push.apple.com/example",
        ["p256dh"] = (string)WebPushSender.GenerateKeys()["publicKey"]!,
        ["auth"] = WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(16)),
        ["preferences"] = new JsonObject { ["questions"] = "all", ["watched"] = new JsonArray(), ["completion"] = true },
    };

    internal static async Task<IResult> Call(WebPush push, string operation, JsonObject body, BrowserPrincipal? principal = null)
    {
        var context = new DefaultHttpContext();
        context.Features.Set(principal ?? BrowserPrincipal.Instance);
        context.Request.ContentType = "application/json";
        context.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(body.ToJsonString()));
        return await push.HandleAsync(operation, context.Request);
    }

    [Fact]
    public async Task Devices_survive_restart_but_expose_no_credentials_and_expired_endpoints_are_removed()
    {
        using var temp = new TempDirectory();
        using var secrets = new InstanceSecrets(temp.Path);
        var document = new FileStateDocuments(temp.Path).Open(StateDocumentName.WebPush);
        var store = new WebPushStore(document, secrets);
        var gateway = new Gateway();
        using var sender = new WebPushSender(new Uri("https://example.org"), EgressPolicy.Unguarded, gateway);
        var push = new WebPush(store, sender, "instance", null, default);
        var state = store.Prepare();
        var subscription = Subscription(state);
        Assert.IsAssignableFrom<IValueHttpResult>(await Call(push, "subscribe", subscription));
        var saved = new WebPushStore(document, secrets).Read()!;
        var id = saved["devices"]!.AsObject().Single().Key;
        Assert.Equal((string)state["publicKey"]!, (string)saved["publicKey"]!);
        var body = new JsonObject { ["id"] = id };
        var response = Assert.IsType<JsonObject>(Assert.IsAssignableFrom<IValueHttpResult>(await Call(push, "status", body)).Value);
        foreach (var secret in new[] { saved["privateKey"], subscription["auth"], subscription["endpoint"], subscription["p256dh"] })
        {
            Assert.DoesNotContain((string)secret!, document.ReadText()!);
            Assert.DoesNotContain((string)secret!, response.ToJsonString());
        }
        Assert.False((bool)response["current"]!["preview"]!);
        var guest = new BrowserPrincipal("identity", "guest", "guest", ["main"]);
        Assert.Equal(403, ((IStatusCodeHttpResult)await Call(push, "remove", body, guest)).StatusCode);
        var changed = new WebPush(store, sender, "rotated", null, default);
        Assert.Equal(404, ((IStatusCodeHttpResult)await Call(changed, "test", body)).StatusCode);
        gateway.Status = HttpStatusCode.Gone;
        Assert.Equal(502, ((IStatusCodeHttpResult)await Call(push, "test", body)).StatusCode);
        Assert.StartsWith("vapid ", gateway.Authorization);
        Assert.Equal("aes128gcm", gateway.Encoding);
        Assert.DoesNotContain("Foxwarm", Encoding.UTF8.GetString(Assert.Single(gateway.Bodies)));
        Assert.Empty(store.Read()!["devices"]!.AsObject());
    }

    [Fact]
    public async Task Push_denies_private_addresses_even_on_a_file_installation()
    {
        var policy = EgressPolicy.Unguarded.WithTransport(
            (_, _) => Task.FromResult(new[] { IPAddress.Parse("8.8.8.8"), IPAddress.Loopback }),
            (_, _) => throw new InvalidOperationException("No connection should be attempted"));
        await Assert.ThrowsAsync<EgressDeniedException>(() => policy.For(EgressPurpose.WebPush)
            .ResolveCheckedAsync("web.push.apple.com", default));
    }
}
