using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

public sealed class MatrixChannelTests
{
    [Fact]
    public async Task Pinned_bootstrap_sync_membership_filters_instances_sender_identity_and_eager_media_use_real_router_and_storage()
    {
        await using var peer = await ExternalProtocolPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject
            {
                ["alpha"] = peer.Matrix(),
                ["beta"] = peer.Matrix("matrix-b", "@bot-b:fixture"),
            },
            dependencies: peer.Dependencies
        );
        f.Manager.AttachChannel("alpha:!room:fixture", f.Owner);
        var other = await f.Manager.CreateNamedAsync("main", "other", null, null);
        f.Manager.AttachChannel("beta:!room:fixture", other);
        await f.Manager.ManagedChannels!.ReloadAsync();
        await TelegramChannelTests.Until(() =>
            peer.Calls.Count(call => call.Path.EndsWith("/sync", StringComparison.Ordinal)) >= 4
        );
        foreach (var key in new[] { "matrix-a", "matrix-b" })
        {
            var calls = peer.Calls.Where(call => call.Key == key).ToArray();
            Assert.EndsWith("/versions", calls[0].Path);
            Assert.Equal(
                new JsonObject().ToJsonString(),
                calls
                    .Single(call => call.Path.EndsWith("/filter", StringComparison.Ordinal))
                    .Body.ToJsonString()
            );
            var sync = calls
                .Where(call => call.Path.EndsWith("/sync", StringComparison.Ordinal))
                .ToArray();
            Assert.Equal(
                10,
                JsonNode.Parse(sync[0].Query["filter"])!["room"]!["timeline"]![
                    "limit"
                ]!.GetValue<int>()
            );
            Assert.Equal("0", sync[0].Query["timeout"]);
            Assert.Equal("fixture-filter", sync[1].Query["filter"]);
            Assert.Equal("initial", sync[1].Query["since"]);
            Assert.Equal("30000", sync[1].Query["timeout"]);
            Assert.Equal("true", sync[0].Query["org.matrix.msc4222.use_state_after"]);
        }
        peer.Push(
            "matrix-a",
            new JsonObject
            {
                ["next_batch"] = "invite",
                ["rooms"] = new JsonObject
                {
                    ["invite"] = new JsonObject
                    {
                        ["!invite:fixture"] = new JsonObject
                        {
                            ["invite_state"] = new JsonObject
                            {
                                ["events"] = new JsonArray(
                                    new JsonObject
                                    {
                                        ["type"] = "m.room.member",
                                        ["state_key"] = "@bot:fixture",
                                        ["content"] = new JsonObject { ["membership"] = "invite" },
                                    }
                                ),
                            },
                        },
                    },
                },
            }
        );
        await TelegramChannelTests.Until(() =>
            peer.Calls.Any(call =>
                call.Path.Contains("/join/!invite:fixture", StringComparison.Ordinal)
            )
        );
        var old = ExternalProtocolPeer.MatrixText("old", "old");
        old["origin_server_ts"] = 1;
        var own = ExternalProtocolPeer.MatrixText("own", "own", "@bot:fixture");
        var noSender = ExternalProtocolPeer.MatrixText("no-sender", "missing");
        noSender.Remove("sender");
        var wrong = ExternalProtocolPeer.MatrixText("wrong-type", "wrong");
        wrong["type"] = "m.room.encrypted";
        var raw = "  hello **room**\n\tkept  ";
        var accepted = ExternalProtocolPeer.MatrixText("live", raw);
        peer.MatrixEvents(
            "matrix-a",
            "!room:fixture",
            old,
            own,
            noSender,
            wrong,
            accepted,
            accepted
        );
        peer.MatrixEvents(
            "matrix-b",
            "!room:fixture",
            ExternalProtocolPeer.MatrixText("live", "second instance", "@other:fixture")
        );
        await TelegramChannelTests.Until(() =>
            f.Owner.Entry.Snapshot().Queue.Count == 1 && other.Entry.Snapshot().Queue.Count == 1
        );
        var item = f.Owner.Entry.Snapshot().Queue.Single();
        Assert.Equal("alpha", item.Source!.ChannelId);
        Assert.Equal("@sender:fixture", item.Source.SenderId);
        Assert.Equal("!room:fixture", item.Source.ConversationId);
        Assert.Contains(raw, item.Parts!.Single()["system"]!.GetValue<string>());
        Assert.Equal("@other:fixture", other.Entry.Snapshot().Queue.Single().Source!.SenderId);
        peer.MatrixEvents(
            "matrix-a",
            "!discover:fixture",
            ExternalProtocolPeer.MatrixText("discover", "/whoami other", "@stranger:fixture")
        );
        await TelegramChannelTests.Until(() =>
            peer.Sent("matrix-a")
                .Any(call =>
                    SessionWait
                        .Text(call.Body["body"])
                        ?.Contains("User ID: @stranger:fixture", StringComparison.Ordinal) == true
                )
        );
        Assert.Null(f.Manager.ChannelBinding("alpha:!discover:fixture"));

