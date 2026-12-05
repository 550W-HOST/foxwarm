using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class WebUiRealtimeRevisionTests
{

    [Fact]
    public async Task Missing_authority_error_precedes_close_over_real_websockets()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        using (var catalog = new SessionCatalog(data))
        {
            catalog.Initialize();
            catalog.Upsert([SessionCatalogTests.Row("known", 0)]);
        }
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        await using var manager = new SessionManager(
            data,
            work,
            options,
            HostModels.ForTest(options)
        );
        await manager.LoadAsync();
        await manager.CreateNamedAsync("main", "healthy", null, null);
        await using var terminals = new Foxwarm.Terminal.TerminalRegistry(
            data,
            CancellationToken.None
        );
        var runtime = new SessionRuntime(manager);
        var server = new HttpServer(
            [],
            0,
            "owned-test",
            null,
            manager,
            terminals,
            webUiEnabled: true
        );
        new WebUIChannel(
            manager,
            runtime,
            new MessageRouter(runtime),
            terminals,
            server.Downloads
        ).Register(server.App);
        await server.App.StartAsync();
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        try
        {
            var uri = new UriBuilder(server.App.Urls.Single())
            {
                Scheme = "ws",
                Path = "/api/webui/stream",
            }.Uri;
            async Task Probe()
            {
                using var socket = new ClientWebSocket();
                socket.Options.SetRequestHeader("Authorization", "Bearer owned-test");
                await socket.ConnectAsync(uri, stop.Token);
                async Task<JsonObject?> ReadFrame()
                {
                    using var stream = new MemoryStream();
                    var buffer = new byte[4096];
                    WebSocketReceiveResult result;
                    do
                    {
                        result = await socket.ReceiveAsync(buffer, stop.Token);
                        if (result.MessageType == WebSocketMessageType.Close)
                            return null;
                        stream.Write(buffer, 0, result.Count);
                    } while (!result.EndOfMessage);
                    return JsonNode.Parse(stream.ToArray())!.AsObject();
                }
                async Task Subscribe(long revision, params string[] ids)
                {
                    var message = new JsonObject
                    {
                        ["type"] = "set-subscriptions",
                        ["revision"] = revision,
                        ["sessionListActive"] = false,
                        ["sessionListIds"] = new JsonArray(),
                        ["sessionIds"] = new JsonArray(
                            ids.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
                        ),
                    };
                    await socket.SendAsync(
                        Encoding.UTF8.GetBytes(message.ToJsonString()),
                        WebSocketMessageType.Text,
                        true,
                        stop.Token
                    );
                }
                Assert.Equal("connected", (await ReadFrame())?["type"]?.ToString());
                await Subscribe(1, "healthy");
                JsonObject? frame;
                do
                {
                    frame = await ReadFrame();
                    Assert.NotNull(frame);
                } while (frame["type"]?.ToString() != "subscriptions-applied");
                await Subscribe(2, "healthy", "known");
                var seenError = false;
                while ((frame = await ReadFrame()) is not null)
                {
                    if (frame["code"]?.ToString() == "SESSION_STATE_UNAVAILABLE")
                    {
                        Assert.Equal(2, frame["revision"]!.GetValue<int>());
                        seenError = true;
                    }
                    Assert.NotEqual("session-deleted", frame["type"]?.ToString());
                }
                Assert.True(seenError);
                await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", stop.Token);
            }
            await Task.WhenAll(Enumerable.Range(0, 32).Select(_ => Probe()));
        }
        finally
        {
            await server.App.StopAsync();
            await server.App.DisposeAsync();
        }
    }
}
