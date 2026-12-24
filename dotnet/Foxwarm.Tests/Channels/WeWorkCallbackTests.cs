using System.Buffers.Binary;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

public sealed class WeWorkCallbackTests
{
    internal static string Encrypt(string text, string key = WeWorkPeer.AesKey, bool framed = true) =>
        Convert.ToBase64String(EncryptBytes(Encoding.UTF8.GetBytes(text), key, framed));

    internal static byte[] EncryptBytes(byte[] bytes, string key, bool framed)
    {
        var raw = framed ? new byte[20 + bytes.Length + 7] : bytes.ToArray();
        if (framed)
        {
            raw.AsSpan(0, 16).Fill(42);
            BinaryPrimitives.WriteInt32BigEndian(raw.AsSpan(16, 4), bytes.Length);
            bytes.CopyTo(raw, 20);
            Encoding.UTF8.GetBytes("recv-id").CopyTo(raw, 20 + bytes.Length);
        }
        var pad = 32 - raw.Length % 32;
        var padded = new byte[raw.Length + pad];
        raw.CopyTo(padded, 0);
        padded.AsSpan(raw.Length).Fill((byte)pad);
        using var aes = Aes.Create();
        aes.Key = Convert.FromBase64String(key + "=");
        return aes.EncryptCbc(padded, aes.Key.AsSpan(0, 16), PaddingMode.None);
    }

    internal static string Sign(
        string encrypted,
        string timestamp = "1710000000",
        string nonce = "fixture-nonce"
    ) =>
        Convert.ToHexStringLower(
            SHA1.HashData(
                Encoding.UTF8.GetBytes(
                    string.Concat(
                        new[] { "fixture-token", timestamp, nonce, encrypted }.Order(
                            StringComparer.Ordinal
                        )
                    )
                )
            )
        );

    internal static JsonObject Decode(JsonObject encrypted)
    {
        var value = encrypted["encrypt"]!.GetValue<string>();
        Assert.Equal(
            Sign(value, encrypted["timestamp"]!.ToString(), encrypted["nonce"]!.GetValue<string>()),
            encrypted["msgsignature"]!.GetValue<string>()
        );
        using var aes = Aes.Create();
        aes.Key = Convert.FromBase64String(WeWorkPeer.AesKey + "=");
        var raw = aes.DecryptCbc(
            Convert.FromBase64String(value),
            aes.Key.AsSpan(0, 16),
            PaddingMode.None
        );
        Assert.InRange(raw[^1], (byte)1, (byte)32);
        Assert.Equal(0, raw.Length % 32);
        return JsonNode
            .Parse(raw.AsSpan(20, BinaryPrimitives.ReadInt32BigEndian(raw.AsSpan(16, 4))))!
            .AsObject();
    }

    internal static async Task<JsonObject> Post(
        HttpClient client,
        JsonObject body,
        bool encrypted = true,
        bool signed = true
    )
    {
        var cipher = Encrypt(body.ToJsonString());
        var url =
            encrypted && signed
                ? "callback?timestamp=1710000000&nonce=fixture-nonce&msg_signature=" + Sign(cipher)
                : "callback";
        var response = await client.PostAsJsonAsync(
            url,
            encrypted ? new JsonObject { ["encrypt"] = cipher } : body
        );
        response.EnsureSuccessStatusCode();
        var raw = await response.Content.ReadAsStringAsync();
        var payload = raw.Length == 0 ? new JsonObject() : JsonNode.Parse(raw)!.AsObject();
        return payload!.ContainsKey("encrypt") ? Decode(payload) : payload;
    }

    internal static Task<JsonObject> Refresh(HttpClient client, string stream) =>
        Post(
            client,
            new JsonObject
            {
                ["msgtype"] = "stream",
                ["stream"] = new JsonObject { ["id"] = stream },
            }
        );

    internal static string Id(JsonObject payload) => payload["stream"]!["id"]!.GetValue<string>();

    internal static string Content(JsonObject payload) =>
        payload["stream"]!["content"]!.GetValue<string>();

