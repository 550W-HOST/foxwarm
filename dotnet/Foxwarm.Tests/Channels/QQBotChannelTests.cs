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
        Assert.Contains("foxwarm-file", Queued(guest));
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
        await Until(() =>
            peer.Sent.Any(call =>
                (SessionWait.Text(call.Body["content"]) ?? "").Contains("Unauthorized")
            )
        );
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
                && call.Body["msg_type"]?.ToString() == "0"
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
}
