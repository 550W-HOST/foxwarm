using System.Net;
using System.Net.Http.Headers;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class MatrixSendContractsTests
{
    private const string EncryptionError =
        "This room is configured to use encryption, but your client does not support encryption.";

    [Theory]
    [InlineData("state")]
    [InlineData("org.matrix.msc4222.state_after")]
    [InlineData("timeline")]
    [InlineData("invite_state")]
    public async Task Real_sync_encryption_state_refuses_shared_text_and_file_sends_without_restricting_unknown_rooms(
        string section
    )
    {
        await using var peer = await ExternalProtocolPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = peer.Matrix() },
            dependencies: peer.Dependencies
        );
        await f.Manager.ManagedChannels!.ReloadAsync();
        await TelegramChannelTests.Until(() =>
            peer.Calls.Count(call => call.Path.EndsWith("/sync")) >= 2
        );
        var transport = f.Manager.ChannelRegistry.Get("alpha")!;
        await transport.Send("!unknown:fixture", "unknown is allowed", new(), default);
        await transport.Send("!room:fixture", "not yet encrypted", new(), default);
        var syncCount = peer.Calls.Count(call => call.Path.EndsWith("/sync"));
        peer.Push(
            "matrix-a",
            new JsonObject
            {
                ["next_batch"] = "encryption",
                ["rooms"] = new JsonObject
                {
                    [section == "invite_state" ? "invite" : "join"] = new JsonObject
                    {
                        ["!room:fixture"] = new JsonObject
                        {
                            [section] = new JsonObject
                            {
                                ["events"] = new JsonArray(
                                    new JsonObject
                                    {
                                        ["type"] = "m.room.encryption",
                                        ["state_key"] = "",
                                        ["content"] = new JsonObject
                                        {
                                            ["algorithm"] = "m.megolm.v1.aes-sha2",
                                        },
                                    }
                                ),
                            },
                        },
                    },
                },
            }
        );
        await TelegramChannelTests.Until(() =>
            peer.Calls.Count(call => call.Path.EndsWith("/sync")) > syncCount
        );
        var sentBefore = peer.Sent("matrix-a").Length;
        var text = await f.ToolAsync(
            "send_to_channel",
            new JsonObject
            {
                ["channelTargetId"] = "alpha:!room:fixture",
                ["message"] = "private text",
            }
        );
        Assert.Contains(EncryptionError, text!.ToJsonString());
        var file = Path.Combine(f.Work, "private.txt");
        await File.WriteAllTextAsync(file, "synthetic file");
        var caption = await f.ToolAsync(
            "send_file",
            new JsonObject
            {
                ["channelTargetId"] = "alpha:!room:fixture",
                ["filePath"] = file,
                ["caption"] = "private caption",
            }
        );
        Assert.Contains(EncryptionError, caption!.ToJsonString());
        Assert.DoesNotContain(peer.Calls, call => call.Path.EndsWith("/upload"));
        var noCaption = await f.ToolAsync(
            "send_file",
            new JsonObject { ["channelTargetId"] = "alpha:!room:fixture", ["filePath"] = file }
        );
        Assert.Contains(EncryptionError, noCaption!.ToJsonString());
        // Source uploads an uncaptioned file before sendEvent performs its encryption check.
        Assert.Single(peer.Calls, call => call.Path.EndsWith("/upload"));
        Assert.Equal(sentBefore, peer.Sent("matrix-a").Length);
        await transport.Send("!unknown:fixture", "still allowed", new(), default);
        peer.MatrixEvents(
            "matrix-a",
            "!plain:fixture",
            ExternalProtocolPeer.MatrixText("plain", "hello")
        );
        await TelegramChannelTests.Until(() =>
            peer.Calls.Any(call =>
                call.Query.GetValueOrDefault("since")?.StartsWith("cursor-") == true
            )
        );
        await transport.Send("!plain:fixture", "known unencrypted", new(), default);
    }
}
