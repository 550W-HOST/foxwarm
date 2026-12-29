using System.Net;
using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

public sealed class QQBotChannelTests
{
    private static Task Until(Func<bool> condition) => TelegramChannelTests.Until(condition);

    private static string Queued(SessionOwner owner) =>
        string.Join(
            "\n",
            owner
                .Entry.Snapshot()
                .Queue.SelectMany(item => item.Parts ?? [])
                .Select(part =>
                    SessionWait.Text(part["system"])
                    ?? SessionWait.Text(part["text"])
                    ?? part.ToJsonString()
                )
        );

    // The visible text of a sent message: Markdown content or plain content.
    private static string Text(ProtocolCall call) =>
        SessionWait.Text(call.Body["markdown"]?["content"])
        ?? SessionWait.Text(call.Body["content"])
        ?? "";

    private static IResult? Reject(ProtocolCall call, string type, long code) =>
        call.Path.EndsWith("/messages") && call.Body["msg_type"]?.ToString() == type
            ? Results.Json(
                new
                {
                    message = "rejected",
                    code,
                    err_code = code,
                },
                statusCode: 400
            )
            : null;

    private static async Task<(ExternalChannelFixture F, RegisteredChannel Adapter)> Connected(
        QQBotPeer peer
    )
    {
        var f = await ExternalChannelFixture.CreateAsync(
            new() { ["qq"] = peer.Config() },
            dependencies: peer.Dependencies
        );
        f.Manager.AttachChannel("qq:c2c:alice", f.Owner);
        await Start(f, peer);
        peer.Push("C2C_MESSAGE_CREATE", QQBotPeer.Message("inbound", "first"));
        await Until(() => f.Owner.Entry.Snapshot().Queue.Count == 1);
        return (f, f.Manager.ChannelRegistry.Get("qq")!);
    }

    internal static async Task Start(ExternalChannelFixture f, QQBotPeer peer)
    {
        await f.Manager.ManagedChannels!.ReloadAsync();
        await Until(() => peer.Frames.Any(frame => frame["op"]?.ToString() == "2"));
        Assert.NotNull(f.Manager.ChannelRegistry.Get("qq"));
    }

    [Fact]
    public async Task Deferred_media_uses_original_authorization_actual_guest_owner_and_never_fetches_ambient_or_denied_media()
    {
        await using var peer = await QQBotPeer.StartAsync();
        peer.Assets["/asset"] = "fixture-file"u8.ToArray();
        var config = peer.Config();
        config["guestAgent"] = new JsonObject { ["agentId"] = "guest", ["isolated"] = false };
        await using var f = await ExternalChannelFixture.CreateAsync(
            new() { ["qq"] = config },
            dependencies: peer.Dependencies
        );
        await f.Manager.CreateAgentAsync("guest", createMainSession: false);
        await Start(f, peer);
        peer.Push(
            "GROUP_MESSAGE_CREATE",
            QQBotPeer.Message("ambient", "ambient", "denied", attachments: QQBotPeer.Attachment())
        );
        peer.Push(
            "GROUP_AT_MESSAGE_CREATE",
            QQBotPeer.Message("first", "first-guest", "denied", attachments: QQBotPeer.Attachment())
        );
        await Until(() => f.Manager.ChannelBinding("qq:group:room") is not null);
        var guest = await f.Manager.RequiredAsync(
            SessionWait.Text(f.Manager.ChannelBinding("qq:group:room")!["sessionId"])!
        );
        await Until(() => guest.Entry.Snapshot().Queue.Count == 1);
        Assert.Equal("guest", guest.Agent);
        Assert.DoesNotContain(peer.Calls, call => call.Path == "/asset");
        Assert.Contains("fixture.bin", Queued(guest));
        Assert.DoesNotContain("qpic", Queued(guest));
        Assert.DoesNotContain("foxwarm-file", Queued(guest));
        peer.Push(
            "GROUP_AT_MESSAGE_CREATE",
            QQBotPeer.Message(
                "second",
                "authorized-now",
                "denied",
                attachments: QQBotPeer.Attachment()
            )
        );
        await Until(() => guest.Entry.Snapshot().Queue.Count == 2);
        Assert.Single(peer.Calls, call => call.Path == "/asset");
        Assert.Contains("<foxwarm-file", Queued(guest));
        Assert.Contains("guest", Queued(guest));
        Assert.False(
            Directory.Exists(
                Path.Combine(f.Manager.AgentDirectory("main"), ".temp", "channel-files")
            )
        );
        Assert.Single(
            Directory.GetFiles(
                Path.Combine(f.Manager.AgentDirectory("guest"), ".temp", "channel-files"),
                "*",
                SearchOption.AllDirectories
            )
        );
        // A separate denied conversation without guest provisioning creates/saves nothing.
        var next = peer.Config();
        await f.Configuration.SaveAppAsync(
            new JsonObject { ["channels"] = new JsonObject { ["qq"] = next } }.ToJsonString()
        );
        peer.Push(
            "C2C_MESSAGE_CREATE",
            QQBotPeer.Message(
                "denied",
                "not-admitted",
                "stranger",
                attachments: QQBotPeer.Attachment()
            )
        );
        await Until(() => peer.Sent.Any(call => Text(call).Contains("Unauthorized")));
        Assert.Single(peer.Calls, call => call.Path == "/asset");
    }

