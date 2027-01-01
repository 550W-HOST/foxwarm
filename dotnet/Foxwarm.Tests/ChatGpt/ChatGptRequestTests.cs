using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.ChatGpt;
using Foxwarm.Models;
using Foxwarm.Net;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ChatGptRequestTests
{
    private const string Models = """
        providers:
          chatgpt:
            service: chatgpt
            models: [gpt-6.3-astra, gpt-6.2-sol]
        """;

    private sealed class Rig : IAsyncDisposable
    {
        internal required ChatGptPeer Peer { get; init; }
        internal required TempDirectory Temp { get; init; }
        internal required ModelConfiguration Configuration { get; init; }
        internal ChatGptAccount Account => Configuration.ChatGpt!;
        internal List<ModelRetryEvent> Notices { get; } = [];
        private readonly HttpClient http = ProviderHttpRequest.CreateClient(EgressPolicy.Unguarded);
        private readonly ResponsesWsTransport websockets = new(EgressPolicy.Unguarded);

        internal static async Task<Rig> StartAsync(string yaml = Models, bool signIn = true)
        {
            var temp = new TempDirectory();
            var peer = await ChatGptPeer.StartAsync();
            Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
            await File.WriteAllTextAsync(Path.Combine(temp.Path, "state", "models.yaml"), yaml);
            var configuration = new ModelConfiguration(
                HostPaths.ForDataRoot(temp.Path, environment: _ => null),
                peer.Endpoints
            );
            if (signIn)
                await peer.SignInAsync(configuration.ChatGpt!);
            return new()
            {
                Peer = peer,
                Temp = temp,
                Configuration = configuration,
            };
        }

        internal int Prepared { get; private set; }
        internal int MaxAttempts { get; set; } = ModelRequestOwner.DefaultMaxAttempts;
        private readonly List<JsonObject> conversation = [];

        internal Task<string> AskAsync(params string[] texts) => SendAsync(texts, false);

        internal Task<string> ContinueAsync(string text) => SendAsync([text], true);

        private async Task<string> SendAsync(string[] texts, bool commit)
        {
            var owner = new ModelRequestOwner(
                http,
                new ResponsesClientOptions(
                    new Uri("http://localhost"),
                    "",
                    "",
                    "",
                    "",
                    713,
                    new JsonArray()
                ),
                new ModelRouting(),
                EgressPolicy.Unguarded,
                delay: (_, _) => Task.CompletedTask,
                websockets: websockets,
                secrets: Configuration.Secrets
            );
            var history = commit ? conversation : new List<JsonObject>();
            foreach (var text in texts)
                history.Add(new JsonObject
                {
                    ["role"] = "user",
                    ["parts"] = new JsonArray(new JsonObject { ["text"] = text }),
                });
            var result = await owner.RequestAsync(
                new(
                    "main/test",
                    owner.Capture(Configuration.Models.Capture(), "chatgpt/gpt-6.3-astra", null),
                    "cache-key",
                    "turn",
                    RequestHistory.FromMutable(history.ToArray()),
                    (_, _) => Task.FromResult("Synthetic instructions."),
                    ModelRequestScope.Canonical,
                    "low-level"
                )
                {
                    MaxAttempts = MaxAttempts,
                },
                new()
                {
                    Retry = notice =>
                    {
                        Notices.Add(notice);
                        return Task.FromResult(false);
                    },
                    Turn = new()
                    {
                        PrepareRetry = _ =>
                        {
                            Prepared++;
                            return Task.FromResult<RequestHistory?>(null);
                        },
                    },
                },
                CancellationToken.None
            );
            if (commit)
                history.Add(result.AssistantMessage!);
            result.FinalizeHistory(commit ? [result.AssistantMessage!] : null);
            // 900 cached, 100 input and 20 output tokens at the model's API price.
            Assert.Equal(0.00216, result.Usage!["cost"]!.GetValue<double>(), 12);
            return result.AssistantMessage!["parts"]![0]!["text"]!.GetValue<string>();
        }

        public async ValueTask DisposeAsync()
        {
            http.Dispose();
            await websockets.DisposeAsync();
            await Peer.DisposeAsync();
            Temp.Dispose();
        }
    }

    private static JsonObject Failure(int status, string code, string? param = null) =>
        new()
        {
            ["status"] = status,
            ["code"] = code,
            ["param"] = param,
        };

    [Fact]
    public async Task Model_facts_come_from_the_account_and_the_users_values_win()
    {
        await using var rig = await Rig.StartAsync(
            """
            defaults: { audioInput: true }
            providers:
              chatgpt:
                service: chatgpt
                perMessageEffort: true
                models:
                  - gpt-6.3-astra
                  - { id: gpt-6.2-sol, contextLimit: 100000 }
                  - gone
              openai:
                baseUrl: https://api.openai.com/v1
                apiKey: synthetic
                models: [gpt-6.3-astra]
            """
        );
        var catalog = rig.Configuration.Models.Capture();
        var astra = catalog.Resolve("chatgpt/gpt-6.3-astra");
        Assert.Equal("GPT-6.3 Astra", astra.DisplayName);
        Assert.Equal(500000, astra.ContextLimit);
        Assert.Equal(["low", "medium", "high", "xhigh"], astra.AllowedEfforts);
        Assert.Equal("medium", astra.DefaultEffort);
        Assert.Equal("account", astra.Resolution!.Fields["contextLimit"].Source);
        var api = catalog.Resolve("openai/gpt-6.3-astra");
        Assert.NotNull(api.Configuration["pricing"]!["longContext"]);
        foreach (var (cached, input) in new[] { (900, 100), (300000, 5000) })
        {
            var used = new ChatResult(
                null,
                new() { ["cachedTokens"] = cached, ["inputTokens"] = input, ["outputTokens"] = 20 }
            );
            var expected = ModelUsageCost.Complete(api, used)!["cost"]!.GetValue<double>();
            Assert.Equal(expected, ModelUsageCost.Complete(astra, used)!["cost"]!.GetValue<double>());
            Assert.Null(ModelUsageCost.Complete(catalog.Resolve("chatgpt/gone"), used)!["cost"]);
        }
        Assert.False(astra.AudioInput);
        Assert.False(MessageEffort.Configured(astra));
        Assert.Empty(astra.Resolution.Suggestions);
        Assert.Equal(100000, catalog.Resolve("chatgpt/gpt-6.2-sol").ContextLimit);
        Assert.True(catalog.Contains("chatgpt/gone"));
        // The same address with an API key stays OpenAI.
        Assert.Equal(
            "openai",
            catalog.Resolve("openai/gpt-6.3-astra").Resolution!.EndpointService!.Id
        );

        await rig.Peer.SetAsync(
            new()
            {
                ["models"] = new JsonArray(
                    new JsonObject
                    {
                        ["slug"] = "gpt-6.3-astra",
                        ["display_name"] = "Astra",
                        ["context_window"] = 300000,
                    },
                    new JsonObject { ["slug"] = "gpt-6.4-astra", ["display_name"] = "New" }
                ),
            }
        );
        await rig.Account.ListModelsAsync(default);
        Assert.Equal("[\"gpt-6.4-astra\"]", rig.Account.Status()["newModels"]!.ToJsonString());
        rig.Account.MarkModelsSeen();
        Assert.Empty(rig.Account.Status()["newModels"]!.AsArray());
        Assert.Equal(
            300000,
            rig.Configuration.Models.Capture().Resolve("chatgpt/gpt-6.3-astra").ContextLimit
        );
    }

    [Theory]
    [InlineData(
        "providers: { chatgpt: { service: chatgpt, apiKey: x, models: [a] } }",
        "doesn't accept apiKey"
    )]
    [InlineData(
        "providers: { chatgpt: { service: chatgpt, extraHeaders: { a: b }, models: [a] } }",
        "doesn't accept extraHeaders"
    )]
    [InlineData(
        "providers: { chatgpt: { service: chatgpt, models: [{ id: a, baseUrl: 'http://x' }] } }",
        "doesn't accept baseUrl"
    )]
    [InlineData("providers: { chatgpt: { service: chatgpt } }", "requires models")]
    [InlineData(
        "providers: { one: { service: chatgpt, models: [a] }, two: { service: chatgpt, models: [a] } }",
        "Only one ChatGPT provider"
    )]
    [InlineData(
        "providers: { chatgpt: { service: chatgpt, models: [a, b] }, route: { providerType: failover, targets: [chatgpt/a, chatgpt/b] } }",
        "can't be targets"
    )]
    public void Settings_that_could_send_the_token_elsewhere_or_switch_the_payer_are_rejected(
        string yaml,
        string message
    )
    {
        var error = Assert.Throws<InvalidDataException>(() =>
            HostModels.Parse(ConfigurationYaml.Parse(yaml, "models config"), new())
        );
        Assert.Contains(message, error.Message);
    }

    [Theory]
    [InlineData("openai-responses", "http")]
    [InlineData("openai-ws", "ws")]
    public async Task Requests_identify_Foxwarm_and_keep_one_prefix_across_a_renewal(
        string type,
        string transport
    )
    {
        await using var rig = await Rig.StartAsync(
            Models.Replace("service: chatgpt", "service: chatgpt\n    providerType: " + type)
        );
        Assert.Equal("Hello from your ChatGPT plan.", await rig.AskAsync("one"));
        await rig.Peer.PostAsync("expire-access");
        await rig.AskAsync("one", "two");
        Assert.Empty(rig.Notices);
        Assert.Equal(1, await rig.Peer.CountAsync("refreshes"));

        var requests = await rig.Peer.RequestsAsync();
        Assert.Equal(2, requests.Length);
        foreach (var request in requests)
        {
            Assert.Equal(transport, request["transport"]!.GetValue<string>());
            var headers = request["headers"]!;
            Assert.Equal(ChatGptAccount.UserAgent, headers["user-agent"]!.GetValue<string>());
            Assert.Null(headers["originator"]);
            Assert.Equal(
                request["body"]!["prompt_cache_key"]!.GetValue<string>(),
                headers["session_id"]!.GetValue<string>()
            );
            Assert.Null(request["body"]!["max_output_tokens"]);
        }
        Assert.NotEqual(
            requests[0]["headers"]!["authorization"]!.GetValue<string>(),
            requests[1]["headers"]!["authorization"]!.GetValue<string>()
        );
        var first = requests[0]["body"]!["input"]!.AsArray();
        var second = requests[1]["body"]!["input"]!.AsArray();
        Assert.Equal(
            first.ToJsonString()[..^1],
            second.ToJsonString()[..(first.ToJsonString().Length - 1)]
        );
    }

    [Theory]
    [InlineData("openai-responses")]
    [InlineData("openai-ws")]
    public async Task Plan_errors_that_repeating_cant_fix_stop_after_one_request(string type)
    {
        await using var rig = await Rig.StartAsync(
            Models.Replace("service: chatgpt", "service: chatgpt\n    providerType: " + type)
        );
        foreach (
            var (failure, cause) in new[]
            {
                (
                    Failure(429, "subscription_sharing_usage_limit_exceeded"),
                    ChatGptFailures.UsageLimit
                ),
                (
                    Failure(403, "subscription_sharing_route_not_supported"),
                    "permission"
                ),
                (
                    Failure(403, "subscription_sharing_user_not_eligible"),
                    ChatGptFailures.NotEligible
                ),
                (
                    Failure(400, "subscription_sharing_unsupported_capability", "tools[0]"),
                    ChatGptFailures.Unsupported
                ),
            }
        )
        {
            var before = (await rig.Peer.RequestsAsync()).Length;
            await rig.Peer.SetAsync(new() { ["failures"] = new JsonArray(failure) });
            var error = await Assert.ThrowsAsync<ModelRequestException>(() => rig.AskAsync("one"));
            Assert.Equal(cause, error.Final.Cause);
            Assert.Equal(before + 1, (await rig.Peer.RequestsAsync()).Length);
            if (cause == ChatGptFailures.Unsupported)
                Assert.Contains("tools[0]", error.Final.Reason);
        }
        Assert.True(rig.Account.Connected);
    }

    [Theory]
    [InlineData("openai-responses")]
    [InlineData("openai-ws")]
    public async Task A_rejection_after_output_takes_the_ordinary_retry(string type)
    {
        await using var rig = await Rig.StartAsync(
            Models.Replace("service: chatgpt", "service: chatgpt\n    providerType: " + type)
        );
        var failure = Failure(401, "subscription_sharing_invalid_user");
        failure["afterOutput"] = true;
        await rig.Peer.SetAsync(new() { ["failures"] = new JsonArray(failure) });
        Assert.Equal("Hello from your ChatGPT plan.", await rig.AskAsync("one"));
        Assert.Single(rig.Notices);
        Assert.Equal(1, rig.Prepared);
        Assert.Equal(1, await rig.Peer.CountAsync("refreshes"));
    }

    [Theory]
    [InlineData("openai-responses")]
    [InlineData("openai-ws")]
    public async Task The_session_header_follows_a_configured_cache_key(string type)
    {
        await using var rig = await Rig.StartAsync(
            Models.Replace(
                "service: chatgpt",
                "service: chatgpt\n    extraFields: { prompt_cache_key: own-key }\n    providerType: "
                    + type
            )
        );
        await rig.AskAsync("one");
        var request = Assert.Single(await rig.Peer.RequestsAsync());
        Assert.Equal("own-key", request["body"]!["prompt_cache_key"]!.GetValue<string>());
        Assert.Equal("own-key", request["headers"]!["session_id"]!.GetValue<string>());
    }

    [Theory]
    [InlineData("openai-responses")]
    [InlineData("openai-ws")]
    public async Task The_settings_check_renews_once_and_keeps_the_new_token(string type)
    {
        await using var rig = await Rig.StartAsync();
        var settings = (
            await HttpServerSettings.CaptureAsync(rig.Configuration, rig.Temp.Path)
        ) with
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            Address = new("http://127.0.0.1", "", "/", false),
        };
        await using var host = await MainHost.CreateAsync([], rig.Configuration, settings);
        await host.StartAsync();
        using var admin = new HttpClient { BaseAddress = new Uri(host.App.Urls.Single()) };
        admin.DefaultRequestHeaders.Authorization = new(
            "Bearer",
            (await File.ReadAllTextAsync(Path.Combine(rig.Temp.Path, "state", "token"))).Trim()
        );
        async Task<(bool Ok, string Text)> CheckAsync()
        {
            using var response = await admin.PostAsJsonAsync(
                "/api/setup/models/test",
                new
                {
                    providerKey = "chatgpt",
                    service = "chatgpt",
                    providerType = type,
                    model = "gpt-6.3-astra",
                }
            );
            return (response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
        }
        var rejected = Failure(401, "subscription_sharing_invalid_user");
        await rig.Peer.SetAsync(new() { ["failures"] = new JsonArray(rejected.DeepClone()) });
        var check = await CheckAsync();
        Assert.True(check.Ok, check.Text);
        Assert.Equal(1, await rig.Peer.CountAsync("refreshes"));

        await rig.Peer.SetAsync(
            new() { ["failures"] = new JsonArray(rejected.DeepClone(), rejected.DeepClone()) }
        );
        check = await CheckAsync();
        Assert.False(check.Ok);
        Assert.Contains("couldn't verify your sign-in", JsonNode.Parse(check.Text)!["error"]!.GetValue<string>());
        Assert.All(await rig.Peer.RequestsAsync(), request =>
            Assert.Equal(type == "openai-ws" ? "ws" : "http", request["transport"]!.GetValue<string>())
        );
        Assert.True(rig.Account.Connected);
        Assert.Equal(2, await rig.Peer.CountAsync("refreshes"));
        Assert.True((await CheckAsync()).Ok);
        Assert.Equal(2, await rig.Peer.CountAsync("refreshes"));
        await rig.Peer.PostAsync("disconnect");
        Assert.False((await CheckAsync()).Ok);
        Assert.False(rig.Account.Connected);
    }

    [Theory]
    [InlineData("openai-responses")]
    [InlineData("openai-ws")]
    public async Task Remote_disconnection_stops_requests_until_the_same_account_signs_in(string type)
    {
        await using var rig = await Rig.StartAsync(
            Models.Replace("service: chatgpt", "service: chatgpt\n    providerType: " + type)
        );
        await rig.Peer.PostAsync("disconnect");
        for (var i = 0; i < 2; i++)
        {
            var error = await Assert.ThrowsAsync<ModelRequestException>(() => rig.AskAsync("one"));
            Assert.Equal(ChatGptFailures.SignIn, error.Final.Cause);
            Assert.Equal(1, await rig.Peer.CountAsync("refreshes"));
            Assert.Equal(i + 1, rig.Notices.Count);
            Assert.True(rig.Notices[^1].Final);
        }
        Assert.Equal("disconnected", rig.Account.Status()["state"]!.GetValue<string>());
        await rig.Peer.SignInAsync(rig.Account);
        Assert.Equal(1, await rig.Peer.CountAsync("clients"));
        Assert.Equal("Hello from your ChatGPT plan.", await rig.AskAsync("two"));
    }

    [Fact]
    public async Task WebSocket_reuses_only_a_live_connection_with_the_current_token()
    {
        await using var rig = await Rig.StartAsync(
            Models.Replace("service: chatgpt", "service: chatgpt\n    providerType: openai-ws")
        );
        await rig.ContinueAsync("one");
        await rig.ContinueAsync("two");
        Assert.Equal(1, await rig.Peer.CountAsync("upgrades"));
        await rig.Peer.SetAsync(new()
        {
            ["failures"] = new JsonArray(new JsonObject { ["disconnect"] = true }),
        });
        await rig.ContinueAsync("three");
        Assert.Equal(2, await rig.Peer.CountAsync("upgrades"));
        Assert.Single(rig.Notices);
        await rig.Account.ReplaceAsync(await rig.Account.AccessAsync(default), default);
        await rig.ContinueAsync("four");
        Assert.Equal(3, await rig.Peer.CountAsync("upgrades"));
        var requests = await rig.Peer.RequestsAsync();
        Assert.Equal(5, requests.Length);
        foreach (var index in new[] { 1, 2 })
        {
            Assert.NotNull(requests[index]["body"]!["previous_response_id"]);
            Assert.Single(requests[index]["body"]!["input"]!.AsArray());
        }
        foreach (var index in new[] { 3, 4 })
        {
            var body = requests[index]["body"]!;
            Assert.Null(body["previous_response_id"]);
            Assert.Contains("one", body["input"]!.ToJsonString());
            Assert.Contains("three", body["input"]!.ToJsonString());
        }
        Assert.NotEqual(
            requests[3]["headers"]!["authorization"]!.ToString(),
            requests[4]["headers"]!["authorization"]!.ToString()
        );
    }

    [Fact]
    public async Task A_structured_limit_at_WebSocket_upgrade_stops_before_sending_input()
    {
        await using var rig = await Rig.StartAsync(
            Models.Replace("service: chatgpt", "service: chatgpt\n    providerType: openai-ws")
        );
        await rig.Peer.SetAsync(new()
        {
            ["handshakeFailure"] = Failure(429, "subscription_sharing_usage_limit_exceeded"),
        });
        var error = await Assert.ThrowsAsync<ModelRequestException>(() => rig.AskAsync("one"));
        Assert.Equal(ChatGptFailures.UsageLimit, error.Final.Cause);
        Assert.Equal(1, await rig.Peer.CountAsync("upgrades"));
        Assert.Empty(await rig.Peer.RequestsAsync());
    }

    [Fact]
    public async Task A_temporary_usage_outage_is_retried()
    {
        await using var rig = await Rig.StartAsync();
        await rig.Peer.SetAsync(
            new()
            {
                ["failures"] = new JsonArray(
                    Failure(503, "subscription_sharing_usage_unavailable"),
                    new JsonObject
                    {
                        ["status"] = 503,
                        ["body"] = new JsonObject { ["detail"] = "Try later" },
                    }
                ),
            }
        );
        Assert.Equal("Hello from your ChatGPT plan.", await rig.AskAsync("one"));
        Assert.Equal(2, rig.Notices.Count);
    }

    [Theory]
    [InlineData("openai-responses")]
    [InlineData("openai-ws")]
    public async Task A_rejection_before_output_renews_even_on_the_last_attempt(string type)
    {
        await using var rig = await Rig.StartAsync(
            Models.Replace("service: chatgpt", "service: chatgpt\n    providerType: " + type)
        );
        rig.MaxAttempts = 1;
        await rig.Peer.SetAsync(new()
        {
            ["failures"] = new JsonArray(Failure(401, "subscription_sharing_invalid_user")),
        });
        Assert.Equal("Hello from your ChatGPT plan.", await rig.AskAsync("one"));
        Assert.Equal(1, await rig.Peer.CountAsync("refreshes"));
        Assert.Equal(2, (await rig.Peer.RequestsAsync()).Length);
        Assert.Empty(rig.Notices);
        Assert.Equal(0, rig.Prepared);
    }

    [Theory]
    [InlineData("openai-responses")]
    [InlineData("openai-ws")]
    public async Task A_second_rejection_after_renewal_stops_only_this_request(
        string type
    )
    {
        await using var rig = await Rig.StartAsync(
            Models.Replace("service: chatgpt", "service: chatgpt\n    providerType: " + type)
        );
        await rig.Peer.SetAsync(
            new()
            {
                ["failures"] = new JsonArray(
                    Failure(401, "subscription_sharing_invalid_user"),
                    Failure(401, "subscription_sharing_invalid_user")
                ),
            }
        );
        var error = await Assert.ThrowsAsync<ModelRequestException>(() => rig.AskAsync("one"));
        Assert.Equal(ChatGptFailures.Verification, error.Final.Cause);
        Assert.Equal(1, await rig.Peer.CountAsync("refreshes"));
        Assert.Equal(2, (await rig.Peer.RequestsAsync()).Length);
        Assert.True(rig.Account.Connected);
        Assert.Equal("Hello from your ChatGPT plan.", await rig.AskAsync("one"));
        Assert.Equal(1, await rig.Peer.CountAsync("refreshes"));
    }
}
