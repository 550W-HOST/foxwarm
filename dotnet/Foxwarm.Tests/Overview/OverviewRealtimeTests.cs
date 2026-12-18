using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// The `overview` topic of the WebUI socket: administrator-only, started behind the applied
// subscription revision, kept across revisions with the same ID and stopped without it.
public sealed class OverviewRealtimeTests
{
    private sealed class Client(ClientWebSocket socket, CancellationToken token) : IDisposable
    {
        internal async Task<JsonObject?> ReadAsync()
        {
            using var stream = new MemoryStream();
            var buffer = new byte[8192];
            WebSocketReceiveResult result;
            do
            {
                result = await socket.ReceiveAsync(buffer, token);
                if (result.MessageType == WebSocketMessageType.Close)
                    return null;
                stream.Write(buffer, 0, result.Count);
            } while (!result.EndOfMessage);
            return JsonNode.Parse(stream.ToArray())!.AsObject();
        }

        internal async Task<JsonObject> ReadUntilAsync(Func<JsonObject, bool> match)
        {
            while (await ReadAsync() is { } frame)
                if (match(frame))
                    return frame;
            throw new InvalidOperationException("Socket closed before the expected frame.");
        }

        internal Task SubscribeAsync(long revision, JsonNode? overview, params string[] sessions)
        {
            var message = new JsonObject
            {
                ["type"] = "set-subscriptions",
                ["revision"] = revision,
                ["sessionListActive"] = false,
                ["sessionListIds"] = new JsonArray(),
                ["sessionIds"] = new JsonArray(
                    sessions.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
                ),
            };
            if (overview is not null)
                message["overview"] = overview;
            return socket.SendAsync(
                Encoding.UTF8.GetBytes(message.ToJsonString()),
                WebSocketMessageType.Text,
                true,
                token
            );
        }

        public void Dispose() => socket.Dispose();
    }

    private static string Type(JsonObject frame) => frame["type"]?.GetValue<string>() ?? "";

    [Fact]
    public async Task Overview_topic_is_administrator_only_and_follows_the_subscription()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        var app = ConfigurationYaml.Parse(
            "access:\n  identities: {alice: {token: synthetic-alice, surfaces: {webui: {sessions: [chat]}}}}\n",
            "app config"
        );
        app["vector"] = false;
        app["dbWorkers"] = false;
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "config.yaml"),
            app.ToJsonString()
        );
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "models.yaml"),
            """
            {"default":"local","providers":{"local":{"providerType":"openai-responses","baseUrl":"http://127.0.0.1:1","models":["wire"]}}}
            """
        );
        var config = new ModelConfiguration(data);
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
            Path.Combine(temp.Path, "work"),
            options,
            config.Models
        );
        await manager.LoadMainHostAsync();
        var chat = await manager.CreateNamedAsync("main", "chat", null, null);
        chat.Registry.TriggerOverride = _ => Task.CompletedTask;
        await using var terminals = new Foxwarm.Terminal.TerminalRegistry(data, default);
        var server = new HttpServer(
            [],
            0,
            "synthetic-admin",
            null,
            manager,
            terminals,
            webUiEnabled: true
        );
        var runtime = new SessionRuntime(manager);
        new WebUIChannel(
            manager,
            runtime,
            new MessageRouter(runtime),
            terminals,
            server.Downloads
        ).Register(server.App);
        await server.App.StartAsync();
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var uri = new UriBuilder(server.App.Urls.Single())
        {
            Scheme = "ws",
            Path = "/api/webui/stream",
        }.Uri;
        async Task<Client> Connect(string token)
        {
            var socket = new ClientWebSocket();
            socket.Options.SetRequestHeader("Authorization", "Bearer " + token);
            await socket.ConnectAsync(uri, stop.Token);
            var client = new Client(socket, stop.Token);
            Assert.Equal("connected", Type((await client.ReadAsync())!));
            return client;
        }
        try
        {
            // A scoped identity can't subscribe, even beside its own Session.
            using (var alice = await Connect("synthetic-alice"))
            {
                await alice.SubscribeAsync(1, new JsonObject { ["id"] = "ov" }, "chat");
                var refused = await alice.ReadUntilAsync(frame => Type(frame) == "protocol-error");
                Assert.Equal(
                    "WebUI subscription is not bound to this session.",
                    refused["message"]!.GetValue<string>()
                );
                Assert.Null(await alice.ReadAsync());
            }
            Assert.False(manager.Overview.Active);

            using (var invalid = await Connect("synthetic-admin"))
            {
                await invalid.SubscribeAsync(1, new JsonObject { ["id"] = 7 });
                var refused = await invalid.ReadUntilAsync(frame =>
                    Type(frame) == "protocol-error"
                );
                Assert.Equal(
                    "Invalid overview subscription.",
                    refused["message"]!.GetValue<string>()
                );
            }

            using var admin = await Connect("synthetic-admin");
            await admin.SubscribeAsync(1, new JsonObject { ["id"] = "ov-1" });
            var snapshot = await admin.ReadUntilAsync(frame => Type(frame) == "overview-snapshot");
            Assert.Equal("ov-1", snapshot["overviewId"]!.GetValue<string>());
            Assert.Contains(
                snapshot["topology"]!["agents"]!.AsArray(),
                row => row!["agent"]!.GetValue<string>() == "main"
            );
            Assert.Equal("master", snapshot["topology"]!["nodes"]![0]!["id"]!.GetValue<string>());
            Assert.True(manager.Overview.Active);

            // WebUI input reaches the subscriber as a delta.
            using var http = new HttpClient { BaseAddress = new Uri(server.App.Urls.Single()) };
            http.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-admin");
            using (
                var sent = await http.PostAsJsonAsync(
                    "/api/sessions/chat/message",
                    new { text = "hello" }
                )
            )
                Assert.True(sent.IsSuccessStatusCode);
            var delta = await admin.ReadUntilAsync(frame =>
                Type(frame) == "overview-delta"
                && (frame["events"] as JsonArray ?? []).Any(value =>
                    value!["kind"]!.GetValue<string>() == "input"
                )
            );
            Assert.Equal("ov-1", delta["overviewId"]!.GetValue<string>());
            var input = delta["events"]!
                .AsArray()
                .First(value => value!["kind"]!.GetValue<string>() == "input")!;
            Assert.Equal(chat.Id, input["sessionId"]!.GetValue<string>());
            Assert.Equal("webui", input["source"]!.GetValue<string>());

            // The same ID survives a new revision; dropping it stops the feed.
            await admin.SubscribeAsync(2, new JsonObject { ["id"] = "ov-1" }, chat.Id);
            await admin.ReadUntilAsync(frame => Type(frame) == "subscriptions-applied");
            Assert.True(manager.Overview.Active);
            await admin.SubscribeAsync(3, null);
            await admin.ReadUntilAsync(frame =>
                Type(frame) == "subscriptions-applied" && frame["revision"]?.GetValue<long>() == 3
            );
            for (var attempt = 0; attempt < 100 && manager.Overview.Active; attempt++)
                await Task.Delay(20);
            Assert.False(manager.Overview.Active);
        }
        finally
        {
            await server.App.StopAsync();
            await server.App.DisposeAsync();
            await manager.ShutdownAsync();
        }
    }
}