    [Fact]
    public async Task Latest_passive_scope_direct_text_file_typing_quota_TTL_and_structured_expiration_share_one_sequence_allocator()
    {
        await using var peer = await QQBotPeer.StartAsync();
        var config = peer.Config();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new() { ["qq"] = config },
            dependencies: peer.Dependencies
        );
        f.Manager.AttachChannel("qq:c2c:alice", f.Owner);
        await Start(f, peer);
        var adapter = f.Manager.ChannelRegistry.Get("qq")!;
        peer.Push("C2C_MESSAGE_CREATE", QQBotPeer.Message("inbound", "first"));
        await Until(() => f.Owner.Entry.Snapshot().Queue.Count == 1);
        await adapter.Typing!("c2c:alice", default);
        await adapter.Send("c2c:alice", "direct", new(), default);
        Assert.Null(peer.Sent.Last().Body["msg_id"]);
        await Task.WhenAll(
            Enumerable
                .Range(0, 4)
                .Select(i =>
                    adapter.Send(
                        "c2c:alice",
                        "automatic-" + i,
                        new(PresentationTurnId: "turn"),
                        default
                    )
                )
        );
        await adapter.Send("c2c:alice", "fifth", new(TurnFinal: true), default);
        Assert.Equal(
            4,
            peer.Sent.Count(call =>
                SessionWait.Text(call.Body["msg_id"]) == "inbound"
                && call.Body["msg_type"]?.ToString() == "2"
            )
        );
        Assert.Null(peer.Sent.Last().Body["msg_id"]);
        peer.Push("C2C_MESSAGE_CREATE", QQBotPeer.Message("expired", "second"));
        await Until(() => f.Owner.Entry.Snapshot().Queue.Count == 2);
        peer.Respond = call =>
            Task.FromResult<IResult?>(
                call.Path.EndsWith("/messages")
                && SessionWait.Text(call.Body["msg_id"]) == "expired"
                    ? Results.Json(new { err_code = "40034005" }, statusCode: 400)
                    : null
            );
        var before = peer.Sent.Count();
        await adapter.Send("c2c:alice", "expiration", new(TurnFinal: true), default);
        var attempts = peer.Sent.Skip(before).ToArray();
        Assert.Equal(2, attempts.Length);
        Assert.Equal(
            attempts[0].Body["msg_seq"]!.ToString(),
            attempts[1].Body["msg_seq"]!.ToString()
        );
        Assert.Null(attempts[1].Body["msg_id"]);
        peer.Now = peer.Now.AddMinutes(3);
        await adapter.Send("c2c:alice", "aged", new(TurnFinal: true), default);
        Assert.Null(peer.Sent.Last().Body["msg_id"]);
        var file = Path.Combine(f.Work, "file.bin");
        await File.WriteAllTextAsync(file, "test payload");
        var count = peer.Sent.Count();
        await adapter.SendFile!(
            "c2c:alice",
            new(file, "file.bin", null, false),
            "caption",
            default
        );
        Assert.Single(peer.Sent.Skip(count));
        Assert.Equal("7", peer.Sent.Last().Body["msg_type"]!.ToString());
        await f.Configuration.SaveAppAsync(
            new JsonObject
            {
                ["channels"] = new JsonObject
                {
                    ["qq"] = config.DeepClone(),
                    ["second"] = config.DeepClone(),
                },
            }.ToJsonString()
        );
        await f.Manager.ManagedChannels!.ReloadAsync();
        await f
            .Manager.ChannelRegistry.Get("second")!
            .Send("group:room", "other-instance", new(), default);
        var sequences = peer.Sent.Select(call => call.Body["msg_seq"]!.GetValue<uint>()).ToArray();
        Assert.All(sequences, sequence => Assert.InRange(sequence, 1u, uint.MaxValue));
        Assert.Equal(sequences.Length - 1, sequences.Distinct().Count()); // exactly one expiration retry
    }

    private static JsonObject Mention(string id, bool you = false, string? nickname = null) =>
        new()
        {
            ["member_openid"] = id,
            ["is_you"] = you,
            ["member_nickname"] = nickname,
        };

    [Fact]
    public async Task Bot_mentions_are_removed_before_command_detection_and_other_mentions_read_as_names()
    {
        await using var peer = await QQBotPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new() { ["qq"] = peer.Config() },
            dependencies: peer.Dependencies
        );
        f.Manager.AttachChannel("qq:group:room", f.Owner);
        await Start(f, peer);
        // The /whoami reply.
        int Diagnostics() => peer.Sent.Count(call => Text(call).Contains("Channel Target ID"));
        // The current AT shape leads with the bot's token, repeated here, and has no entry
        // for the bot in `mentions`.
        peer.Push(
            "GROUP_AT_MESSAGE_CREATE",
            QQBotPeer.Message("at-command", "<@BOTID> <@BOTID>  /whoami")
        );
        await Until(() => Diagnostics() == 1);
        // The old shape without a token still works.
        peer.Push("GROUP_AT_MESSAGE_CREATE", QQBotPeer.Message("old-command", " /whoami"));
        await Until(() => Diagnostics() == 2);
        Assert.Empty(f.Owner.Entry.Snapshot().Queue);
        // All-message shape: `is_you` marks the bot. Named members and @all read as names; an
        // unnamed member and a mid-text bot mention keep their tokens.
        var chat = QQBotPeer.Message(
            "all-message",
            "<@BOTID> hi <@CAROL>, <@all> and <@DAVE> ask <@BOTID>"
        );
        chat["mentions"] = new JsonArray(
            Mention("BOTID", you: true),
            Mention("CAROL", nickname: "Carol"),
            Mention("DAVE")
        );
        peer.Push("GROUP_MESSAGE_CREATE", chat);
        await Until(() => f.Owner.Entry.Snapshot().Queue.Count == 1);
        Assert.Contains("hi @Carol, @all and <@DAVE> ask <@BOTID>", Queued(f.Owner));
        Assert.DoesNotContain("<@BOTID> hi", Queued(f.Owner));
        // A leading mention of another member is not the bot, even in an AT event.
        var other = QQBotPeer.Message("at-other", "<@CAROL> please check");
        other["mentions"] = new JsonArray(Mention("CAROL", nickname: "Carol"));
        peer.Push("GROUP_AT_MESSAGE_CREATE", other);
        await Until(() => f.Owner.Entry.Snapshot().Queue.Count == 2);
        Assert.Contains("@Carol please check", Queued(f.Owner));
        // Guild content mentions the READY user as <@!id>.
        peer.Push(
            "READY",
            new JsonObject
            {
                ["session_id"] = "fixture-session",
                ["user"] = new JsonObject { ["id"] = "SELFBOT" },
            }
        );
        peer.Push("AT_MESSAGE_CREATE", QQBotPeer.Message("guild-command", "<@!SELFBOT> /whoami"));
        await Until(() =>
            peer.Sent.Any(call =>
                call.Path == "/channels/guild-channel/messages"
                && Text(call).Contains("Channel Target ID")
            )
        );
    }

    [Fact]
    public async Task Scene_text_is_converted_Markdown_while_guild_text_typing_and_media_keep_their_bodies()
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, adapter) = await Connected(peer);
        await using var _ = f;
        const string reply = "### Result\n| Name | Age |\n|---|---|\n| Alice | 30 |";
        await adapter.Send("c2c:alice", reply, new(TurnFinal: true), default);
        var sent = peer.Sent.Last().Body;
        Assert.Equal("2", sent["msg_type"]!.ToString());
        Assert.Equal(
            "**Result**\n\n- **Alice** · Age: 30",
            SessionWait.Text(sent["markdown"]!["content"])
        );
        Assert.Null(sent["content"]);
        Assert.Null(sent["keyboard"]);
        Assert.Equal("inbound", SessionWait.Text(sent["msg_id"]));
        Assert.NotNull(sent["msg_seq"]);
        await adapter.Send("group:room", "**group**", new(), default);
        Assert.Equal("/v2/groups/room/messages", peer.Sent.Last().Path);
        Assert.Equal("2", peer.Sent.Last().Body["msg_type"]!.ToString());
        Assert.Null(peer.Sent.Last().Body["msg_id"]);
        // Guild and DM use the channel API: unchanged plain content, no Markdown.
        await adapter.Send("guild:chan", "**guild**", new(), default);
        await adapter.Send("dm:guild", "**dm**", new(), default);
        foreach (var call in peer.Sent.TakeLast(2))
        {
            Assert.Null(call.Body["msg_type"]);
            Assert.Null(call.Body["markdown"]);
            Assert.StartsWith("**", SessionWait.Text(call.Body["content"]));
        }
        await adapter.Typing!("c2c:alice", default);
        var typing = peer.Sent.Last().Body;
        Assert.Equal("6", typing["msg_type"]!.ToString());
        Assert.Null(typing["markdown"]);
        var file = Path.Combine(f.Work, "file.bin");
        await File.WriteAllTextAsync(file, "test payload");
        await adapter.SendFile!(
            "c2c:alice",
            new(file, "file.bin", null, false),
            "**caption**",
            default
        );
        var media = peer.Sent.Last().Body;
        Assert.Equal("7", media["msg_type"]!.ToString());
        Assert.Equal("**caption**", SessionWait.Text(media["content"]));
        Assert.Null(media["markdown"]);
    }

    [Fact]
    public async Task Markdown_permission_rejection_resends_plain_text_and_is_remembered_until_restart()
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, adapter) = await Connected(peer);
        await using var _ = f;
        peer.Respond = call => Task.FromResult(Reject(call, "2", 50056));
        var before = peer.Sent.Count();
        await adapter.Send("c2c:alice", "**first**", new(TurnFinal: true), default);
        var attempts = peer.Sent.Skip(before).ToArray();
        Assert.Equal(2, attempts.Length);
        Assert.Equal("2", attempts[0].Body["msg_type"]!.ToString());
        Assert.Equal("0", attempts[1].Body["msg_type"]!.ToString());
        Assert.Equal("**first**", SessionWait.Text(attempts[1].Body["content"]));
        Assert.Null(attempts[1].Body["markdown"]);
        Assert.Equal("inbound", SessionWait.Text(attempts[1].Body["msg_id"]));
        Assert.NotEqual(
            attempts[0].Body["msg_seq"]!.ToString(),
            attempts[1].Body["msg_seq"]!.ToString()
        );
        // Later messages of this instance go straight to plain text.
        before = peer.Sent.Count();
        await adapter.Send("group:room", "**second**", new(), default);
        var later = Assert.Single(peer.Sent.Skip(before));
        Assert.Equal("0", later.Body["msg_type"]!.ToString());
        // The resend kept the passive source message; the later direct send is proactive.
        Assert.Equal(
            1,
            peer.Sent.Count(call =>
                SessionWait.Text(call.Body["msg_id"]) == "inbound"
                && call.Body["msg_type"]?.ToString() == "0"
            )
        );
        // A restart forgets the outcome and tries Markdown again (an unchanged save no longer restarts it).
        await f.Manager.ManagedChannels!.ChangeAsync("restart", "qq");
        peer.Respond = null;
        before = peer.Sent.Count();
        await f.Manager.ChannelRegistry.Get("qq")!.Send("group:room", "**third**", new(), default);
        Assert.Equal("2", Assert.Single(peer.Sent.Skip(before)).Body["msg_type"]!.ToString());
    }

    [Fact]
    public async Task A_permission_code_is_not_remembered_when_plain_text_fails_too()
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, adapter) = await Connected(peer);
        await using var _ = f;
        peer.Respond = call =>
            Task.FromResult(Reject(call, "2", 11253) ?? Reject(call, "0", 11253));
        var error = await Assert.ThrowsAsync<QQBotApiException>(() =>
            adapter.Send("group:room", "**text**", new(), default)
        );
        Assert.Equal(11253L, error.Code);
        peer.Respond = null;
        var before = peer.Sent.Count();
        await adapter.Send("group:room", "**again**", new(), default);
        Assert.Equal("2", Assert.Single(peer.Sent.Skip(before)).Body["msg_type"]!.ToString());
    }

    [Fact]
    public async Task Invalid_content_resends_that_message_as_plain_text_without_turning_Markdown_off()
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, adapter) = await Connected(peer);
        await using var _ = f;
        peer.Respond = call =>
            Task.FromResult(Text(call) == "bad" ? Reject(call, "2", 40034011) : null);
        var before = peer.Sent.Count();
        await adapter.Send("group:room", "bad", new(), default);
        var attempts = peer.Sent.Skip(before).ToArray();
        Assert.Equal(
            new[] { "2", "0" },
            attempts.Select(call => call.Body["msg_type"]!.ToString())
        );
        before = peer.Sent.Count();
        await adapter.Send("group:room", "good", new(), default);
        Assert.Equal("2", Assert.Single(peer.Sent.Skip(before)).Body["msg_type"]!.ToString());
    }

    [Theory]
    [InlineData(500, null)]
    [InlineData(400, 40054007L)]
    public async Task Ambiguous_or_unrelated_failures_are_never_resent(int status, long? code)
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, adapter) = await Connected(peer);
        await using var _ = f;
        peer.Respond = call =>
            Task.FromResult<IResult?>(
                call.Path.EndsWith("/messages")
                    ? code is { } value
                        ? Results.Json(new { err_code = value }, statusCode: status)
                        : Results.StatusCode(status)
                    : null
            );
        var before = peer.Sent.Count();
        await Assert.ThrowsAsync<QQBotApiException>(() =>
            adapter.Send("group:room", "**text**", new(), default)
        );
        Assert.Equal("2", Assert.Single(peer.Sent.Skip(before)).Body["msg_type"]!.ToString());
    }
}
