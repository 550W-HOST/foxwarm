using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class ModelConfigurationFormTests
{
    // These forms omit provider keys on purpose; the legacy app-level key keeps them usable for
    // first-run installation, which rejects keyless configurations of hosted endpoints.
    private static ModelConfiguration KeyedConfiguration(TempDirectory temp)
    {
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        File.WriteAllText(
            Path.Combine(temp.Path, "state", "config.yaml"),
            "llm:\n  openaiApiKey: synthetic-fallback-key\n"
        );
        return new ModelConfiguration(HostPaths.ForDataRoot(temp.Path, environment: _ => null));
    }

    [Fact]
    public void Shipped_model_template_loads_with_a_listed_default()
    {
        using var temp = new TempDirectory();
        var repository = Environment.GetEnvironmentVariable("FOXWARM_REPO_ROOT")
            ?? throw new InvalidOperationException("FOXWARM_REPO_ROOT is required.");
        var configuration = new ModelConfiguration(
            HostPaths.ForDataRoot(temp.Path, resourceRoot: repository, environment: _ => null)
        );
        var catalog = configuration.Capture();
        var selected = catalog.Resolve(catalog.DefaultKey);
        Assert.Contains(catalog.Options, model => model.Key == selected.Key);
    }

    [Fact]
    public async Task Unknown_default_falls_back_on_load_but_cannot_be_installed()
    {
        using var temp = new TempDirectory();
        var config = KeyedConfiguration(temp);
        const string yaml = """
            # The first local model survives retirement of the configured default.
            providers:
              local: {models: [chat]}
              quick: local/chat
            default: retired/chat
            """;
        File.WriteAllText(config.ActivePath, yaml);
        Assert.Equal("local/chat", config.Capture().DefaultKey);
        var preview = config.PreviewEffective(yaml);
        Assert.Equal("local/chat", (string?)preview["defaultKey"]);
        Assert.Equal("retired/chat", (string?)preview["ignoredDefaultModel"]);

        var input = new JsonObject { ["yaml"] = yaml.Replace("retired/chat", "wrong/chat") };
        var error = await Assert.ThrowsAsync<InvalidDataException>(() => config.SaveAsync(input));
        Assert.Contains("wrong/chat", error.Message);
        Assert.Contains("line 5", error.Message);
        var body = config.SetupErrorBody(error, input);
        Assert.Equal("UNKNOWN_DEFAULT_MODEL", (string?)body["code"]);
        Assert.Equal(5, (int?)body["line"]);

        var form = config.Diagnostics();
        form["defaultModel"] = "absent";
        error = await Assert.ThrowsAsync<InvalidDataException>(() => config.SaveAsync(form));
        Assert.Contains("absent", error.Message);
        Assert.Equal(yaml, File.ReadAllText(config.ActivePath));
        Assert.Equal("local/chat", config.Capture().DefaultKey);

        // A string alias may be the first entry in the structured provider list.
        var providers = form["providers"]!.AsArray();
        var alias = providers[1];
        providers.RemoveAt(1);
        providers.Insert(0, alias);
        form["defaultModel"] = "quick";
        await config.SaveAsync(form);
        Assert.Equal("quick", config.Capture().DefaultKey);
        await config.SaveAsync(new JsonObject { ["yaml"] = yaml.Replace("retired/chat", "local") });
        Assert.Equal("local/chat", config.Capture().DefaultKey);
    }

    [Fact]
    public async Task Leaf_connections_survive_structured_save_and_resolve_only_effective_credentials()
    {
        using var temp = new TempDirectory();
        var config = KeyedConfiguration(temp);
        config.Secrets.Store.Set("relay", "synthetic-relay-token");
        const string yaml = """
            providers:
              mixed:
                service: openai
                apiKey: ${secret:provider}
                models:
                  - id: first
                    upstreamModelId: gpt-6.2-sol
                    baseUrl: https://relay.example/v1
                    apiKey: ${secret:relay}
                    contextLimit: 200000
                  - id: key-only
                    apiKey: own-key
                  - id: url-only
                    baseUrl: https://other.example/v1
                  - id: missing
                    apiKey: ${secret:missing-key}
              alias: mixed/first
            """;
        // A missing key blocks only the leaves using it, with no fallback to the app key.
        File.WriteAllText(config.ActivePath, yaml);
        var preview = config.PreviewEffective(yaml);
        var moved = yaml.Replace("https://relay.example/v1", "https://other-relay.example/v1");
        Assert.Equal(["relay"], Foxwarm.Secrets.SecretConfigurationChanges.ForConfiguration(config, "models", moved));
        var provider = preview["providers"]!["mixed"]!;
        Assert.Equal("openai", (string?)provider["service"]);
        Assert.Equal("https://api.openai.com/v1", (string?)provider["baseUrl"]);
        Assert.Equal("provider", (string?)Assert.Single(provider["missingSecrets"]!.AsArray()));
        var first = preview["models"]![0]!;
        Assert.Null(first["service"]);
        Assert.Equal("https://relay.example/v1", (string?)first["baseUrl"]);
        Assert.True((bool)first["hasKey"]!);
        Assert.Empty(first["missingSecrets"]!.AsArray());
        Assert.DoesNotContain("synthetic-relay-token", preview.ToJsonString());
        Assert.DoesNotContain("own-key", preview.ToJsonString());
        Assert.DoesNotContain(preview["redundant"]!.AsArray(), row => (string?)row!["field"] is "baseUrl" or "apiKey");
        await config.SaveAsync(new JsonObject { ["providers"] = config.Diagnostics()["providers"]!.DeepClone() });
        var catalog = config.Capture();
        var relay = catalog.Resolve("alias");
        relay.RequireSecrets();
        Assert.Equal("synthetic-relay-token", relay.Token);
        Assert.Null(relay.Resolution!.EndpointService);
        Assert.Equal("https://relay.example/v1", relay.BaseUrl);
        Assert.Equal("openai", catalog.Resolve("mixed/key-only").Resolution!.EndpointService!.Id);
        Assert.Equal("own-key", catalog.Resolve("mixed/key-only").Token);
        foreach (var (id, missing) in new[] { ("url-only", "provider"), ("missing", "missing-key") })
        {
            var leaf = catalog.Resolve("mixed/" + id);
            Assert.Empty(leaf.Token);
            Assert.Contains(missing, Assert.Throws<ModelPreparationException>(leaf.RequireSecrets).Message);
        }
        config.Secrets.Store.Set("provider", "synthetic-provider-token");
        Assert.Equal("synthetic-provider-token", config.Capture().Resolve("mixed/url-only").Token);
        var saved = File.ReadAllText(config.ActivePath);
        Assert.Contains("${secret:relay}", saved);
        Assert.DoesNotContain("synthetic-relay-token", saved);
    }

    [Theory]
    [InlineData("apiKey: null")]
    [InlineData("apiKey: false")]
    [InlineData("apiKey: ' '")]
    [InlineData("apiKeyFile: example-key")]
    [InlineData("baseUrl: null")]
    [InlineData("baseUrl: 'not-a-url'")]
    [InlineData("baseUrl: '${secret:url}'")]
    public void Invalid_model_connections_do_not_silently_inherit_provider_credentials(string setting)
    {
        var root = ConfigurationYaml.Parse(
            $"providers:\n  p: {{apiKey: provider-key, models: [{{id: m, {setting}}}]}}", "models");
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(root, new()));
    }

    [Theory]
    [InlineData("session-hash")]
    [InlineData("failover")]
    public async Task Structured_conversion_removes_concrete_settings_from_virtual_entries(
        string strategy
    )
    {
        using var temp = new TempDirectory();
        var configuration = KeyedConfiguration(temp);
        await configuration.SaveAsync(
            new JsonObject
            {
                ["yaml"] = """
                {"default":"b/m","providers":{
                  "a":{"idleCompactSessions":["*/main"],"models":[{"id":"m","idleCompactSessions":[]},"n"]},
                  "b":{"providerType":"openai-ws","sameProviderAs":"a","models":["m"],
                       "idleCompactSessions":["team/*"],"maxRequestImages":32,"maxRequestImageBytes":65536,
                       "wsKeepAliveMs":0,"wsIdleTimeoutMs":5000,"wsMaxAgeMs":6000,"wsMaxIdleConnections":2},
                  "c":{"providerType":"anthropic","baseUrl":"http://localhost","messageThreads":true,"models":["m"]}
                }}
                """,
            }
        );
        Assert.True(
            configuration.Capture().Resolve("b/m").HistoryCompatibility.Matches("b/m", "a/m")
        );
        var form = JsonNode
            .Parse(
                """
                {"providers":[
                  {"id":"a","models":"m,n"},
                  {"id":"b","targets":["a/m","a/n"]},
                  {"id":"c","targets":["a/m","a/n"]}
                ],"defaultModel":"b"}
                """
            )!
            .AsObject();
        form["providers"]![1]!["providerType"] = strategy;
        form["providers"]![2]!["providerType"] = strategy;
        var receipt = await configuration.SaveAsync(form);
        Assert.True(receipt["saved"]!.GetValue<bool>());
        var saved = ConfigurationYaml.Parse(
            await File.ReadAllTextAsync(configuration.ActivePath),
            "models config"
        );
        Assert.Null(saved["providers"]!["b"]!["sameProviderAs"]);
        Assert.False(saved["providers"]!["b"]!.AsObject().ContainsKey("idleCompactSessions"));
        Assert.Null(saved["providers"]!["b"]!["maxRequestImages"]);
        Assert.Null(saved["providers"]!["b"]!["maxRequestImageBytes"]);
        Assert.False(saved["providers"]!["c"]!.AsObject().ContainsKey("messageThreads"));
        Assert.True(configuration.Capture().Resolve("c").IsVirtual);
        Assert.Null(saved["providers"]!["b"]!["models"]);
        var catalog = configuration.Capture();
        Assert.Equal("b", catalog.DefaultKey);
        Assert.False(catalog.Resolve("a/m").AllowsIdleCompaction("team/main"));
        Assert.True(catalog.Resolve("a/n").AllowsIdleCompaction("team/main"));
        Assert.False(catalog.Resolve("a/n").AllowsIdleCompaction("team/other"));
        var route = catalog.Resolve("b");
        Assert.True(route.IsVirtual);
        Assert.Equal(strategy, route.ProviderType);
        Assert.Equal(new[] { "a/m", "a/n" }, route.Targets);
        Assert.Equal("a/m", catalog.Resolve("a/m").Key);
    }

    [Fact]
    public async Task Mixed_key_HTTP_save_publishes_every_submitted_provider_and_routes_the_next_normal_request()
    {
        const string done =
            "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"done\"}]}]}}\n\n";
        await using var peer = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, _) =>
                LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes(done)
                )
        );
        using var temp = new TempDirectory();
        var configuration = KeyedConfiguration(temp);
        var initial = new JsonObject
        {
            ["default"] = "a/wire-a",
            ["extension"] = new JsonObject { ["retained"] = true },
            ["providers"] = new JsonObject
            {
                ["a"] = new JsonObject
                {
                    ["providerType"] = "openai-responses",
                    ["baseUrl"] = peer.BaseUri.ToString(),
                    ["models"] = new JsonArray("wire-a"),
                },
                ["b"] = new JsonObject
                {
                    ["providerType"] = "openai-responses",
                    ["baseUrl"] = peer.BaseUri.ToString(),
                    ["apiKey"] = "synthetic-retained-key",
                    ["extraFields"] = new JsonObject { ["retained_marker"] = "provider-override" },
                    ["models"] = new JsonArray(
                        new JsonObject
                        {
                            ["id"] = "wire-b",
                            ["upstreamModelId"] = "external-wire",
                            ["maxOutput"] = 123,
                            ["pricing"] = new JsonObject
                            {
                                ["cached"] = 0,
                                ["input"] = .25,
                                ["output"] = 1.5,
                            },
                        }
                    ),
                },
                ["omitted"] = new JsonObject { ["models"] = new JsonArray("unused") },
            },
        };
        await configuration.SaveAsync(new JsonObject { ["yaml"] = initial.ToJsonString() });
        var settings = (await HttpServerSettings.CaptureAsync(configuration, temp.Path)) with
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            Address = new("http://127.0.0.1", "", "/", false),
        };
        await using var host = await MainHost.CreateAsync([], configuration, settings);
        await host.StartAsync();
        using var client = new HttpClient
        {
            BaseAddress = new Uri(host.App.Urls.Single()),
            Timeout = TimeSpan.FromSeconds(20),
        };
        client.DefaultRequestHeaders.Authorization = new("Bearer", settings.Token);
        var form = JsonNode.Parse(
            """
            {"providers":[{"id":"a","models":"wire-a"},{"providerKey":"b","models":"wire-b"}],"defaultModel":" \ufeffb/wire-b\ufeff ","default":"a/wire-a"}
            """
        )!;
        var response = await client.PostAsJsonAsync("/api/setup/models", form);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var receipt = (await response.Content.ReadFromJsonAsync<JsonObject>())!;
        Assert.True(receipt["saved"]!.GetValue<bool>());
        Assert.Equal("models", Assert.Single(receipt["applied"]!.AsArray())!.GetValue<string>());
        Assert.Empty(receipt["notApplied"]!.AsArray());
        Assert.Empty(receipt["restartRequired"]!.AsArray());
        Assert.Equal(2, receipt["models"]!["providerCount"]!.GetValue<int>());
        Assert.Equal("b/wire-b", receipt["payload"]!["defaultKey"]!.GetValue<string>());
        var catalog = (await client.GetFromJsonAsync<JsonObject>("/api/models"))!;
        Assert.Equal("b/wire-b", catalog["defaultKey"]!.GetValue<string>());
        Assert.True(configuration.Capture().Contains("b"));
        Assert.False(configuration.Capture().Contains("omitted"));
        var installed = await File.ReadAllBytesAsync(configuration.ActivePath);
        var saved = ConfigurationYaml.Parse(Encoding.UTF8.GetString(installed), "models config");
        Assert.Equal("b/wire-b", saved["default"]!.GetValue<string>());
        Assert.Equal(
            "synthetic-retained-key",
            saved["providers"]!["b"]!["apiKey"]!.GetValue<string>()
        );
        Assert.True(saved["extension"]!["retained"]!.GetValue<bool>());

        var session = await client.PostAsJsonAsync(
            "/api/sessions",
            new { agentId = "main", sessionId = "form" }
        );
        Assert.True(session.IsSuccessStatusCode);
        var sessionId = (await session.Content.ReadFromJsonAsync<JsonObject>())![
            "sessionId"
        ]!.GetValue<string>();
        var trigger = await client.PostAsJsonAsync(
            "/api/sessions/" + Uri.EscapeDataString(sessionId) + "/message",
            new { text = "exercise saved default" }
        );
        Assert.True(trigger.IsSuccessStatusCode, await trigger.Content.ReadAsStringAsync());
        var request = JsonNode.Parse(
            (await peer.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(10))).Body
        )!;
        Assert.Equal("external-wire", request["model"]!.GetValue<string>());
        Assert.Equal(123, request["max_output_tokens"]!.GetValue<int>());
        Assert.Equal("provider-override", request["retained_marker"]!.GetValue<string>());

        foreach (
            var invalid in new[]
            {
                "{\"providers\":[{\"id\":\"a\",\"models\":\"wire-a\"},{\"providerKey\":\"b\",\"models\":\"\"}]}",
                "{\"providers\":[{\"providerKey\":\"b\",\"providerType\":\"unsupported\",\"models\":\"wire-b\"}]}",
                "{\"yaml\":\"providers: null\\n\"}",
            }
        )
        {
            var rejected = await client.PostAsJsonAsync(
                "/api/setup/models",
                JsonNode.Parse(invalid)
            );
            Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
            Assert.Equal(installed, await File.ReadAllBytesAsync(configuration.ActivePath));
            Assert.Equal("b/wire-b", configuration.Capture().DefaultKey);
        }

        var single = await client.PostAsJsonAsync(
            "/api/setup/models",
            new
            {
                id = "ignored",
                providerKey = "b",
                models = "wire-b",
            }
        );
        Assert.Equal(HttpStatusCode.OK, single.StatusCode);
        var singleReceipt = (await single.Content.ReadFromJsonAsync<JsonObject>())!;
        Assert.Equal(1, singleReceipt["models"]!["providerCount"]!.GetValue<int>());
        Assert.Equal("b/wire-b", singleReceipt["payload"]!["defaultKey"]!.GetValue<string>());
        Assert.Equal("b", Assert.Single(configuration.Capture().Options).ProviderKey);
        Assert.Equal("external-wire", configuration.Capture().Resolve(null).UpstreamModelId);
        Assert.Equal("wire-b", configuration.Capture().Resolve(null).ModelId);
        Assert.Equal(123, configuration.Capture().Resolve(null).MaxOutput);
        Assert.Equal(
            .25,
            configuration.Capture().Resolve(null).Configuration["pricing"]![
                "input"
            ]!.GetValue<double>()
        );

        var raw =
            "# exact raw bytes\r\ndefault: raw/wire\r\nproviders:\r\n  raw: {providerType: openai-responses, asyncCompact: false, disallowEmptyResponse: true, compactPrewarm: always, models: [{id: wire, upstreamModelId: raw-external, asyncCompact: true, disallowEmptyResponse: false, compactPrewarm: busy}]}\r\n";
        var rawResponse = await client.PostAsJsonAsync(
            "/api/setup/models",
            new
            {
                yaml = raw,
                providerKey = "ignored",
                models = "ignored",
            }
        );
        Assert.Equal(HttpStatusCode.OK, rawResponse.StatusCode);
        Assert.Equal(
            Encoding.UTF8.GetBytes(raw),
            await File.ReadAllBytesAsync(configuration.ActivePath)
        );
        Assert.Equal("raw/wire", configuration.Capture().DefaultKey);
        var rawModel = configuration.Capture().Resolve(null);
        Assert.Equal("raw-external", rawModel.UpstreamModelId);
        Assert.Equal("wire", rawModel.ModelId);
        Assert.True(rawModel.Configuration["asyncCompact"]!.GetValue<bool>());
        Assert.False(rawModel.Configuration["disallowEmptyResponse"]!.GetValue<bool>());
        Assert.Equal("busy", rawModel.CompactPrewarm);
        Assert.Equal("busy", rawModel.Configuration["compactPrewarm"]!.GetValue<string>());
        var rawCatalog = (await client.GetFromJsonAsync<JsonObject>("/api/models"))!;
        Assert.Equal("raw/wire", rawCatalog["defaultKey"]!.GetValue<string>());
        Assert.Equal("raw/wire", rawCatalog["models"]![0]!["key"]!.GetValue<string>());
        Assert.Equal("wire", rawCatalog["models"]![0]!["modelId"]!.GetValue<string>());
        Assert.True(rawCatalog["models"]![0]!["asyncCompact"]!.GetValue<bool>());
    }
}
