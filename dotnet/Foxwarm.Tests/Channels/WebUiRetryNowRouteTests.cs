using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// The WebUI Retry now route, through the real HTTP host: it reaches the exact Session owner,
// is administrator-only like Stop, and is a no-op without a pending retry.
public sealed class WebUiRetryNowRouteTests
{
    [Fact]
    public async Task Retry_now_wakes_the_exact_owner_and_is_a_no_op_otherwise()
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
        var other = await manager.CreateNamedAsync("main", "other", null, null);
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
        async Task<(HttpStatusCode Status, JsonObject? Body)> Post(HttpClient client, string id)
        {
            using var response = await client.PostAsync($"/api/sessions/{id}/retry-now", null);
            var body =
                response.StatusCode == HttpStatusCode.OK
                    ? await response.Content.ReadFromJsonAsync<JsonObject>()
                    : null;
            return (response.StatusCode, body);
        }
        try
        {
            var idle = await Post(admin, "chat");
            Assert.Equal(HttpStatusCode.OK, idle.Status);
            Assert.False(idle.Body!["retried"]!.GetValue<bool>());

            using var otherBackoff = other.RetryWake.Arm(default);
            using var backoff = chat.RetryWake.Arm(default);
            Assert.Equal(HttpStatusCode.Forbidden, (await Post(alice, "chat")).Status);
            Assert.False(backoff.Token.IsCancellationRequested);

            var woken = await Post(admin, Uri.EscapeDataString(chat.Id));
            Assert.True(woken.Body!["retried"]!.GetValue<bool>());
            Assert.True(backoff.Token.IsCancellationRequested);
            Assert.False(otherBackoff.Token.IsCancellationRequested);
            Assert.False((await Post(admin, "chat")).Body!["retried"]!.GetValue<bool>());

            Assert.Equal(HttpStatusCode.NotFound, (await Post(admin, "missing")).Status);
        }
        finally
        {
            await server.App.StopAsync();
            await server.App.DisposeAsync();
            await manager.ShutdownAsync();
        }
    }
}
