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
    internal static async Task WithChat(Func<SessionManager, SessionOwner, HttpClient, HttpClient, Task> test, TempDirectory? existing = null)
    {
        using var fresh = existing is null ? new TempDirectory() : null;
        var temp = existing ?? fresh!;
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
        var chat = await manager.GetExistingAsync("chat") ?? await manager.CreateNamedAsync("main", "chat", null, null);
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
            await test(manager, chat, admin, alice);
        }
        finally
        {
            await server.App.StopAsync();
            await server.App.DisposeAsync();
            await manager.ShutdownAsync();
        }
    }

    private const string Message = "/api/sessions/chat/message";

    private static async Task<string> Scope(HttpClient client)
    {
        using var response = await client.PostAsync(Message + "-scope", null);
        Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
        return (await response.Content.ReadFromJsonAsync<JsonObject>())!["sendScope"]!.GetValue<string>();
    }

    private static async Task<bool> Close(HttpClient client, string sendScope, string clientMessageId, int attempt)
    {
        using var response = await client.PostAsJsonAsync(Message + "-close", new { sendScope, clientMessageId, attempt });
        Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
        return (await response.Content.ReadFromJsonAsync<JsonObject>())!["accepted"]!.GetValue<bool>();
    }

    private static string NewId(int days = 0) => $"{DateTimeOffset.UtcNow.AddDays(days).ToUnixTimeMilliseconds()}-{Guid.NewGuid():N}";

    [Fact]
    public Task Only_the_first_post_can_obtain_its_scope_during_admission() =>
        WithChat(async (_, chat, _, client) =>
        {
            var body = new { attempt = 1, clientMessageId = NewId(), text = "first input" };
            var responses = await Task.WhenAll(client.PostAsJsonAsync(Message, body), client.PostAsJsonAsync(Message, body));
            var scope = await Scope(client);
            foreach (var response in responses)
            {
                Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
                Assert.Equal(scope, (await response.Content.ReadFromJsonAsync<JsonObject>())!["sendScope"]!.GetValue<string>());
            }
            Assert.True(await Close(client, scope, body.clientMessageId, 1));
            Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync(Message, body with { attempt = 2 })).StatusCode);
            Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync(Message + "-close", body)).StatusCode);
            Assert.Single(chat.Entry.Snapshot().Queue);
        });

    [Fact]
    public Task Closing_an_attempt_fences_late_posts_and_does_not_disclose_other_senders() =>
        WithChat(async (_, chat, admin, alice) =>
        {
            var sendScope = await Scope(admin);
            var other = await Scope(alice);
            var clientMessageId = NewId();
            Task<HttpResponseMessage> Send(int attempt) => admin.PostAsJsonAsync(Message, new { sendScope, clientMessageId, attempt, text = "note" });
            Assert.False(await Close(admin, sendScope, clientMessageId, 1));
            Assert.False(await Close(admin, sendScope, clientMessageId, 1));
            Assert.Equal(HttpStatusCode.Conflict, (await Send(1)).StatusCode);
            Assert.Empty(chat.Entry.Snapshot().Queue);
            var triggers = 0;
            chat.Registry.TriggerOverride = _ => { Interlocked.Increment(ref triggers); return Task.CompletedTask; };
            foreach (var response in await Task.WhenAll(Send(2), Send(2), Send(3)))
                Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
            Assert.Single(chat.Entry.Snapshot().Queue);
            Assert.Equal(1, triggers);
            Assert.True(await Close(admin, sendScope, clientMessageId, 1));
            Assert.Equal(HttpStatusCode.Conflict, (await alice.PostAsJsonAsync(Message + "-close", new { sendScope, clientMessageId, attempt = 1 })).StatusCode);
            Assert.False(await Close(alice, other, clientMessageId, 1));
            Assert.Equal(HttpStatusCode.Accepted, (await alice.PostAsJsonAsync(Message, new { sendScope = other, clientMessageId, attempt = 2, text = "other input" })).StatusCode);
            Assert.Equal(2, chat.Entry.Snapshot().Queue.Count);
            Assert.Equal(HttpStatusCode.BadRequest, (await admin.PostAsJsonAsync(Message, new { sendScope, clientMessageId, attempt = 1, text = "/stop" })).StatusCode);
            foreach (var id in new[] { NewId(-8), NewId(1) })
                Assert.Equal(HttpStatusCode.Conflict, (await admin.PostAsJsonAsync(Message, new { sendScope, clientMessageId = id, attempt = 1, text = "outside window" })).StatusCode);
        });

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public Task A_replay_succeeds_but_another_send_needs_a_fresh_upload(bool scoped) =>
        WithChat(async (_, chat, admin, alice) =>
        {
            var client = scoped ? alice : admin;
            using var form = new MultipartFormDataContent { { new StringContent("note"), "file", "note.txt" } };
            using var upload = await client.PostAsync(scoped ? "/api/upload?sessionId=chat" : "/api/upload", form);
            upload.EnsureSuccessStatusCode();
            var file = await upload.Content.ReadFromJsonAsync<JsonObject>();
            var body = new { sendScope = await Scope(client), attempt = 1, clientMessageId = NewId(), uploadedFiles = new[] { file } };
            for (var i = 0; i < 2; i++)
            {
                using var response = await client.PostAsJsonAsync(Message, body);
                Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
                Assert.Single(chat.Entry.Snapshot().Queue);
            }
            var next = NewId();
            Assert.False(await Close(client, body.sendScope, next, 1));
            using var retry = await client.PostAsJsonAsync(Message, body with { attempt = 2, clientMessageId = next });
            Assert.Equal(HttpStatusCode.BadRequest, retry.StatusCode);
            Assert.Equal("upload_unavailable", (await retry.Content.ReadFromJsonAsync<JsonObject>())!["code"]!.GetValue<string>());
        });

    [Fact]
    public Task A_frozen_agent_still_confirms_previous_admission() =>
        WithChat(async (manager, chat, admin, _) =>
        {
            var body = new { sendScope = await Scope(admin), attempt = 1, clientMessageId = NewId(), text = "note" };
            Assert.Equal(HttpStatusCode.Accepted, (await admin.PostAsJsonAsync(Message, body)).StatusCode);
            await manager.AgentCatalog.SetTransferFreezeAsync("main", new()
            {
                ["frozenAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                ["jobId"] = Guid.NewGuid().ToString(),
            });
            Assert.Equal(body.sendScope, await Scope(admin));
            Assert.True(await Close(admin, body.sendScope, body.clientMessageId, 1));
            Assert.Equal(HttpStatusCode.Accepted, (await admin.PostAsJsonAsync(Message, body)).StatusCode);
            using var fresh = await admin.PostAsJsonAsync(Message, body with { clientMessageId = NewId() });
            Assert.Equal("agent_frozen", (await fresh.Content.ReadFromJsonAsync<JsonObject>())!["code"]!.GetValue<string>());
            Assert.Single(chat.Entry.Snapshot().Queue);
        });

    [Fact]
    public async Task Receipts_outlive_queue_removal_and_restart_but_do_not_follow_a_reused_name()
    {
        using var temp = new TempDirectory();
        var clientMessageId = NewId();
        var closed = NewId();
        var sendScope = "";
        Task<HttpResponseMessage> Send(HttpClient client, string id) => client.PostAsJsonAsync(Message,
            new { sendScope, clientMessageId = id, text = "note", attempt = 1, delivery = "no-wake" });
        await WithChat(async (_, chat, admin, _) =>
        {
            sendScope = await Scope(admin);
            Assert.Equal(HttpStatusCode.Accepted, (await Send(admin, clientMessageId)).StatusCode);
            (await admin.DeleteAsync($"/api/sessions/chat/queue/{clientMessageId}")).EnsureSuccessStatusCode();
            Assert.False(await Close(admin, sendScope, closed, 1));
            Assert.Empty(chat.Entry.Snapshot().Queue);
        }, temp);
        await WithChat(async (manager, chat, admin, _) =>
        {
            Assert.Equal(sendScope, await Scope(admin));
            Assert.True(await Close(admin, sendScope, clientMessageId, 1));
            Assert.Equal(HttpStatusCode.Accepted, (await Send(admin, clientMessageId)).StatusCode);
            Assert.Equal(HttpStatusCode.Conflict, (await Send(admin, closed)).StatusCode);
            Assert.Empty(chat.Entry.Snapshot().Queue);
            await manager.DeleteAsync(chat.Id);
            Assert.Equal(HttpStatusCode.NotFound, (await Send(admin, clientMessageId)).StatusCode);
        }, temp);
        // A deleted ID remains reserved in its original archive. Use a fresh authority
        // at the same browser route to exercise the independent Session lifetime.
        await WithChat(async (_, replacement, admin, _) =>
        {
            Assert.NotEqual(sendScope, await Scope(admin));
            Assert.Equal(HttpStatusCode.Conflict, (await Send(admin, clientMessageId)).StatusCode);
            Assert.Empty(replacement.Entry.Snapshot().Queue);
        });
    }

    [Fact]
    public Task Messages_choose_delivery_and_queued_messages_can_be_changed_or_removed() =>
        WithChat(async (_, chat, admin, alice) =>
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
        });
}