    [Fact]
    public async Task Mode_change_after_identity_move_closes_the_original_card()
    {
        await using var peer = await WeWorkPeer.StartAsync();
        var port = WeWorkPeer.Port();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new() { ["work"] = peer.Config(port) },
            dependencies: peer.Dependencies
        );
        await f.Manager.ManagedChannels!.ReloadAsync();
        f.Manager.AttachChannel("work:wrk-chat", f.Owner);
        using var http = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{port}/") };
        var oldCard = await Post(http, WeWorkPeer.Text("older"));
        await TelegramChannelTests.Until(() => f.Owner.Entry.Snapshot().Queue.Count == 1);
        await f.Manager.MoveIdentityAsync(f.Owner, new() { ["newSessionId"] = "renamed" });
        var change = await Post(http, WeWorkPeer.Text("mode", "/channel mode send-only"));
        await TelegramChannelTests.Until(() => f.Manager.IsChannelSendOnly("work:wrk-chat"));
        var notice = await Refresh(http, Id(change));
        Assert.Contains("send-only", Content(notice));
        var old = await Refresh(http, Id(oldCard));
        Assert.True(
            old["stream"]!["finish"]!.GetValue<bool>(),
            "active card still unfinished after rename and successful change to send-only"
        );
    }

    [Fact]
    public async Task Send_only_callback_without_a_proactive_route_can_answer_a_command()
    {
        await using var peer = await WeWorkPeer.StartAsync();
        var port = WeWorkPeer.Port();
        var config = peer.Config(port);
        config.Remove("webhookUrl");
        await using var f = await ExternalChannelFixture.CreateAsync(
            new() { ["work"] = config },
            dependencies: peer.Dependencies
        );
        await f.Manager.ManagedChannels!.ReloadAsync();
        f.Manager.AttachChannel(
            "work:wrk-chat",
            f.Owner,
            updates: new() { ["mode"] = "send-only" }
        );
        using var http = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{port}/") };
        var reply = await Post(http, WeWorkPeer.Text("identity", "/whoami"));
        var answer = await Refresh(http, Id(reply));
        Assert.True(answer["stream"]!["finish"]!.GetValue<bool>());
        Assert.Contains("alice", Content(answer));
        var input = await Post(http, WeWorkPeer.Text("ordinary"));
        await TelegramChannelTests.Until(() => f.Owner.Entry.Snapshot().Queue.Count == 1);
        var accepted = await Refresh(http, Id(input));
        Assert.True(accepted["stream"]!["finish"]!.GetValue<bool>());
        Assert.Contains("send-only", Content(accepted));
        Assert.Empty(peer.Calls);
    }

    [Fact]
    public async Task Command_followup_uses_its_HTTP_response_url_after_finishing_the_card()
    {
        await using var peer = await WeWorkPeer.StartAsync();
        var port = WeWorkPeer.Port();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new() { ["work"] = peer.Config(port) },
            dependencies: peer.Dependencies
        );
        await f.Manager.ManagedChannels!.ReloadAsync();
        f.Manager.AttachChannel("work:wrk-chat", f.Owner);
        using var callback = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{port}/") };
        var message = WeWorkPeer.Text("continue-http", "/continue");
        message["response_url"] = new Uri(peer.Address, "terminal-response").ToString();

        var initial = await Post(callback, message);
        await TelegramChannelTests.Until(() => !peer.Calls.IsEmpty);
        var finished = await Refresh(callback, Id(initial));
        Assert.True(finished["stream"]!["finish"]!.GetValue<bool>());
        Assert.Contains("Continuing interrupted turn", Content(finished));
        var followup = Assert.Single(peer.Calls);
        Assert.Equal("/terminal-response", followup.Path);
        Assert.Contains(
            "Session has no interrupted turn to continue.",
            followup.Body["markdown"]!["content"]!.GetValue<string>()
        );
    }

    [Fact]
    public async Task Configured_separate_listener_verifies_GET_and_preserves_POST_compatibility_XML_JSON_crypto_passive_dedup_and_latest_routing()
    {
        await using var peer = await WeWorkPeer.StartAsync();
        var port = WeWorkPeer.Port();
        var config = peer.Config(port);
        config.Remove("webhookUrl"); // Pure callback readiness, no administrator HTTP server.
        await using var f = await ExternalChannelFixture.CreateAsync(
            new() { ["work"] = config },
            dependencies: peer.Dependencies
        );
        var reload = await f.Manager.ManagedChannels!.ReloadAsync();
        Assert.Single(reload["started"]!.AsArray());
        using var client = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{port}/") };
        Assert.Equal(HttpStatusCode.BadRequest, (await client.GetAsync("callback")).StatusCode);
        var echo = Encrypt("verified 企业微信");
        var query =
            "callback?timestamp=1710000000&nonce=fixture-nonce&echostr="
            + Uri.EscapeDataString(echo)
            + "&msg_signature=";
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await client.GetAsync(query + "bad")).StatusCode
        );
        Assert.Equal("verified 企业微信", await client.GetStringAsync(query + Sign(echo)));
        var first = await Post(client, WeWorkPeer.Text("first", "  body\n\tkept "));
        Assert.Equal("<think>", Content(first));
        Assert.False(first["stream"]!["finish"]!.GetValue<bool>());
        await TelegramChannelTests.Until(() =>
            f.Manager.ChannelBinding("work:wrk-chat") is not null
        );
        var sessionId = SessionWait.Text(f.Manager.ChannelBinding("work:wrk-chat")!["sessionId"])!;
        var owner = await f.Manager.GetExistingAsync(sessionId, default);
        await TelegramChannelTests.Until(() =>
            owner!.Entry.WithState(state => state.Queue.Count) == 1
        );
        var duplicate = await Post(client, WeWorkPeer.Text("first", "must not be queued"));
        Assert.Equal(Id(first), Id(duplicate));
        Assert.Equal(1, owner!.Entry.WithState(state => state.Queue.Count));
        Assert.DoesNotContain("fw_", owner.Entry.Snapshot().AuthorityEnvelope.ToJsonString());
        Assert.DoesNotContain(
            "stream",
            System.Text.Json.JsonSerializer.Serialize(
                owner.Entry.WithState(state => state.Queue[0].Source)
            )
        );
        await f
            .Manager.ChannelRegistry.Get("work")!
            .Send("wrk-chat", "explicit override", new(WebhookUrl: peer.Webhook), default);
        Assert.Equal("<think>", Content(await Refresh(client, Id(first))));
        Assert.Equal(
            "explicit override",
            peer.Calls.Single().Body["markdown"]!["content"]!.GetValue<string>()
        );
        await f.Manager.ChannelRegistry.SendAsync("work:wrk-chat", "substantive 文本", default);
        await f
            .Manager.ChannelRegistry.Get("work")!
            .Progress!("wrk-chat", new("tool-calls-start", [new("r", "read")]), default);
        var beforeCommand = Content(await Refresh(client, Id(first)));
        var command = await Post(client, WeWorkPeer.Text("command", "/whoami"));
        var commandFinal = await Refresh(client, Id(command));
        Assert.True(commandFinal["stream"]!["finish"]!.GetValue<bool>());
        Assert.Contains("User ID: alice", Content(commandFinal));
        var stillRunning = await Refresh(client, Id(first));
        Assert.False(stillRunning["stream"]!["finish"]!.GetValue<bool>());
        Assert.Equal(beforeCommand, Content(stillRunning));
        var second = await Post(client, WeWorkPeer.Text("second", user: "bob"), signed: false);
        Assert.NotEqual(Id(first), Id(second));
        await TelegramChannelTests.Until(() =>
            owner.Entry.WithState(state => state.Queue.Count) == 2
        );
        var old = await Refresh(client, Id(first));
        Assert.True(old["stream"]!["finish"]!.GetValue<bool>());
        Assert.Equal("substantive 文本", Content(old));
        await f
            .Manager.ChannelRegistry.Get("work")!
            .Send("wrk-chat", "latest final", new(true), default);
        var latest = await Refresh(client, Id(second));
        Assert.Equal("latest final", Content(latest));
        Assert.True(latest["stream"]!["finish"]!.GetValue<bool>());
        var missing = await Refresh(client, "unknown-stream");
        Assert.True(missing["stream"]!["finish"]!.GetValue<bool>());
        Assert.Equal("未找到对应的流式消息。", Content(missing));
        var invalidCipher = Encrypt(WeWorkPeer.Text("invalid").ToJsonString());
        var invalid = await client.PostAsJsonAsync(
            "callback?timestamp=1710000000&nonce=fixture-nonce&msg_signature=bad",
            new { encrypt = invalidCipher }
        );
        Assert.Equal(HttpStatusCode.InternalServerError, invalid.StatusCode);
        Assert.Contains(
            "Invalid WeWork callback signature",
            await invalid.Content.ReadAsStringAsync()
        );
        var headerCipher = Encrypt(WeWorkPeer.Text("header-input").ToJsonString());
        using (var headerRequest = new HttpRequestMessage(HttpMethod.Post, "callback"))
        {
            headerRequest.Headers.Add("x-tif-timestamp", "1710000000");
            headerRequest.Headers.Add("x-tif-nonce", "fixture-nonce");
            headerRequest.Headers.Add("x-tif-signature", Sign(headerCipher));
            headerRequest.Content = JsonContent.Create(new { Encrypt = headerCipher });
            var headerResponse = await client.SendAsync(headerRequest);
            Assert.Equal(
                "<think>",
                Content(Decode((await headerResponse.Content.ReadFromJsonAsync<JsonObject>())!))
            );
        }
        var partialSignature = await client.PostAsJsonAsync(
            "callback?timestamp=1710000000&msg_signature=bad",
            new { encrypt = Encrypt(WeWorkPeer.Text("partial-signature").ToJsonString()) }
        );
        Assert.Equal(
            "<think>",
            Content((await partialSignature.Content.ReadFromJsonAsync<JsonObject>())!)
        );
        var xml =
            "<xml><MsgId>xml-1</MsgId><From><UserId>alice</UserId><Name>XML sender</Name></From><ChatId>xml-chat</ChatId><ChatType>single</ChatType><MsgType>text</MsgType><Content><![CDATA[@企业机器人 /whoami]]></Content><WebhookUrl>"
            + System.Security.SecurityElement.Escape(peer.Webhook)
            + "</WebhookUrl></xml>";
        var xmlResponse = await client.PostAsync(
            "callback",
            new StringContent(xml, Encoding.UTF8, "application/xml")
        );
        Assert.Equal(
            "{\"code\":0,\"msg\":\"success\"}",
            await xmlResponse.Content.ReadAsStringAsync()
        );
        await TelegramChannelTests.Until(() =>
            peer.Calls.Any(call =>
                call.Body.ToJsonString().Contains("alice", StringComparison.Ordinal)
            )
        );
        var encryptedXml = Encrypt(xml.Replace("xml-1", "xml-2"));
        var xmlEncryptedResponse = await client.PostAsync(
            "callback?timestamp=1710000000&nonce=fixture-nonce&msg_signature=" + Sign(encryptedXml),
            new StringContent(
                "<xml><Encrypt><![CDATA[" + encryptedXml + "]]></Encrypt></xml>",
                Encoding.UTF8,
                "text/xml"
            )
        );
        Assert.True(xmlEncryptedResponse.IsSuccessStatusCode);
        Assert.Equal(
            HttpStatusCode.BadRequest,
            (
                await client.PostAsync(
                    "callback",
                    new StringContent("{broken", Encoding.UTF8, "application/json")
                )
            ).StatusCode
        );
        Assert.Equal(
            HttpStatusCode.RequestEntityTooLarge,
            (
                await client.PostAsync(
                    "callback",
                    new StringContent(new string('x', 102401), Encoding.UTF8, "text/xml")
                )
            ).StatusCode
        );
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("not-callback")).StatusCode);
    }
}
