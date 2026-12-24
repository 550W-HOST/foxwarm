using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// The WebUI fork route, through the real HTTP host: the WebUI names the fork after its source,
// since a fork's inherited first input never receives an automatic title.
public sealed class WebUiForkRouteTests
{
    [Fact]
    public async Task Fork_stores_the_name_the_WebUI_sends_and_rejects_a_non_text_name()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "config.yaml"),
            """{"vector":false,"dbWorkers":false}"""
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
        await manager.CreateNamedAsync("main", "report", null, null);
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
        using var client = new HttpClient { BaseAddress = new Uri(server.App.Urls.Single()) };
        client.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-admin");
        async Task<(HttpStatusCode Status, JsonObject? Body)> Fork(object body)
        {
            using var response = await client.PostAsJsonAsync("api/sessions/report/fork", body);
            return (response.StatusCode, await response.Content.ReadFromJsonAsync<JsonObject>());
        }

        try
        {
            var named = await Fork(
                new { suffix = "named", displayName = "  Weekly report (fork)  " }
            );
            Assert.Equal(HttpStatusCode.OK, named.Status);
            Assert.Equal("report_named", (string?)named.Body!["newSessionId"]);
            Assert.Equal(
                "Weekly report (fork)",
                (string?)manager.Catalog.Get("report_named")?["displayName"]
            );

            // Without a name (other clients) the fork stays unnamed, as before.
            var plain = await Fork(new { suffix = "plain" });
            Assert.Equal(HttpStatusCode.OK, plain.Status);
            Assert.NotNull(manager.Catalog.Get("report_plain"));
            Assert.True(
                string.IsNullOrEmpty((string?)manager.Catalog.Get("report_plain")?["displayName"])
            );

            // Every non-string name is refused, and nothing is created.
            foreach (
                var (suffix, name) in new (string, JsonNode?)[]
                {
                    ("object", new JsonObject { ["text"] = "x" }),
                    ("number", JsonValue.Create(42)),
                    ("bool", JsonValue.Create(false)),
                    ("null", null),
                }
            )
            {
                var invalid = await Fork(
                    new JsonObject { ["suffix"] = suffix, ["displayName"] = name }
                );
                Assert.Equal(HttpStatusCode.BadRequest, invalid.Status);
                Assert.Equal("Invalid fork name", (string?)invalid.Body!["error"]);
                Assert.Null(manager.Catalog.Get("report_" + suffix));
            }
        }
        finally
        {
            await server.App.StopAsync();
            await server.App.DisposeAsync();
        }
    }
}
