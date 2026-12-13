using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

public sealed class WeixinChannelTests
{

    [Fact]
    public async Task Real_polling_preserves_envelopes_context_before_auth_shared_per_user_reload_unicode_and_honest_missing_context()
    {
        await using var peer = await ExternalProtocolPeer.StartAsync();
        var channels = new JsonObject
        {
            ["alpha"] = peer.Weixin(),
            ["beta"] = peer.Weixin("weixin-b"),
        };
        await using var f = await ExternalChannelFixture.CreateAsync(
            channels,
            dependencies: peer.Dependencies
        );
        f.Manager.AttachChannel("alpha:alice", f.Owner);
        var beta = await f.Manager.CreateNamedAsync("main", "beta", null, null);
        f.Manager.AttachChannel("beta:bob", beta);
        await f.Manager.ManagedChannels!.ReloadAsync();
        peer.WeixinMessages(
            "weixin-a",
            ExternalProtocolPeer.WeixinText("alice", "  中文 🦊\n kept  ", "shared-token"),
            ExternalProtocolPeer.WeixinText("stranger", "/whoami another", "cached-before-auth")
        );
        peer.WeixinMessages(
            "weixin-b",
            ExternalProtocolPeer.WeixinText("bob", "other instance", "bob-context")
        );
        await TelegramChannelTests.Until(() =>
            f.Owner.Entry.Snapshot().Queue.Count == 1
            && beta.Entry.Snapshot().Queue.Count == 1
            && peer.Sent("weixin-a").Length > 0
        );
        var item = f.Owner.Entry.Snapshot().Queue.Single();
        Assert.Equal("alice", item.Source!.SenderId);
        Assert.Equal("alpha", item.Source.ChannelId);
        Assert.Contains("  中文 🦊\n kept  ", item.Parts!.Single()["system"]!.GetValue<string>());
        Assert.Null(f.Manager.ChannelBinding("alpha:stranger"));
        Assert.Equal("cached-before-auth", f.Manager.ManagedChannels.Weixin.Context("stranger"));
        Assert.Null(
            (
                await f.ToolAsync(
                    "send_to_channel",
                    new JsonObject { ["channelTargetId"] = "beta:alice", ["message"] = "跨实例 🦊" }
                )
            )!["error"]
        );
        var sent = peer.Sent("weixin-b").Last();
        Assert.Equal("shared-token", SessionWait.Text(sent.Body["msg"]!["context_token"]));
        Assert.Equal("alice", SessionWait.Text(sent.Body["msg"]!["to_user_id"]));
        Assert.Equal(2, SessionWait.Number(sent.Body["msg"]!["message_type"]));
        Assert.Equal(2, SessionWait.Number(sent.Body["msg"]!["message_state"]));
        Assert.Equal("", SessionWait.Text(sent.Body["msg"]!["from_user_id"]));
        Assert.Matches(
            "^foxwarm-weixin-[a-f0-9]{16}$",
            SessionWait.Text(sent.Body["msg"]!["client_id"])!
        );
        Assert.Equal(
            "跨实例 🦊",
            SessionWait.Text(sent.Body["msg"]!["item_list"]![0]!["text_item"]!["text"])
        );
        Assert.Contains("跨实例", Encoding.UTF8.GetString(sent.Bytes));
        foreach (
            var call in peer.Calls.Where(call =>
                call.Path.Contains("/ilink/bot/", StringComparison.Ordinal) && call.Method == "POST"
            )
        )
        {
            Assert.Equal("ilink_bot_token", call.Headers["AuthorizationType"]);
            Assert.Equal("synthetic-route", call.Headers["SKRouteTag"]);
            Assert.Equal(call.Bytes.Length.ToString(), call.Headers["Content-Length"]);
            Assert.Equal("application/json", call.Headers["Content-Type"]);
            Assert.True(
                uint.TryParse(
                    Encoding.UTF8.GetString(Convert.FromBase64String(call.Headers["X-WECHAT-UIN"])),
                    out _
                )
            );
            Assert.Equal(
                ProductVersion.Value,
                SessionWait.Text(call.Body["base_info"]!["channel_version"])
            );
        }
        Assert.Contains(
            peer.Calls,
            call =>
                call.Key == "weixin-a"
                && call.Path.EndsWith("/getupdates", StringComparison.Ordinal)
                && SessionWait
                    .Text(call.Body["get_updates_buf"])
                    ?.StartsWith("cursor-", StringComparison.Ordinal) == true
        );
        await f.Configuration.SaveAppAsync(
            new JsonObject { ["channels"] = channels.DeepClone() }.ToJsonString()
        );
        Assert.Equal("shared-token", f.Manager.ManagedChannels.Weixin.Context("alice"));
        await f.Manager.ChannelRegistry.SendAsync("alpha:alice", "after reload", default);
        Assert.Equal(
            "shared-token",
            SessionWait.Text(peer.Sent("weixin-a").Last().Body["msg"]!["context_token"])
        );
        Assert.NotNull(
            (
                await f.ToolAsync(
                    "send_to_channel",
                    new JsonObject
                    {
                        ["channelTargetId"] = "alpha:missing",
                        ["message"] = "cannot reply",
                    }
                )
            )!["error"]
        );
        Assert.Null(new WeixinApi(null).Context("alice"));
        await f.Manager.ChannelRegistry.Get("alpha")!.Typing!("alice", default);
        Assert.DoesNotContain(
            peer.Calls,
            call => call.Path.EndsWith("/sendtyping", StringComparison.Ordinal)
        );
        Assert.Null(f.Manager.ChannelRegistry.Get("alpha")!.SendFile);
        peer.Respond = call =>
            Task.FromResult<IResult?>(
                call.Path.EndsWith("/sendmessage", StringComparison.Ordinal)
                    ? Results.Text("not JSON, but accepted HTTP")
                    : null
            );
        await f.Manager.ChannelRegistry.SendAsync("alpha:alice", "HTTP-only success", default);
        peer.Respond = call =>
            Task.FromResult<IResult?>(
                call.Path.EndsWith("/sendmessage", StringComparison.Ordinal)
                    ? Results.Text("controlled failure", statusCode: 403)
                    : null
            );
        Assert.NotNull(
            (
                await f.ToolAsync(
                    "send_to_channel",
                    new JsonObject { ["channelTargetId"] = "alpha:alice", ["message"] = "failed" }
                )
            )!["error"]
        );
        Assert.DoesNotContain("shared-token", await File.ReadAllTextAsync(f.Configuration.AppPath));
    }
}
