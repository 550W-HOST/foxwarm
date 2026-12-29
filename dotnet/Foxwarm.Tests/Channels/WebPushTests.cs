using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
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
    [InlineData("https://fcm.googleapis.com/other", true)]
    public void Only_push_service_endpoints_are_allowed(string endpoint, bool allowed) =>
        Assert.Equal(allowed, WebPushSender.Allows(endpoint));

    internal sealed class Gateway : HttpMessageHandler
    {
        internal HttpStatusCode Status = HttpStatusCode.Created;
        internal readonly List<byte[]> Bodies = [];
        internal readonly TaskCompletionSource Received = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal string? Authorization;
        internal string? Encoding;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Authorization = request.Headers.Authorization?.ToString();
            Encoding = request.Content!.Headers.ContentEncoding.Single();
            Bodies.Add(await request.Content.ReadAsByteArrayAsync(cancellationToken));
            Received.TrySetResult();
            return new(Status) { Content = new UnreadContent() };
        }

        private sealed class UnreadContent : HttpContent
        {
            protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
                throw new InvalidOperationException("Provider error body must not be read");
            protected override bool TryComputeLength(out long length) { length = 0; return false; }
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
        using var sender = new WebPushSender(new Uri("https://nas.lan"), EgressPolicy.Unguarded, gateway);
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
        Assert.Null(JsonNode.Parse(WebEncoders.Base64UrlDecode(gateway.Authorization!.Split('.')[1]))!["sub"]);
        Assert.Equal("aes128gcm", gateway.Encoding);
        Assert.DoesNotContain("Foxwarm", Encoding.UTF8.GetString(Assert.Single(gateway.Bodies)));
        Assert.Empty(store.Read()!["devices"]!.AsObject());
    }

    [Fact]
    public async Task A_reset_requires_unreadable_data_and_administrator_access()
    {
        using var temp = new TempDirectory();
        using var secrets = new InstanceSecrets(temp.Path);
        var document = new FileStateDocuments(temp.Path).Open(StateDocumentName.WebPush);
        document.ReplaceText("invalid ciphertext");
        var store = new WebPushStore(document, secrets);
        using var sender = new WebPushSender(null, EgressPolicy.Unguarded, new Gateway());
        var push = new WebPush(store, sender, "instance", null, default);
        var status = (IValueHttpResult)await Call(push, "status", new());
        Assert.Equal("unreadable", (string?)((JsonObject)status.Value!)["error"]);
        Assert.Equal(503, ((IStatusCodeHttpResult)await Call(push, "prepare", new())).StatusCode);
        var member = BrowserPrincipal.Instance with { Role = "member" };
        Assert.Equal(403, ((IStatusCodeHttpResult)await Call(push, "reset", new(), member)).StatusCode);
        Assert.Equal("invalid ciphertext", document.ReadText());
        Assert.Equal(204, ((IStatusCodeHttpResult)await Call(push, "reset", new())).StatusCode);
        var restored = document.ReadText();
        Assert.NotNull(new WebPushStore(document, secrets).Read()!["publicKey"]);
        Assert.Equal(409, ((IStatusCodeHttpResult)await Call(push, "reset", new())).StatusCode);
        Assert.Equal(restored, document.ReadText());
    }

    [Theory]
    [InlineData(403, "rejected")]
    [InlineData(429, "rateLimited")]
    [InlineData(500, "unreachable")]
    public async Task Provider_failures_expose_only_a_category(int code, string category)
    {
        using var temp = new TempDirectory();
        using var secrets = new InstanceSecrets(temp.Path);
        var store = new WebPushStore(new FileStateDocuments(temp.Path).Open(StateDocumentName.WebPush), secrets);
        var gateway = new Gateway { Status = (HttpStatusCode)code };
        var policy = EgressPolicy.Unguarded.WithTransport((_, _) => Task.FromResult(new[] { IPAddress.Parse("8.8.8.8") }),
            (_, _) => throw new InvalidOperationException());
        using var sender = new WebPushSender(new Uri("https://example.org/path"), policy, gateway);
        var push = new WebPush(store, sender, "instance", null, default);
        var body = (JsonObject)((IValueHttpResult)await Call(push, "subscribe", Subscription(store.Prepare()))).Value!;
        var response = (JsonObject)((IValueHttpResult)await Call(push, "test", body)).Value!;
        Assert.Equal(category, (string?)response["error"]);
        Assert.Equal(category, (string?)store.Read()!["devices"]![(string)body["id"]!]!["error"]);
        Assert.Equal("https://example.org", (string?)JsonNode.Parse(WebEncoders.Base64UrlDecode(gateway.Authorization!.Split('.')[1]))!["sub"]);
    }

    [Fact]
    public async Task New_requests_coalesce_after_excluding_seen_and_resolved_items_and_clicks_follow_current_state()
    {
        await using var f = await ActivityIndexTests.Fixture.Create();
        using var secrets = new InstanceSecrets(f.Temp.Path);
        var store = new WebPushStore(new FileStateDocuments(f.Temp.Path).Open(StateDocumentName.WebPush), secrets);
        var gateway = new Gateway();
        using var sender = new WebPushSender(new Uri("https://example.org"), EgressPolicy.Unguarded, gateway);
        using var access = new WebUiAccess(new SessionRuntime(f.Manager), new AccessConfiguration(new()));
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var push = new WebPush(store, sender, "instance", null, default) { Delay = (_, _) => release.Task };
        push.Connect(access);
        await Call(push, "subscribe", Subscription(store.Prepare()));

        async Task<string> Ask() => (await f.Manager.AskUserAsync(f.Owner,
            new() { ["questions"] = new JsonArray(new JsonObject { ["question"] = "Which one?" }) }, null)).WaitQuestionId!;
        Task Close(string id) => f.Manager.AskUserAsync(f.Owner, new() { ["close"] = id }, null);
        var seen = await Ask();
        await Call(push, "seen", new() { ["session"] = f.Owner.Id, ["request"] = seen });
        await Close(await Ask());
        var first = await Ask();
        var second = await Ask();
        release.SetResult();
        await gateway.Received.Task.WaitAsync(TimeSpan.FromSeconds(15));
        var device = store.Read()!["devices"]!.AsObject().Single().Value!;
        var target = Assert.Single(device["targets"]!.AsObject());
        Assert.Equal([first, second], target.Value!["events"]!.AsArray().Select(e => (string)e!));
        var body = new JsonObject { ["target"] = target.Key };
        async Task<JsonObject> Resolve() => Assert.IsType<JsonObject>(((IValueHttpResult)await Call(push, "resolve", body)).Value);
        Assert.Equal(first, (string?)(await Resolve())["request"]);
        await Close(first);
        Assert.Null((await Resolve())["request"]);
        Assert.Single(gateway.Bodies);
    }

    [Fact]
    public void Only_committed_browser_senders_own_a_completion_and_sensitive_requests_have_no_preview()
    {
        static JsonObject Row(JsonObject sender) => new() { ["__meta"] = new JsonObject { ["sender"] = sender } };
        Assert.Equal(["instance", "account:sam", "identity:chris"], SessionTurnResult.Viewers([
            Row(InputSender.Administrator()), Row(InputSender.Account("sam", true)), Row(InputSender.Account("sam", false)),
            Row(InputSender.Identity("chris")), new() { ["parts"] = new JsonArray("background event") },
        ]));
        var state = new SessionRegistry(new InMemorySessionAuthorityStore(), new FakeChatService()).Add("s").State;
        SessionQuestions.Add(state.Meta, "q", new JsonArray(new JsonObject
        {
            ["question"] = "Private question", ["secret"] = new JsonObject { ["name"] = "KEY" },
        }), null, false);
        Assert.Null(WebPush.Preview(state, new("question", "q")));
        Assert.Equal("Release", (string?)WebPush.Payload("Release", null, true, "question", 1)["body"]);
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