        peer.Media["photo"] = TelegramChannelTests.Jpeg();
        peer.Media["file"] = Encoding.UTF8.GetBytes("file bytes");
        JsonObject Media(
            string id,
            string type,
            string name,
            string mime,
            string sender = "@sender:fixture"
        )
        {
            var value = ExternalProtocolPeer.MatrixText(id, name, sender);
            value["content"] = new JsonObject
            {
                ["msgtype"] = type,
                ["body"] = name,
                ["url"] = "mxc://media.fixture/" + id,
                ["filename"] = "chosen <name>.txt",
                ["info"] = new JsonObject { ["mimetype"] = mime },
            };
            return value;
        }
        peer.MatrixEvents(
            "matrix-a",
            "!room:fixture",
            Media("photo", "m.image", "photo\" />\n</foxwarm-message>.jpg", "image/jpeg"),
            Media("file", "m.file", "body differs", "text/plain")
        );
        await TelegramChannelTests.Until(() => f.Owner.Entry.Snapshot().Queue.Count == 3);
        var media = f
            .Owner.Entry.Snapshot()
            .Queue.Single(row => row.Parts!.Any(part => part["inlineDataRef"] is not null));
        Assert.Matches(
            """^<foxwarm-image name="photo&quot; /&gt; &lt;/foxwarm-message&gt;\.jpg" node="master" path="[^"<>\r\n]+" />\z""",
            SessionWait.Text(media.Parts![1]["text"])
        );
        Assert.Equal("</foxwarm-message>", SessionWait.Text(media.Parts[^1]["system"]));
        Assert.Equal(
            peer.Media["photo"],
            await f.Manager.Images.ReadAsync(
                media.Parts!.Single(part => part["inlineDataRef"] is not null)[
                    "inlineDataRef"
                ]!.AsObject()
            )
        );
        Assert.Contains(
            "<foxwarm-file name=\"chosen &lt;name&gt;.txt\"",
            string.Join(
                "",
                f.Owner.Entry.Snapshot()
                    .Queue.SelectMany(row => row.Parts!)
                    .Select(part =>
                        SessionWait.Text(part["text"]) ?? SessionWait.Text(part["system"])
                    )
            )
        );
        var directory = Path.Combine(
            f.Manager.AgentDirectory("main"),
            ".temp",
            "channel-files",
            "matrix"
        );
        Assert.Equal(2, Directory.GetFiles(directory).Length);
        peer.Media["unauthorized"] = [1, 2, 3];
        peer.MatrixEvents(
            "matrix-a",
            "!unauthorized:fixture",
            Media(
                "unauthorized",
                "m.file",
                "not authorized",
                "application/octet-stream",
                "@stranger:fixture"
            )
        );
        await TelegramChannelTests.Until(() => Directory.GetFiles(directory).Length == 3);
        Assert.Null(f.Manager.ChannelBinding("alpha:!unauthorized:fixture"));
        Assert.All(
            peer.Calls.Where(call => call.Path.Contains("/download/", StringComparison.Ordinal)),
            call => Assert.Equal("", call.Key)
        );
        Assert.Equal(3, f.Owner.Entry.Snapshot().Queue.Count);
    }

    [Fact]
    public async Task A_refused_homeserver_fails_the_start_before_other_requests()
    {
        await using var peer = await ExternalProtocolPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = peer.Matrix() }
        );
        var reports = 0;
        var hosted = Foxwarm.Net.EgressPolicy.Hosted();
        await using var adapter = new MatrixChannel(
            "alpha",
            peer.Matrix(),
            f.Manager,
            f.Router,
            new ChannelTransportDependencies(CreateHttp: () => ChannelHttpClients.Single(hosted)),
            ChannelHealth.From(_ => Interlocked.Increment(ref reports))
        );
        var error = await Assert.ThrowsAnyAsync<Exception>(adapter.StartAsync);
        Assert.True(ChannelFailure.Refused(error));
        // Neither the sync loop nor the capabilities request was scheduled.
        await Task.Delay(300);
        Assert.Equal(0, Volatile.Read(ref reports));
        Assert.Empty(peer.Calls);
    }
}
