using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ResponsesWsSettingsTests
{
    private static JsonObject Document() =>
        JsonNode
            .Parse(
                """
                {"defaults":{}, "providers":{
                  "ws":{"providerType":"openai-ws","models":["inherit",{"id":"m"}]},
                  "http":{"providerType":"openai-responses"},
                  "route":{"providerType":"session-hash","targets":["ws/m"]}
                }}
                """
            )!
            .AsObject();

    private static JsonObject Values(int n) =>
        new()
        {
            ["wsKeepAliveMs"] = n,
            ["wsIdleTimeoutMs"] = n + 1,
            ["wsMaxAgeMs"] = n + 2,
            ["wsMaxIdleConnections"] = n,
        };

    [Fact]
    public void Each_field_inherits_independently_and_only_ws_leaves_use_the_defaults()
    {
        var document = Document();
        HostModels Parse() => HostModels.Parse(document, new JsonObject());
        var builtIn = new ResponsesWsSettings(30000, 600000, 3600000, 5);
        Assert.Equal(builtIn, Parse().Resolve("ws/m").WsSettings);
        document["defaults"] = Values(20);
        var catalog = Parse();
        Assert.Equal(new ResponsesWsSettings(20, 21, 22, 20), catalog.Resolve("ws/m").WsSettings);
        Assert.Equal(builtIn, catalog.Resolve("http").WsSettings);
        foreach (var (field, value) in Values(10))
            document["providers"]!["ws"]![field] = value!.DeepClone();
        foreach (var (field, value) in Values(0))
            document["providers"]!["ws"]!["models"]![1]![field] = value!.DeepClone();
        catalog = Parse();
        Assert.Equal(new ResponsesWsSettings(0, 1, 2, 0), catalog.Resolve("ws/m").WsSettings);
        Assert.Equal(
            new ResponsesWsSettings(10, 11, 12, 10),
            catalog.Resolve("ws/inherit").WsSettings
        );
        foreach (var field in Values(0).Select(x => x.Key))
        {
            var model = document["providers"]!["ws"]!["models"]![1]!.AsObject();
            var previous = model[field]!.DeepClone();
            model[field] = int.MaxValue;
            Assert.NotEqual(
                catalog.Resolve("route").Configuration["fingerprint"]!.ToString(),
                Parse().Resolve("route").Configuration["fingerprint"]!.ToString()
            );
            model[field] = previous;
        }
        document["providers"]!["ws"]!["models"]![1]!.AsObject().Remove("wsIdleTimeoutMs");
        document["providers"]!["ws"]!.AsObject().Remove("wsIdleTimeoutMs");
        Assert.Equal(new ResponsesWsSettings(0, 21, 2, 0), Parse().Resolve("ws/m").WsSettings);
    }

    [Fact]
    public void Steering_is_opt_in_per_resolved_websocket_leaf()
    {
        var document = Document();
        HostModels Parse() => HostModels.Parse(document, new JsonObject());
        Assert.False(Parse().Resolve("ws/m").WsSettings.Steering);
        document["defaults"]!["wsSteering"] = true;
        document["providers"]!["ws"]!["models"]![1]!["wsSteering"] = false;
        Assert.True(Parse().Resolve("ws/inherit").WsSettings.Steering);
        Assert.False(Parse().Resolve("ws/m").WsSettings.Steering);
        Assert.False(Parse().Resolve("http").WsSettings.Steering);
        document["providers"]!["ws"]!["wsSteering"] = "yes";
        Assert.Throws<InvalidDataException>(() => Parse());
    }

    [Theory]
    [InlineData("wsKeepAliveMs", 0)]
    [InlineData("wsIdleTimeoutMs", 1)]
    [InlineData("wsMaxAgeMs", 1)]
    [InlineData("wsMaxIdleConnections", 0)]
    public void Each_declaration_is_checked_even_when_masked(string field, int minimum)
    {
        var document = Document();
        void Rejected() =>
            Assert.Contains(
                field,
                Assert
                    .Throws<InvalidDataException>(() =>
                        HostModels.Parse(document, new JsonObject())
                    )
                    .Message
            );
        var provider = document["providers"]!["ws"]!;
        var model = provider["models"]![1]!;
        provider[field] = minimum;
        model[field] = minimum;
        foreach (var scope in new[] { document["defaults"]!, provider, model })
        {
            foreach (
                var invalid in new[]
                {
                    "null",
                    "\"3\"",
                    "true",
                    "1.5",
                    "2147483648",
                    (minimum - 1).ToString(),
                }
            )
            {
                scope[field] = JsonNode.Parse(invalid);
                Rejected();
            }
            scope[field] = minimum;
        }
        foreach (
            var type in new[] { "anthropic", "openai", "openai-responses", "openai-completions" }
        )
        {
            provider["providerType"] = type;
            foreach (var scope in new[] { provider, model })
            {
                provider.AsObject().Remove(field);
                model.AsObject().Remove(field);
                scope[field] = minimum;
                Rejected();
            }
        }
        provider["providerType"] = "openai-ws";
        foreach (var type in new[] { "failover", "session-hash" })
        {
            document["providers"]!["route"] = new JsonObject
            {
                ["providerType"] = type,
                ["targets"] = new JsonArray("http", "ws/m"),
                [field] = minimum,
            };
            Rejected();
        }
    }

    private static IChatService Service(
        HttpClient http,
        ConcreteHostModel leaf,
        ResponsesWsTransport transport
    )
    {
        var options = ConfiguredModelRequests.Plan(
            leaf,
            ResponsesWsTests.Options(leaf.BaseUri),
            "high",
            "prompt",
            "lineage",
            "turn"
        );
        return ConfiguredModelRequests.CreatePreparedService(
            http,
            leaf,
            options,
            "lineage",
            websockets: transport,
            scope: ModelRequestScope.Canonical
        );
    }

    [Fact]
    public async Task Save_applies_on_next_open_release_and_take_of_an_existing_service()
    {
        await using var peer = await WsPeer.StartAsync();
        using var temp = new TempDirectory();
        var configuration = new ModelConfiguration(
            HostPaths.ForDataRoot(temp.Path, environment: _ => null)
        );
        var document = Document();
        document["providers"]!["ws"]!["baseUrl"] = peer.Uri.ToString();
        document["providers"]!.AsObject().Remove("http");
        Task Save() =>
            configuration.SaveAsync(new JsonObject { ["yaml"] = document.ToJsonString() });
        await Save();
        var clock = new ManualWsClock();
        var sockets = new List<ClientWebSocket>();
        ClientWebSocket Open()
        {
            var socket = new ClientWebSocket();
            sockets.Add(socket);
            return socket;
        }
        await using var transport = new ResponsesWsTransport(clock, Open, _ => { }, configuration);
        using var http = new HttpClient();
        var service = Service(http, configuration.Capture().Resolve("ws/m"), transport);
        var history = new List<JsonObject>();
        Task<ChatResult> Next()
        {
            history.Add(ResponsesWsTests.Message("user", "next"));
            return service.ChatAsync("session", history, CancellationToken.None);
        }
        void Release(ChatResult result)
        {
            history.Add(result.AssistantMessage!);
            result.FinalizeHistory([result.AssistantMessage!]);
        }

        var first = await Next();
        Assert.Equal(TimeSpan.FromSeconds(30), sockets[0].Options.KeepAliveInterval);
        var settings = document["defaults"]!;
        settings["wsIdleTimeoutMs"] = 50;
        settings["wsKeepAliveMs"] = 731;
        await Save();
        Release(first);
        clock.Advance(TimeSpan.FromMilliseconds(49));
        Assert.Equal(1, transport.IdleCount);
        clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal(0, transport.IdleCount);
        Release(await Next());
        Assert.Equal(TimeSpan.FromMilliseconds(731), sockets[1].Options.KeepAliveInterval);
        clock.Advance(TimeSpan.FromMilliseconds(10));
        settings["wsMaxAgeMs"] = 10;
        settings["wsKeepAliveMs"] = 0;
        await Save();
        var fresh = await Next();
        Assert.Null(peer.Requests[^1]["previous_response_id"]);
        Assert.Equal(Timeout.InfiniteTimeSpan, sockets[2].Options.KeepAliveInterval);
        settings["wsMaxIdleConnections"] = 0;
        await Save();
        Release(fresh);
        Assert.Equal(0, transport.IdleCount);
    }

    [Fact]
    public async Task Each_model_keeps_its_own_most_recently_used_connections()
    {
        await using var peer = await WsPeer.StartAsync();
        var document = Document();
        var provider = document["providers"]!["ws"]!;
        provider["baseUrl"] = peer.Uri.ToString();
        provider["wsMaxIdleConnections"] = 2;
        provider["models"]![1]!["wsMaxIdleConnections"] = 1;
        provider["models"]![1]!["wsMaxAgeMs"] = 1;
        var catalog = HostModels.Parse(document, new JsonObject());
        var clock = new ManualWsClock();
        await using var transport = new ResponsesWsTransport(clock, diagnostics: _ => { });
        using var http = new HttpClient();
        var a = Service(http, catalog.Resolve("ws/inherit"), transport);
        var b = Service(http, catalog.Resolve("ws/m"), transport);
        var histories = new Dictionary<string, List<JsonObject>>();
        async Task Turn(IChatService service, string id, bool reuse = false)
        {
            if (!histories.TryGetValue(id, out var history))
                histories[id] = history = [];
            history.Add(ResponsesWsTests.Message("user", id));
            var result = await service.ChatAsync(id, history, CancellationToken.None);
            Assert.Equal(reuse, peer.Requests[^1].ContainsKey("previous_response_id"));
            history.Add(result.AssistantMessage!);
            result.FinalizeHistory([result.AssistantMessage!]);
        }
        await Turn(a, "a1");
        clock.Advance(TimeSpan.FromMilliseconds(2)); // Taking b must not apply its short age limit to a.
        await Turn(b, "b1");
        await Turn(a, "a2");
        await Turn(a, "a1", true);
        await Turn(a, "a3"); // Evicts a2, even though b1 is older.
        Assert.Equal(3, transport.IdleCount);
        await Turn(b, "b1", true);
        await Turn(a, "a1", true);
        await Turn(a, "a2");
        await Turn(b, "b2");
        await Turn(b, "b1");
        Assert.Equal(3, transport.IdleCount);
    }
}
