using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// WebUI send delivery modes and the queued-message routes, through the real HTTP host.
[Trait("Backend", "neutral")]
public sealed class WebUiSendDeliveryTests
{
    [Fact]
    public async Task Messages_choose_delivery_and_queued_messages_can_be_changed_or_removed()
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
        using var admin = new HttpClient { BaseAddress = new Uri(server.App.Urls.Single()) };
        admin.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-admin");
        using var alice = new HttpClient { BaseAddress = new Uri(server.App.Urls.Single()) };
        alice.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-alice");
        try
        {
            await chat.Entry.SaveLane.StartWaitAsync(
                new JsonObject
                {
                    ["id"] = "w",
                    ["startedAt"] = 1,
                    ["waitForInput"] = true,
                }
            );
            async Task<HttpStatusCode> Post(HttpClient client, string path, JsonObject body)
            {
                using var response = await client.PostAsJsonAsync(path, body);
                return response.StatusCode;
            }
            Assert.Equal(
                HttpStatusCode.Accepted,
                await Post(
                    admin,
                    "/api/sessions/chat/message",
                    new JsonObject
                    {
                        ["text"] = "after your work",
                        ["clientMessageId"] = "c1",
                        ["delivery"] = "when-idle",
                    }
                )
            );
            var item = Assert.Single(chat.Entry.Snapshot().Queue);
            Assert.True(item.Held);
            Assert.NotNull(chat.Entry.Snapshot().Meta["wait"]);
            var history = await admin.GetFromJsonAsync<JsonObject>("/api/sessions/chat/history");
            var preview = Assert.Single(history!["queuedMessages"]!.AsArray())!;
            Assert.Equal("when-idle", SessionWait.Text(preview["__meta"]?["delivery"]));
            Assert.Equal("c1", SessionWait.Text(preview["__meta"]?["clientMessageId"]));

            Assert.Equal(
                HttpStatusCode.BadRequest,
                await Post(
                    admin,
                    "/api/sessions/chat/message",
                    new JsonObject { ["text"] = "x", ["delivery"] = "later" }
                )
            );
            Assert.Equal(
                HttpStatusCode.BadRequest,
                await Post(
                    admin,
                    "/api/sessions/chat/message",
                    new JsonObject { ["text"] = "/stop", ["delivery"] = "no-wake" }
                )
            );
            Assert.Equal(
                HttpStatusCode.Forbidden,
                await Post(
                    alice,
                    "/api/sessions/chat/message",
                    new JsonObject { ["text"] = "x", ["delivery"] = "no-wake" }
                )
            );
            Assert.Equal(
                HttpStatusCode.Forbidden,
                await Post(
                    alice,
                    "/api/sessions/chat/queue/c1",
                    new JsonObject { ["delivery"] = "now" }
                )
            );
            Assert.Equal(
                HttpStatusCode.BadRequest,
                await Post(
                    admin,
                    "/api/sessions/chat/queue/c1",
                    new JsonObject { ["delivery"] = "someday" }
                )
            );
            Assert.Equal(
                HttpStatusCode.OK,
                await Post(
                    admin,
                    "/api/sessions/chat/queue/c1",
                    new JsonObject { ["delivery"] = "no-wake" }
                )
            );
            Assert.Equal(QueueDelivery.NoWake, Assert.Single(chat.Entry.Snapshot().Queue).Delivery);
            Assert.NotNull(chat.Entry.Snapshot().Meta["wait"]);
            using (var removed = await admin.DeleteAsync("/api/sessions/chat/queue/c1"))
                Assert.Equal(HttpStatusCode.OK, removed.StatusCode);
            Assert.Empty(chat.Entry.Snapshot().Queue);
            using (var gone = await admin.DeleteAsync("/api/sessions/chat/queue/c1"))
            {
                Assert.Equal(HttpStatusCode.Conflict, gone.StatusCode);
                var body = await gone.Content.ReadFromJsonAsync<JsonObject>();
                Assert.Equal("QUEUED_MESSAGE_GONE", SessionWait.Text(body!["code"]));
            }
        }
        finally
        {
            await server.App.StopAsync();
            await server.App.DisposeAsync();
            await manager.ShutdownAsync();
        }
    }
}
