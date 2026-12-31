using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class SetupModelsRoutesTests
{
    private static async Task<(MainHost Host, HttpClient Client, string AdminToken)> StartHostAsync(
        TempDirectory temp,
        string? configYaml = null,
        string? modelsYaml = null
    )
    {
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        if (configYaml is not null)
            await File.WriteAllTextAsync(Path.Combine(temp.Path, "state", "config.yaml"), configYaml);
        if (modelsYaml is not null)
            await File.WriteAllTextAsync(Path.Combine(temp.Path, "state", "models.yaml"), modelsYaml);
        var configuration = new ModelConfiguration(
            HostPaths.ForDataRoot(temp.Path, environment: _ => null)
        );
        var settings = (await HttpServerSettings.CaptureAsync(configuration, temp.Path)) with
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            Address = new("http://127.0.0.1", "", "/", false),
        };
        var host = await MainHost.CreateAsync([], configuration, settings);
        await host.StartAsync();
        var token = (await File.ReadAllTextAsync(Path.Combine(temp.Path, "state", "token"))).Trim();
        var client = new HttpClient
        {
            BaseAddress = new Uri(host.App.Urls.Single()),
            Timeout = TimeSpan.FromSeconds(20),
        };
        client.DefaultRequestHeaders.Authorization = new("Bearer", token);
        return (host, client, token);
    }

    [Fact]
    public async Task Default_impact_counts_the_sessions_and_timers_that_follow_the_default_with_both_prices()
    {
        const string providers = """
            providers:
              local:
                providerType: openai-responses
                baseUrl: http://127.0.0.1:9/v1
                apiKey: synthetic-key
                models:
                  - { id: alpha, pricing: { input: 2.5, cached: 0.25, output: 10 } }
                  - { id: beta, pricing: { input: 5, cached: 0.5, output: 20 } }
                  - custom-unpriced
              main: local/alpha
            """;
        using var temp = new TempDirectory();
        var (host, client, _) = await StartHostAsync(temp, modelsYaml: "default: main\n" + providers);
        await using var _ = host;
        using var __ = client;
        var sessions = host.Sessions;
        var follows = await sessions.CreateNamedAsync("main", "follows", null, null);
        var archived = await sessions.CreateNamedAsync("main", "archived", null, null);
        var pinned = await sessions.CreateNamedAsync("main", "pinned", null, null);
        await pinned.Entry.SaveLane.CommitSettingsAsync(new JsonObject { ["model"] = "local/alpha" }, sessions.Models);
        await sessions.Catalog.ArchiveAsync(archived.Id, true);
        foreach (var owner in new[] { follows, pinned })
        foreach (var newSession in new[] { false, true })
        {
            var timer = new JsonObject { ["cron"] = "0 9 * * *", ["message"] = "Report" };
            if (newSession)
                timer["newSession"] = true;
            await sessions.ExecuteTimerForOwnerAsync(owner.Id, "create_timer", timer);
        }
        // A script timer runs its script without a model turn, so the default doesn't affect it.
        await sessions.ExecuteTimerForOwnerAsync(follows.Id, "create_timer", new JsonObject
        {
            ["cron"] = "0 9 * * *", ["action"] = "toolscript", ["script"] = new JsonObject { ["code"] = "return 1" },
        });

        async Task<JsonObject> ImpactAsync(string yaml)
        {
            var response = await client.PostAsJsonAsync("/api/setup/models/default-impact", new { yaml });
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            return JsonNode.Parse(await response.Content.ReadAsStringAsync())!.AsObject();
        }

        var impact = await ImpactAsync("default: local/beta\n" + providers);
        Assert.True(impact["changed"]!.GetValue<bool>());
        // An archived Session follows the default too once it is used again.
        Assert.Equal(2, impact["sessions"]!.GetValue<long>());
        Assert.Equal(2, impact["timers"]!.GetValue<int>());
        Assert.Equal("local/alpha", impact["from"]!["key"]!.GetValue<string>());
        Assert.Equal(2.5, impact["from"]!["pricing"]!["input"]!.GetValue<double>());
        Assert.Equal("local/beta", impact["to"]!["key"]!.GetValue<string>());
        Assert.Equal(20, impact["to"]!["pricing"]!["output"]!.GetValue<double>());

        // Missing price data is absent, not zero.
        var unpriced = await ImpactAsync("default: local/custom-unpriced\n" + providers);
        Assert.False(unpriced["to"]!.AsObject().ContainsKey("pricing"));

        // An alias that is the default moves everything when its target changes.
        var alias = await ImpactAsync("default: main\n" + providers.Replace("main: local/alpha", "main: local/beta"));
        Assert.Equal(2, alias["sessions"]!.GetValue<long>());

        // The same model under another name changes nothing, and the save itself refuses an unknown default.
        Assert.False((await ImpactAsync("default: local/alpha\n" + providers))["changed"]!.GetValue<bool>());
        Assert.False((await ImpactAsync("default: local/missing\n" + providers))["changed"]!.GetValue<bool>());
        Assert.Equal(
            HttpStatusCode.BadRequest,
            (await client.PostAsJsonAsync("/api/setup/models/default-impact", new { yaml = "providers: [" })).StatusCode
        );
    }

    [Fact]
    public async Task Services_effective_list_and_models_routes_expose_builtin_knowledge_and_redact_secrets()
    {
        var sampleRow = KnownModels.Default.Models.First(row =>
            (row.Settings.PerMessageEffort == true || row.Settings.AudioInput == true)
            && KnownModels.Default.FindService(row.Service)?.Supports.Length > 0
        );
        var sampleService = KnownModels.Default.FindService(sampleRow.Service)!;
        var secretValue = "sk-super-secret-do-not-echo-9999";

        await using var listPeer = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, _) =>
            {
                var body = new JsonObject
                {
                    ["data"] = new JsonArray(
                        new JsonObject { ["id"] = sampleRow.Id },
                        new JsonObject
                        {
                            ["id"] = "unlisted-custom-model",
                            ["context_length"] = 65536,
                        }
                    ),
                };
                return LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "application/json",
                    Encoding.UTF8.GetBytes(body.ToJsonString())
                );
            }
        );

        using var temp = new TempDirectory();
        var initialYaml = $$"""
            default: main/{{sampleRow.Id}}
            providers:
              main:
                service: {{sampleService.Id}}
                apiKey: {{secretValue}}
                models:
                  - {{sampleRow.Id}}
                  - unlisted-custom-model
            """;
        var (host, client, _) = await StartHostAsync(
            temp,
            configYaml: """
                access:
                  identities:
                    guest:
                      token: synthetic-scoped-token
                      surfaces: { webui: { sessions: [main] } }
                """,
            modelsYaml: initialYaml
        );
        await using var _ = host;
        using var __ = client;

        // 1. GET /api/setup/models/services
        var servicesResponse = await client.GetAsync("/api/setup/models/services");
        Assert.Equal(HttpStatusCode.OK, servicesResponse.StatusCode);
        var servicesBody = JsonNode.Parse(await servicesResponse.Content.ReadAsStringAsync())!.AsObject();
        Assert.True(servicesBody["services"]!.AsArray().Count >= KnownModels.Default.Services.Count);
        Assert.Equal(KnownModels.Default.Models.Count, servicesBody["models"]!.AsArray().Count);
        Assert.False(string.IsNullOrWhiteSpace(servicesBody["asOf"]!.GetValue<string>()));

        // 2. POST /api/setup/models/effective (valid draft with redundant setting + relay suggestion)
        var draftYaml = $$"""
            default: official/{{sampleRow.Id}}
            providers:
              official:
                service: {{sampleService.Id}}
                apiKey: {{secretValue}}
                models:
                  - id: {{sampleRow.Id}}
                    contextLimit: {{sampleRow.Settings.ContextLimit}}
              relay:
                providerType: {{sampleService.ProviderType}}
                baseUrl: https://relay.example/v1
                apiKey: {{secretValue}}
                models:
                  - {{sampleRow.Id}}
            """;
        var effectiveResponse = await client.PostAsJsonAsync(
            "/api/setup/models/effective",
            new { yaml = draftYaml }
        );
        Assert.Equal(HttpStatusCode.OK, effectiveResponse.StatusCode);
        var effectiveRaw = await effectiveResponse.Content.ReadAsStringAsync();
        Assert.DoesNotContain(secretValue, effectiveRaw, StringComparison.Ordinal);
        var effective = JsonNode.Parse(effectiveRaw)!.AsObject();
        Assert.Equal($"official/{sampleRow.Id}", effective["defaultKey"]!.GetValue<string>());
        Assert.Equal(sampleService.Id, effective["providers"]!["official"]!["service"]!.GetValue<string>());
        Assert.True(effective["providers"]!["official"]!["hasKey"]!.GetValue<bool>());

        var officialLeaf = effective["models"]!
            .AsArray()
            .Select(n => n!.AsObject())
            .Single(m => m["key"]!.GetValue<string>() == $"official/{sampleRow.Id}");
        Assert.Equal(sampleRow.Name, officialLeaf["displayName"]!.GetValue<string>());
        Assert.Equal("exact", officialLeaf["match"]!["step"]!.GetValue<string>());
        Assert.Equal("model", officialLeaf["fields"]!["contextLimit"]!["source"]!.GetValue<string>());
        Assert.Contains(
            effective["redundant"]!.AsArray().Select(n => n!.AsObject()),
            r =>
                r["providerKey"]!.GetValue<string>() == "official"
                && r["field"]!.GetValue<string>() == "contextLimit"
        );

        var relayLeaf = effective["models"]!
            .AsArray()
            .Select(n => n!.AsObject())
            .Single(m => m["key"]!.GetValue<string>() == $"relay/{sampleRow.Id}");
        Assert.NotEmpty(relayLeaf["suggestions"]!.AsArray());

        // includeRedundant: false omits redundant scan while keeping effective fields and suggestions.
        var fastEffectiveResponse = await client.PostAsJsonAsync(
            "/api/setup/models/effective",
            new { yaml = draftYaml, includeRedundant = false }
        );
        Assert.Equal(HttpStatusCode.OK, fastEffectiveResponse.StatusCode);
        var fastEffective = JsonNode.Parse(await fastEffectiveResponse.Content.ReadAsStringAsync())!.AsObject();
        Assert.Empty(fastEffective["redundant"]!.AsArray());
        Assert.Empty(fastEffective["pricingNotes"]!.AsArray());
        Assert.Equal(effective["models"]!.AsArray().Count, fastEffective["models"]!.AsArray().Count);

        // Active saved file was NOT mutated by effective preview.
        Assert.Equal(initialYaml, await File.ReadAllTextAsync(Path.Combine(temp.Path, "state", "models.yaml")));

        // 3. POST /api/setup/models/effective with invalid YAML returns 400 and never leaks key.
        var badYaml = $"providers:\n  bad:\n    service: unknown-svc\n    apiKey: {secretValue}\n    models: [m]\n";
        var badResponse = await client.PostAsJsonAsync("/api/setup/models/effective", new { yaml = badYaml });
        Assert.Equal(HttpStatusCode.BadRequest, badResponse.StatusCode);
        var badText = await badResponse.Content.ReadAsStringAsync();
        Assert.DoesNotContain(secretValue, badText, StringComparison.Ordinal);

        // 4. POST /api/setup/models/list attaches matched known row facts while preserving declared limits.
        var listResponse = await client.PostAsJsonAsync(
            "/api/setup/models/list",
            new
            {
                providerType = "openai-completions",
                baseUrl = listPeer.BaseUri.ToString(),
                apiKey = "list-key",
            }
        );
        Assert.Equal(HttpStatusCode.OK, listResponse.StatusCode);
        var listed = JsonNode.Parse(await listResponse.Content.ReadAsStringAsync())!["models"]!.AsArray();
        var knownListed = listed.Select(n => n!.AsObject()).Single(m => m["id"]!.GetValue<string>() == sampleRow.Id);
        Assert.Equal(sampleRow.Name, knownListed["known"]!["name"]!.GetValue<string>());
        Assert.Equal("exact", knownListed["known"]!["step"]!.GetValue<string>());
        var unknownListed = listed
            .Select(n => n!.AsObject())
            .Single(m => m["id"]!.GetValue<string>() == "unlisted-custom-model");
        Assert.Equal(65536, unknownListed["contextLimit"]!.GetValue<long>());
        Assert.Null(unknownListed["known"]);

        // 5. GET /api/models includes displayName for known models and null for unknown models.
        var modelsResponse = await client.GetAsync("/api/models");
        Assert.Equal(HttpStatusCode.OK, modelsResponse.StatusCode);
        var catalogModels = JsonNode.Parse(await modelsResponse.Content.ReadAsStringAsync())!["models"]!.AsArray();
        var knownApiModel = catalogModels
            .Select(n => n!.AsObject())
            .Single(m => m["key"]!.GetValue<string>() == $"main/{sampleRow.Id}");
        Assert.Equal(sampleRow.Name, knownApiModel["displayName"]!.GetValue<string>());
        Assert.Equal(sampleService.Id, (string?)knownApiModel["service"]);
        Assert.Null(knownApiModel["upstreamModelId"]);
        Assert.DoesNotContain(secretValue, catalogModels.ToJsonString());
        var unknownApiModel = catalogModels
            .Select(n => n!.AsObject())
            .Single(m => m["key"]!.GetValue<string>() == "main/unlisted-custom-model");
        Assert.Null(unknownApiModel["displayName"]);

        // 6. Scoped identity cannot reach Setup routes.
        using var scopedClient = new HttpClient { BaseAddress = client.BaseAddress };
        scopedClient.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-scoped-token");
        Assert.Equal(HttpStatusCode.Forbidden, (await scopedClient.GetAsync("/api/models")).StatusCode);
        Assert.Equal(
            HttpStatusCode.Forbidden,
            (await scopedClient.GetAsync("/api/setup/models/services")).StatusCode
        );
        Assert.Equal(
            HttpStatusCode.Forbidden,
            (await scopedClient.PostAsJsonAsync("/api/setup/models/effective", new { yaml = draftYaml })).StatusCode
        );

        // 7. /api/setup/models/effective strips userinfo, query parameters and fragments from baseUrl.
        var credUrlYaml = """
            providers:
              custom:
                providerType: openai-responses
                baseUrl: https://user:url-secret-pass@relay.example:8443/v1?key=url-query-secret#frag
                apiKey: draft-only-key-42
                models: [unlisted-custom-model]
            """;
        var credResponse = await client.PostAsJsonAsync(
            "/api/setup/models/effective",
            new { yaml = credUrlYaml }
        );
        Assert.Equal(HttpStatusCode.OK, credResponse.StatusCode);
        var credRaw = await credResponse.Content.ReadAsStringAsync();
        Assert.DoesNotContain("url-secret-pass", credRaw, StringComparison.Ordinal);
        Assert.DoesNotContain("url-query-secret", credRaw, StringComparison.Ordinal);
        Assert.DoesNotContain("draft-only-key-42", credRaw, StringComparison.Ordinal);
        var credBody = JsonNode.Parse(credRaw)!.AsObject();
        Assert.Equal(
            "https://relay.example:8443/v1",
            credBody["providers"]!["custom"]!["baseUrl"]!.GetValue<string>()
        );

        // 8. Structured POST /api/setup/models round-trips a service: provider returned by Diagnostics.
        var statusResponse = await client.GetAsync("/api/setup/status");
        Assert.Equal(HttpStatusCode.OK, statusResponse.StatusCode);
        var statusBody = JsonNode.Parse(await statusResponse.Content.ReadAsStringAsync())!.AsObject();
        var diagProviders = statusBody["models"]!["providers"]!.AsArray();
        var mainDraft = diagProviders.Select(n => n!.AsObject()).Single(p => p["id"]!.GetValue<string>() == "main");
        Assert.Equal(sampleService.Id, mainDraft["service"]!.GetValue<string>());
        Assert.Equal("", mainDraft["baseUrl"]!.GetValue<string>());

        var roundTripBody = new JsonObject
        {
            ["defaultModel"] = statusBody["models"]!["defaultModel"]?.DeepClone(),
            ["providers"] = diagProviders.DeepClone(),
        };
        var saveResponse = await client.PostAsync(
            "/api/setup/models",
            new StringContent(roundTripBody.ToJsonString(), Encoding.UTF8, "application/json")
        );
        Assert.Equal(HttpStatusCode.OK, saveResponse.StatusCode);
        var savedYaml = await File.ReadAllTextAsync(Path.Combine(temp.Path, "state", "models.yaml"));
        var savedDoc = ConfigurationYaml.Parse(savedYaml, "models config");
        Assert.Equal(sampleService.Id, savedDoc["providers"]!["main"]!["service"]!.GetValue<string>());
        Assert.Null(savedDoc["providers"]!["main"]!["baseUrl"]);
    }

    [Theory]
    [InlineData(401, "{\"error\":{\"message\":\"Invalid Authentication\"}}", "key-rejected")]
    [InlineData(400, "{\"error\":\"Incorrect API key provided.\"}", "key-rejected")]
    [InlineData(400, "{\"error\":{\"message\":\"Please pass a valid API key\"}}", "key-rejected")]
    [InlineData(400, "{\"error\":\"Unknown parameter\"}", "http")]
    [InlineData(400, "{\"error\":\"Your account has a valid API key but no remaining credits.\"}", "http")]
    [InlineData(403, "{\"error\":\"Missing scopes\"}", "access-denied")]
    [InlineData(503, "busy", "http")]
    public async Task Setup_list_says_why_the_provider_refused_and_quotes_it_without_the_key(
        int status,
        string providerBody,
        string reason
    )
    {
        const string key = "synthetic-list-key-445566";
        await using var peer = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, _) =>
                LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    status,
                    "application/json",
                    Encoding.UTF8.GetBytes(providerBody)
                )
        );
        using var temp = new TempDirectory();
        var (host, client, _) = await StartHostAsync(temp);
        await using var _ = host;
        using var __ = client;
        var response = await client.PostAsJsonAsync(
            "/api/setup/models/list",
            new { providerType = "openai-completions", baseUrl = peer.BaseUri.ToString(), apiKey = key }
        );
        Assert.False(response.IsSuccessStatusCode);
        var text = await response.Content.ReadAsStringAsync();
        Assert.DoesNotContain(key, text, StringComparison.Ordinal);
        var body = JsonNode.Parse(text)!.AsObject();
        Assert.Equal(reason, body["reason"]!.GetValue<string>());
        Assert.Equal(status, body["status"]!.GetValue<int>());
        Assert.Equal(providerBody, body["detail"]!.GetValue<string>());
    }

    // A provider that echoes what it received must not hand a stored secret back to the page, also
    // where a header wraps the value or the body is cut in the middle of it.
    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    public async Task Setup_list_masks_every_credential_the_request_sent(bool withKey, bool cut)
    {
        const string stored = "synthetic-header-secret-778899";
        const string key = "synthetic-list-key-445566";
        var body = cut
            ? new string('.', 4096 - 20) + stored
            : "{\"error\":\"Incorrect API key provided: " + stored + " " + key + "\"}";
        await using var peer = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, _) =>
                LoopbackResponsesServer.WriteResponseAsync(stream, 401, "text/plain", Encoding.UTF8.GetBytes(body))
        );
        using var temp = new TempDirectory();
        var (host, client, _) = await StartHostAsync(temp);
        await using var _ = host;
        using var __ = client;
        (await client.PutAsJsonAsync("/api/setup/secrets/relay-header", new { value = stored })).EnsureSuccessStatusCode();
        var request = new JsonObject
        {
            ["providerType"] = "openai-completions",
            ["baseUrl"] = peer.BaseUri.ToString(),
            ["extraHeaders"] = new JsonObject { ["Authorization"] = "Bearer ${secret:relay-header}" },
        };
        if (withKey)
            request["apiKey"] = key;
        var response = await client.PostAsJsonAsync("/api/setup/models/list", request);
        var text = await response.Content.ReadAsStringAsync();
        Assert.DoesNotContain(stored, text, StringComparison.Ordinal);
        if (withKey)
            Assert.DoesNotContain(key, text, StringComparison.Ordinal);
        if (!cut)
            Assert.Contains("Incorrect API key provided: [redacted]", text, StringComparison.Ordinal);
    }

    [Fact]
    public void A_cut_provider_body_does_not_end_in_part_of_a_credential()
    {
        const string stored = "synthetic-header-secret-778899";
        var model = HostModels
            .Parse(
                new JsonObject
                {
                    ["providers"] = new JsonObject
                    {
                        ["p"] = new JsonObject
                        {
                            ["providerType"] = "openai-completions",
                            ["baseUrl"] = "http://127.0.0.1:9/v1",
                            ["extraHeaders"] = new JsonObject { ["X-Title"] = "Fox", ["Authorization"] = "Bearer ${secret:h}" },
                            ["models"] = new JsonArray("m"),
                        },
                    },
                },
                new JsonObject(),
                lookupSecret: _ => stored
            )
            .Resolve("p/m");
        Assert.Equal("refused [redacted]", ConfiguredModelRequests.SafeReason("refused " + stored[..15], model, truncated: true));
        Assert.Equal("Fox says no", ConfiguredModelRequests.SafeReason("Fox says no", model));
    }

    [Fact]
    public void A_header_with_any_name_is_masked_unless_it_is_known_to_be_harmless()
    {
        var model = HostModels
            .Parse(
                new JsonObject
                {
                    ["providers"] = new JsonObject
                    {
                        ["p"] = new JsonObject
                        {
                            ["providerType"] = "openai-completions",
                            ["baseUrl"] = "http://127.0.0.1:9/v1",
                            ["extraHeaders"] = new JsonObject { ["X-Credential"] = "plain-value-8899", ["User-Agent"] = "my-client" },
                            ["models"] = new JsonArray("m"),
                        },
                    },
                },
                new JsonObject()
            )
            .Resolve("p/m");
        Assert.Equal("my-client sent [redacted]", ConfiguredModelRequests.SafeReason("my-client sent plain-value-8899", model));
    }

    // Main cuts a long body at 64 KiB, which can fall inside the key.
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_failed_setup_test_is_journaled_without_the_key(bool cut)
    {
        const string key = "synthetic-anthropic-key-112233";
        await using var peer = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, _) =>
                LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    401,
                    "application/json",
                    Encoding.UTF8.GetBytes(cut
                        ? new string('.', 64 * 1024 - 16) + key
                        : "{\"error\":{\"message\":\"invalid x-api-key: " + key + "\"}}")
                )
        );
        using var temp = new TempDirectory();
        var (host, client, _) = await StartHostAsync(temp);
        await using var _ = host;
        using var __ = client;
        var response = await client.PostAsJsonAsync(
            "/api/setup/models/test",
            new { providerType = "anthropic", baseUrl = peer.BaseUri.ToString().TrimEnd('/'), apiKey = key, model = "m" }
        );
        Assert.False(response.IsSuccessStatusCode);
        Assert.DoesNotContain(key, await response.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        await using var database = new Microsoft.Data.Sqlite.SqliteConnection(
            "Mode=ReadOnly;Pooling=False;Data Source=" + Path.Combine(temp.Path, "state", "llm-request-journal.sqlite")
        );
        await database.OpenAsync();
        using var command = database.CreateCommand();
        command.CommandText = "SELECT error_json FROM llm_journal_attempt_results";
        var recorded = (string)(await command.ExecuteScalarAsync())!;
        Assert.Contains(cut ? "...[redacted]" : "invalid x-api-key: [redacted]", recorded, StringComparison.Ordinal);
        Assert.DoesNotContain(key[..8], recorded, StringComparison.Ordinal);
    }

    private sealed class RecordingHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        internal List<string> Paths { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken
        )
        {
            Paths.Add(request.RequestUri!.AbsolutePath);
            return Task.FromResult(respond(request));
        }
    }

    [Theory]
    [InlineData(HttpStatusCode.Unauthorized, false)]
    [InlineData(HttpStatusCode.OK, true)]
    [InlineData(HttpStatusCode.InternalServerError, true)]
    public async Task A_public_model_list_is_read_only_after_the_key_endpoint_did_not_refuse(
        HttpStatusCode keyStatus,
        bool lists
    )
    {
        var leaf = HostModels
            .Parse(
                new JsonObject
                {
                    ["providers"] = new JsonObject
                    {
                        ["p"] = new JsonObject
                        {
                            ["service"] = "openrouter",
                            ["apiKey"] = "synthetic-router-key",
                            ["models"] = new JsonArray("m"),
                        },
                    },
                },
                new JsonObject()
            )
            .Resolve("p/m");
        var handler = new RecordingHandler(request =>
            request.RequestUri!.AbsolutePath.EndsWith("/key", StringComparison.Ordinal)
                ? new(keyStatus) { Content = new StringContent("{}") }
                : new(HttpStatusCode.OK) { Content = new StringContent("{\"data\":[{\"id\":\"m\"}]}") }
        );
        using var http = new HttpClient(handler);
        if (lists)
            Assert.Single(await SetupProviderRequests.ListAsync(http, leaf, CancellationToken.None));
        else
            Assert.Equal(
                "key-rejected",
                (
                    await Assert.ThrowsAsync<SetupProviderRequestException>(() =>
                        SetupProviderRequests.ListAsync(http, leaf, CancellationToken.None)
                    )
                ).Reason
            );
        Assert.Equal(lists ? ["/api/v1/key", "/api/v1/models"] : ["/api/v1/key"], handler.Paths);
    }

    [Fact]
    public async Task Setup_list_does_not_leak_app_level_llm_api_key_when_request_omits_apiKey()
    {
        var globalKey = "sk-app-global-do-not-leak-12345";
        string? observedAuth = null;
        await using var listPeer = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, request) =>
            {
                request.Headers.TryGetValue("authorization", out observedAuth);
                var body = new JsonObject
                {
                    ["data"] = new JsonArray(new JsonObject { ["id"] = "local-model" }),
                };
                return LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "application/json",
                    Encoding.UTF8.GetBytes(body.ToJsonString())
                );
            }
        );

        using var temp = new TempDirectory();
        var (host, client, _) = await StartHostAsync(
            temp,
            configYaml: $"vector: false\nllm:\n  openaiApiKey: {globalKey}\n"
        );
        await using var _host = host;
        using var _client = client;

        var response = await client.PostAsJsonAsync(
            "/api/setup/models/list",
            new
            {
                providerType = "openai-completions",
                baseUrl = listPeer.BaseUri.ToString(),
            }
        );
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.DoesNotContain(globalKey, observedAuth ?? "", StringComparison.Ordinal);
    }

    [Fact]
    public async Task Setup_probes_preserve_legacy_app_level_key_and_base_url_for_saved_providers_only()
    {
        var appKey = "sk-legacy-app-level-key-778899";
        var explicitKey = "sk-explicit-provider-key-112233";
        var observed = new List<(string RequestLine, string? Auth)>();
        await using var legacyPeer = new ScriptedResponsesSequenceServer(
            6,
            (_, stream, request) =>
            {
                request.Headers.TryGetValue("authorization", out var auth);
                observed.Add((request.RequestLine, auth));
                if (request.RequestLine.StartsWith("GET ", StringComparison.Ordinal))
                {
                    var listBody = new JsonObject
                    {
                        ["data"] = new JsonArray(new JsonObject { ["id"] = "legacy-model" }),
                    };
                    return LoopbackResponsesServer.WriteResponseAsync(
                        stream,
                        200,
                        "application/json",
                        Encoding.UTF8.GetBytes(listBody.ToJsonString())
                    );
                }
                var sse =
                    "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n"
                    + "data: [DONE]\n\n";
                return LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes(sse)
                );
            }
        );

        var changedPeerAuth = new List<string?>();
        await using var changedPeer = new ScriptedResponsesSequenceServer(
            2,
            (_, stream, request) =>
            {
                request.Headers.TryGetValue("authorization", out var auth);
                changedPeerAuth.Add(auth);
                var listBody = new JsonObject
                {
                    ["data"] = new JsonArray(new JsonObject { ["id"] = "other-model" }),
                };
                return LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "application/json",
                    Encoding.UTF8.GetBytes(listBody.ToJsonString())
                );
            }
        );

        var legacyBaseUrl = legacyPeer.BaseUri.ToString().TrimEnd('/');
        var modelsYaml =
            "default: legacy-key/legacy-model\n"
            + "providers:\n"
            + "  legacy-key:\n"
            + "    providerType: openai-completions\n"
            + $"    baseUrl: {legacyBaseUrl}\n"
            + "    models:\n"
            + $"      - {{id: changed, baseUrl: '{changedPeer.BaseUri}', apiKey: '{explicitKey}'}}\n"
            + "      - legacy-model\n"
            + "  legacy-url:\n"
            + "    providerType: openai-completions\n"
            + $"    apiKey: {explicitKey}\n"
            + "    models:\n"
            + "      - legacy-model\n"
            + $"  mixed:\n    providerType: openai-completions\n    baseUrl: '{changedPeer.BaseUri}'\n"
            + $"    models: [base, {{id: local, baseUrl: '{legacyBaseUrl}', upstreamModelId: vendor/wire}}]\n";

        using var temp = new TempDirectory();
        var (host, client, _) = await StartHostAsync(
            temp,
            configYaml: $"vector: false\nllm:\n  openaiApiKey: {appKey}\n  openaiBaseUrl: {legacyBaseUrl}\n",
            modelsYaml: modelsYaml
        );
        await using var _host = host;
        using var _client = client;

        // 1. Saved provider relying on llm.openaiApiKey: /list and /test succeed with app key.
        var listKeyRes = await client.PostAsJsonAsync(
            "/api/setup/models/list",
            new
            {
                providerKey = "legacy-key",
                providerType = "openai-completions",
                baseUrl = legacyBaseUrl,
            }
        );
        Assert.Equal(HttpStatusCode.OK, listKeyRes.StatusCode);

        var testKeyRes = await client.PostAsJsonAsync(
            "/api/setup/models/test",
            new
            {
                providerKey = "legacy-key",
                providerType = "openai-completions",
                baseUrl = legacyBaseUrl,
                model = "legacy-model",
            }
        );
        Assert.Equal(HttpStatusCode.OK, testKeyRes.StatusCode);

        // 2. Saved provider relying on llm.openaiBaseUrl: /list and /test hit the app base URL with its own key.
        var listUrlRes = await client.PostAsJsonAsync(
            "/api/setup/models/list",
            new
            {
                providerKey = "legacy-url",
                providerType = "openai-completions",
                apiKey = explicitKey,
            }
        );
        Assert.Equal(HttpStatusCode.OK, listUrlRes.StatusCode);

        var testUrlRes = await client.PostAsJsonAsync(
            "/api/setup/models/test",
            new
            {
                providerKey = "legacy-url",
                providerType = "openai-completions",
                apiKey = explicitKey,
                model = "legacy-model",
            }
        );
        Assert.Equal(HttpStatusCode.OK, testUrlRes.StatusCode);

        Assert.Equal(4, observed.Count);
        Assert.Equal("Bearer " + appKey, observed[0].Auth);
        Assert.Equal("Bearer " + appKey, observed[1].Auth);
        Assert.Equal("Bearer " + explicitKey, observed[2].Auth);
        Assert.Equal("Bearer " + explicitKey, observed[3].Auth);

        // 3. Same providerKey pointed at a CHANGED endpoint must NOT inherit llm.openaiApiKey.
        var changedRes = await client.PostAsJsonAsync(
            "/api/setup/models/list",
            new
            {
                providerKey = "legacy-key",
                providerType = "openai-completions",
                baseUrl = changedPeer.BaseUri.ToString().TrimEnd('/'),
            }
        );
        Assert.Equal(HttpStatusCode.OK, changedRes.StatusCode);
        Assert.Null(Assert.Single(changedPeerAuth));

        // A leaf probe matches the saved local ID, independent of its upstream name. A
        // provider-default endpoint cannot claim a sibling's inherited app key.
        var probe = new
        {
            providerKey = "mixed", providerType = "openai-completions",
            modelId = "local", baseUrl = legacyBaseUrl,
        };
        (await client.PostAsJsonAsync("/api/setup/models/list", probe)).EnsureSuccessStatusCode();
        (await client.PostAsJsonAsync("/api/setup/models/test", new
        {
            probe.providerKey, probe.providerType, probe.modelId, probe.baseUrl, model = "vendor/wire",
        })).EnsureSuccessStatusCode();
        Assert.Equal("Bearer " + appKey, observed[4].Auth);
        Assert.Equal("Bearer " + appKey, observed[5].Auth);
        Assert.Equal("vendor/wire", (string?)JsonNode.Parse((await legacyPeer.RequestAt(5)).Body)!["model"]);
        (await client.PostAsJsonAsync("/api/setup/models/list", probe with
        {
            baseUrl = changedPeer.BaseUri.ToString(),
        })).EnsureSuccessStatusCode();
        Assert.Null(changedPeerAuth[1]);
    }
    [Fact]
    public async Task Saves_report_a_yaml_syntax_error_with_its_position()
    {
        using var temp = new TempDirectory();
        var (host, client, _) = await StartHostAsync(temp, configYaml: "vector: false\n");
        await using var _host = host;
        using var _client = client;
        var policy = await client.GetFromJsonAsync<JsonObject>("/api/setup/authorization");
        var saves = new (string Path, object Body, string Error)[]
        {
            ("/api/setup/config", new { yaml = "bot:\n  name: First\nx: ]\n" }, "Invalid app config YAML at line 3, column 4."),
            ("/api/setup/models", new { yaml = "default: a/b\nproviders: ]\n" }, "Invalid models config YAML at line 2, column 12."),
            (
                "/api/setup/authorization",
                new { yaml = "version: 1\nx: ]\n", revision = policy!["revision"]!.GetValue<string>() },
                "Invalid tool policy YAML at line 2, column 4."
            ),
        };
        foreach (var (path, body, error) in saves)
        {
            var response = await client.PostAsJsonAsync(path, body);
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            var payload = await response.Content.ReadFromJsonAsync<JsonObject>();
            Assert.Equal(error, payload!["error"]!.GetValue<string>());
            Assert.Equal("YAML_SYNTAX", payload["code"]!.GetValue<string>());
            var line = int.Parse(error.Split("line ")[1].Split(',')[0]);
            var column = int.Parse(error.Split("column ")[1].TrimEnd('.'));
            Assert.Equal((line, column), (payload["line"]!.GetValue<int>(), payload["column"]!.GetValue<int>()));
        }
    }
}
