using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class WebUiAccessTests
{
    private static JsonObject App(string identities) =>
        ConfigurationYaml.Parse("access:\n  identities: " + identities + "\n", "app config");

    private const string Alice =
        "{alice: {token: synthetic-alice, surfaces: {webui: {sessions: [chat]}, mcp: {}}}, "
        + "bob: {token: synthetic-bob, surfaces: {webui: {role: member, agents: [main]}}}}";

    [Fact]
    public async Task Scoped_http_command_guard_matches_Source_whitespace_without_management_effects()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        var app = App(Alice);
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
        await manager.CreateNamedAsync("main", "outside", null, null);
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
        using var http = new HttpClient { BaseAddress = new Uri(server.App.Urls.Single()) };
        http.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-alice");
        try
        {
            using var history = await http.GetAsync("/api/sessions/outside/history");
            Assert.Single(history.Headers.GetValues("X-Foxwarm-Trace-Id"));
            Assert.Matches(@"^server;dur=[0-9.]+$", Assert.Single(history.Headers.GetValues("Server-Timing")));
            Assert.Equal(HttpStatusCode.Forbidden, history.StatusCode);
            using var findOutside = await http.GetAsync("/api/sessions/outside/history/find?query=ordinary");
            Assert.Equal(HttpStatusCode.Forbidden, findOutside.StatusCode);
            foreach (var path in new[] { "conversation", "conversation/details?row=1:0:activity:0" })
            {
                using var deniedPage = await http.GetAsync("/api/sessions/outside/history/" + path);
                Assert.Equal(HttpStatusCode.Forbidden, deniedPage.StatusCode);
            }
            const string conversation = "/api/sessions/chat/history/conversation";
            var page = await http.GetFromJsonAsync<JsonObject>(conversation);
            Assert.NotNull(page!["rows"]);
            using var stale = await http.GetAsync(conversation + "?version=" + (chat.Entry.Snapshot().HistoryVersion + 1));
            Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
            foreach (var invalid in new[] { "?limit=0", "?limit=101", "?usage=2", "?before=1", "?after=1:0:user:0&aroundSeq=1", "/details", "?row=1:0:activity:0" })
            {
                using var refused = await http.GetAsync(conversation + invalid);
                Assert.Equal(HttpStatusCode.BadRequest, refused.StatusCode);
            }
            var found = await http.GetFromJsonAsync<JsonObject>("/api/sessions/chat/history/find?query=ordinary&view=detailed");
            Assert.Equal(["examined", "matches", "nextBeforeSeq"], found!.Select(pair => pair.Key).Order());
            foreach (var invalid in new[] { "query=", "query=x&view=other", "query=x&beforeSeq=0", "query=" + new string('x', 501) })
            {
                using var refused = await http.GetAsync("/api/sessions/chat/history/find?" + invalid);
                Assert.Equal(HttpStatusCode.BadRequest, refused.StatusCode);
            }
            var denied = new object[]
            {
                new { text = "\uFEFF/session delete outside" },
                new { text = "ordinary text", parts = new[] { new { text = "\t@helper \uFEFF/session delete outside" } } },
            };
            foreach (var body in denied)
            {
                using var response = await http.PostAsJsonAsync("/api/sessions/chat/message", body);
                Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
                var error = await response.Content.ReadFromJsonAsync<JsonObject>();
                Assert.Equal("WEBUI_COMMANDS_DISABLED", SessionWait.Text(error?["code"]));
            }
            Assert.NotNull(runtime.Catalog.Get("outside"));
            Assert.Empty(chat.Entry.Snapshot().Queue);

            // U+0085 is .NET whitespace, but is not Source command whitespace.
            var ordinary = new[] { "/home/example/project/file.cs", "\u0085/session clear" };
            foreach (var text in ordinary)
            {
                using var response = await http.PostAsJsonAsync("/api/sessions/chat/message", new { text });
                Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
            }
            var queue = chat.Entry.Snapshot().Queue;
            Assert.Equal(ordinary.Length, queue.Count);
            for (var index = 0; index < queue.Count; index++)
                Assert.Contains(ordinary[index], SessionWait.Text(queue[index].Parts![0]["system"]));

            // A member's subtree read returns the open requests of the Sessions they see.
            var question = SessionQuestions.NewId();
            await chat.Entry.SaveLane.MutateQuestionsAsync(meta =>
            {
                SessionQuestions.Add(
                    meta,
                    question,
                    SessionQuestions.ParseQuestions(new JsonArray(new JsonObject { ["question"] = "Which?" })),
                    null,
                    false
                );
                return question;
            });
            http.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-bob");
            var subtree = (await http.GetFromJsonAsync<JsonObject>("/api/sessions/chat/subtree"))!;
            var group = Assert.Single(subtree["requests"]!.AsArray())!;
            Assert.Equal("chat", SessionWait.Text(group["sessionId"]));
            Assert.Equal(question, SessionWait.Text(Assert.Single(group["questions"]!.AsArray())!["id"]));

            http.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-admin");
            using var deleted = await http.PostAsJsonAsync(
                "/api/sessions/chat/message", new { text = "/session delete outside" }
            );
            Assert.Equal(HttpStatusCode.OK, deleted.StatusCode);
            Assert.Null(runtime.Catalog.Get("outside"));
        }
        finally
        {
            await server.App.StopAsync();
            await server.App.DisposeAsync();
            await manager.ShutdownAsync();
        }
    }

}
