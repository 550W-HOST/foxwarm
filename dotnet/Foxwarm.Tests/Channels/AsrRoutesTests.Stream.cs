using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;

namespace Foxwarm.Tests;

public sealed partial class AsrRoutesTests
{
    [Fact]
    public async Task Real_PCM_stream_preserves_browser_start_ready_audio_stop_final_and_extensions()
    {
        await using var f = await Fixture.Create(prefix: true);
        using var socket = await f.Connect("/prefix/api/asr/stream", "https://public.example");
        var context = new string('c', 2500) + "LATEST-DRAFT-TAIL-SENTINEL";
        await Send(
            socket,
            new
            {
                type = "start",
                context,
                language = " English ",
                extension = "retained",
            }
        );
        Assert.Equal("ready", (await Json(socket))["type"]!.ToString());
        await socket.SendAsync(
            new byte[] { 1, 0, 255 },
            WebSocketMessageType.Binary,
            false,
            default
        );
        await socket.SendAsync(new byte[] { 127 }, WebSocketMessageType.Binary, true, default);
        Assert.Equal("long hypothesis", (await Json(socket))["text"]!.ToString());
        Assert.Equal("short", (await Json(socket))["text"]!.ToString());
        await Send(socket, new { type = "stop" });
        var final = await Json(socket);
        Assert.Equal("scripted final", final["text"]!.ToString());
        Assert.Equal("final", final["type"]!.ToString());
        Assert.Equal("service extension", final["extension"]!.ToString());
        Assert.Equal(4, f.AudioLength);
        Assert.Equal(context, f.Controls[0]["context"]!.ToString());
        Assert.Equal(" English ", f.Controls[0]["language"]!.ToString());
        Assert.Equal("retained", f.Controls[0]["extension"]!.ToString());
        Assert.All(f.ReceivedCookies, value => Assert.Empty(value));
        Assert.All(f.ReceivedOrigins, value => Assert.Empty(value));
        await socket.CloseAsync(WebSocketCloseStatus.NormalClosure, "browser final", default);
    }
}
