using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Models;
using Foxwarm.Storage;
using Foxwarm.Tests.Models;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedStartupTests
{
    private sealed class BudgetClock(DateTimeOffset now) : TimeProvider
    {
        private long ticks = now.UtcTicks;
        internal void AdvanceWeek() => Interlocked.Add(ref ticks, PlatformBudget.Week.Ticks);
        public override DateTimeOffset GetUtcNow() => new(Interlocked.Read(ref ticks), TimeSpan.Zero);
    }

    [Fact]
    public async Task HostedSearchSkillBillsThePlatformSearchModelWithoutANodeOrTenantConfiguration()
    {
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var temp = new TempDirectory();
        var files = HostedFiles.Create(temp.Path);
        var key = Path.Combine(temp.Path, "model-key");
        await File.WriteAllTextAsync(key, "platform-fixture-key");
        await using var upstream = new ScriptedResponsesSequenceServer(3, async (index, stream, _) =>
        {
            if (index == 0)
            {
                var call = FunctionCall("search", "ctl", new JsonObject
                {
                    ["command"] = "skill run web-search --args @args",
                    ["values"] = new JsonObject { ["args"] = new JsonObject { ["query"] = "public question" } },
                });
                await RespondAsync(stream, new JsonArray(call));
                return;
            }
            const string searched = """
                data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":1},"tool_usage":{"web_search":{"num_requests":1}},"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"search answer"}]}]}}
                """;
            const string done = """
                data: {"type":"response.completed","response":{"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"done"}]}]}}
                """;
            await LoopbackResponsesServer.WriteResponseAsync(stream, 200, "text/event-stream",
                Encoding.UTF8.GetBytes((index == 1 ? searched : done) + "\n\n"));
        });
        var extra = $$"""
            egress: {allow: {hosted: [127.0.0.1]} }
            platformModels:
              defaultWeeklyBudgetUsd: 1
              default: shared/chat
              providers:
                web-search: shared/search
                shared:
                  providerType: openai-responses
                  apiKeyFile: {{key}}
                  baseUrl: {{upstream.BaseUri}}
                  models:
                    - {id: chat, pricing: {cached: 1, input: 2, output: 3, cacheWrite: 3, cacheWrite12h: 6} }
                    - {id: search, webSearch: true, pricing: {cached: 1, input: 2, output: 3, cacheWrite: 3, cacheWrite12h: 6, webSearchPerCall: 0.01} }
            """;
        IStorageContext? storage = null;
        var replica = await StartHostedAsync(database, files, s => storage = s, deploymentExtra: extra);
        try
        {
            await replica.Activation.WaitAsync(TimeSpan.FromSeconds(60));
            using var client = new HttpClient(new HttpClientHandler { UseProxy = false })
            {
                BaseAddress = new Uri($"http://127.0.0.1:{replica.PublicPort}"),
            };
            client.DefaultRequestHeaders.Host = PostgresServer.Tenant + ".test";
            client.DefaultRequestHeaders.Authorization = new("Bearer", storage!.Credentials.Read(InstanceCredentialName.HttpToken));
            (await client.PostAsJsonAsync("api/setup/config", new { yaml = "sessionAutoTitle: false" })).EnsureSuccessStatusCode();
            (await client.PostAsJsonAsync("api/sessions", new { agentId = "main", sessionId = "search" })).EnsureSuccessStatusCode();
            (await client.PostAsJsonAsync("api/sessions/search/message", new { text = "private conversation" })).EnsureSuccessStatusCode();
            var followup = await upstream.RequestAt(2).WaitAsync(TimeSpan.FromSeconds(30));
            var search = JsonNode.Parse((await upstream.RequestAt(1)).Body)!;
            Assert.Equal("search", (string?)search["model"]);
            Assert.Equal("web_search", (string?)Assert.Single(search["tools"]!.AsArray())!["type"]);
            Assert.DoesNotContain("private conversation", search.ToJsonString());
            Assert.Contains("public question", search.ToJsonString());
            Assert.Contains("search answer", followup.Body);
            var status = await client.GetFromJsonAsync<JsonObject>("api/platform-usage");
            Assert.Equal(.010023m, (decimal)status!["spentUsd"]!);
        }
        finally
        {
            replica.Stop.Cancel();
            await replica.Run.WaitAsync(TimeSpan.FromSeconds(60));
        }
        Assert.Equal("shared/search", await database.ScalarAsync("SELECT model_key FROM llm_usage WHERE purpose='toolscript-one-shot'"));
    }

    [Fact]
    public async Task PlatformChatWithoutModelsDocumentExhaustsAndResetsItsWeeklyBudget()
    {
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var temp = new TempDirectory();
        var files = HostedFiles.Create(temp.Path);
        var key = Path.Combine(temp.Path, "model-key");
        await File.WriteAllTextAsync(key, "platform-fixture-key");
        var clock = new BudgetClock(DateTimeOffset.UtcNow);
        var prices = "{cached: 1, input: 2, output: 3, cacheWrite: 3, cacheWrite12h: 6, webSearchPerCall: 0.01, imageGeneration: {model: fixture-image, textInput: 5, cachedTextInput: 1.25, imageInput: 8, cachedImageInput: 2, imageOutput: 30}}";
        const decimal expectedCost = .035121m; // Base .000026 + search .01 + 75 text inputs and 824 image outputs.
        await using var upstream = new ScriptedResponsesSequenceServer(8, async (i, stream, request) =>
        {
            Assert.Equal("Bearer platform-fixture-key", request.Headers["Authorization"]);
            var tools = JsonNode.Parse(request.Body)!["tools"]!.AsArray();
            Assert.Contains(tools, tool => (string?)tool?["type"] == "web_search");
            Assert.Contains(tools, tool => (string?)tool?["type"] == "image_generation" && (string?)tool["model"] == "fixture-image");
            var output = new JsonArray(new JsonObject { ["type"] = "message", ["role"] = "assistant", ["content"] = new JsonArray(
                new JsonObject { ["type"] = "output_text", ["text"] = "paid-answer-" + i }) });
            var response = new JsonObject { ["type"] = "response.completed", ["response"] = new JsonObject {
                ["output"] = output, ["usage"] = new JsonObject { ["input_tokens"] = 8, ["output_tokens"] = 2,
                    ["input_tokens_details"] = new JsonObject { ["cached_tokens"] = 2, ["cache_write_tokens"] = 3,
                        ["cache_write_tokens_details"] = new JsonObject { ["ttl_30m_tokens"] = 2, ["ttl_12h_tokens"] = 1 } } } } };
            response["response"]!["tool_usage"] = JsonNode.Parse("""
                {"web_search":{"num_requests":1},"image_gen":{"input_tokens":75,"input_tokens_details":{"text_tokens":75,"image_tokens":0},
                "output_tokens":824,"output_tokens_details":{"image_tokens":824,"text_tokens":0},"total_tokens":899}}
                """);
            await LoopbackResponsesServer.WriteResponseAsync(stream, 200, "text/event-stream", Encoding.UTF8.GetBytes("data: " + response.ToJsonString() + "\n\n"));
        });
        var relayKey = Path.Combine(temp.Path, "relay-key");
        await File.WriteAllTextAsync(relayKey, "relay-fixture-key\n");
        await using var relay = new ScriptedResponsesSequenceServer(1, (_, stream, request) =>
        {
            Assert.Equal("Bearer relay-fixture-key", request.Headers["Authorization"]);
            Assert.DoesNotContain("platform_budget_exhausted", request.Body);
            Assert.DoesNotContain("platform model budget is used up", request.Body);
            Assert.Equal("vendor/other", (string?)JsonNode.Parse(request.Body)!["model"]);
            const string completed = """
                data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":1},"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"relay-answer"}]}]}}
                """;
            return LoopbackResponsesServer.WriteResponseAsync(stream, 200, "text/event-stream", Encoding.UTF8.GetBytes(completed + "\n\n"));
        });
        var extra = $$"""
            egress: {allow: {hosted: [127.0.0.1]} }
            platformModels:
              defaultWeeklyBudgetUsd: 0.035121
              default: chat
              providers:
                shared:
                  providerType: openai-responses
                  apiKeyFile: {{key}}
                  baseUrl: {{upstream.BaseUri}}
                  webSearch: true
                  imageGeneration: {model: fixture-image}
                  models:
                    - {id: chat, pricing: {{prices}} }
                    - id: other
                      contextLimit: 300000
                      maxContextLimit: 1000000
                      upstreamModelId: vendor/other
                      baseUrl: {{relay.BaseUri}}
                      apiKeyFile: {{relayKey}}
                      pricing: {{prices.Replace("input: 2", "input: 5")}}
            """;
        var deployment = DeploymentConfiguration.Parse("health: {port: 3081}\nblobs: {backend: postgres}\n" + extra);
        IStorageContext? storage = null;
        var replica = await StartHostedAsync(database, files, s => storage = s, deploymentExtra: extra, clock: clock);
        try
        {
            await replica.Activation.WaitAsync(TimeSpan.FromSeconds(60));
            using var client = new HttpClient(new HttpClientHandler { UseProxy = false }) { BaseAddress = new Uri($"http://127.0.0.1:{replica.PublicPort}") };
            client.DefaultRequestHeaders.Host = PostgresServer.Tenant + ".test";
            Assert.False((await client.GetAsync("api/platform-usage")).IsSuccessStatusCode);
            // The public sign-in methods say the tenant is hosted, here without account sign-in.
            var methods = (await client.GetFromJsonAsync<JsonObject>("api/auth/methods"))!;
            Assert.True((bool)methods["hosted"]!);
            Assert.False(methods.ContainsKey("accountsUrl"));
            client.DefaultRequestHeaders.Authorization = new("Bearer", storage!.Credentials.Read(InstanceCredentialName.HttpToken));
            Task<JsonNode?> Status() => client.GetFromJsonAsync<JsonNode>("api/platform-usage");
            var status = (await Status())!;
            var initialStart = status["periodStart"]!.GetValue<DateTimeOffset>();
            var initialEnd = status["periodEnd"]!.GetValue<DateTimeOffset>();
            Assert.Equal(PlatformBudget.Week, initialEnd - initialStart);
            Assert.DoesNotContain("platform-fixture-key", status.ToJsonString());
            Assert.DoesNotContain(upstream.BaseUri.ToString(), status.ToJsonString());
            Assert.Equal(2, status["models"]!.AsArray().Count);
            Assert.All(status["models"]!.AsArray(), model =>
            {
                Assert.True((bool)model!["webSearch"]! && (bool)model["imageGeneration"]!);
                Assert.Equal("fixture-image", (string?)model["pricing"]!["imageGeneration"]!["model"]);
            });
            var setup = (await client.GetFromJsonAsync<JsonNode>("api/setup/status"))!;
            Assert.False((bool)setup["oobe"]!);
            Assert.Empty((string)setup["models"]!["rawYaml"]!);
            Assert.Empty(setup["models"]!["providers"]!.AsArray());
            using var preview = await client.PostAsJsonAsync("api/setup/models/effective", new { yaml = "providers: {}" });
            preview.EnsureSuccessStatusCode();
            var effective = (await preview.Content.ReadFromJsonAsync<JsonObject>())!;
            Assert.Equal("shared/chat", (string?)effective["defaultKey"]);
            Assert.Empty(effective["providers"]!.AsObject());
            Assert.Empty(effective["models"]!.AsArray());
            Assert.DoesNotContain(upstream.BaseUri.ToString(), effective.ToJsonString());
            Assert.DoesNotContain("platform-fixture-key", effective.ToJsonString());
            var picker = await client.GetStringAsync("api/models");
            foreach (var projection in new[] { status.ToJsonString(), setup.ToJsonString(), effective.ToJsonString(), picker })
                foreach (var hidden in new[] { relay.BaseUri.ToString(), "relay-fixture-key", relayKey, "vendor/other" })
                    Assert.DoesNotContain(hidden, projection);
            Assert.Null(await database.ScalarAsync("SELECT text FROM config_documents WHERE name='models'"));
            Assert.NotNull(await database.ScalarAsync("SELECT text FROM config_documents WHERE name='config'"));
            (await client.PostAsJsonAsync("api/setup/config", new { yaml = "sessionAutoTitle: false" })).EnsureSuccessStatusCode();
            (await client.PostAsJsonAsync("api/sessions", new { agentId = "main", sessionId = "budget" })).EnsureSuccessStatusCode();
            async Task Turn(string text, string expected)
            {
                (await client.PostAsJsonAsync("api/sessions/budget/message", new { text })).EnsureSuccessStatusCode();
                // Live retry state can carry the refusal code before the notice commits.
                await WaitUntilAsync(() =>
                {
                    var result = client.GetFromJsonAsync<JsonObject>("api/sessions/budget/history").GetAwaiter().GetResult()!;
                    return result["messages"]!.ToJsonString().Contains(expected);
                }, TimeSpan.FromSeconds(30), expected);
            }
            await Turn("Hello", "paid-answer-0");
            Assert.Equal(expectedCost, (decimal)(await Status())!["spentUsd"]!);
            var history = (await client.GetFromJsonAsync<JsonNode>("api/sessions/budget/history"))!;
            var reply = history["messages"]!.AsArray().Single(row => (string?)row?["role"] == "model");
            Assert.Equal(expectedCost, (decimal)reply!["__meta"]!["usage"]!["cost"]!);
            var configuration = ((MainHostRuntime)replica.Runtimes.Single()).Host.Sessions.Models.ConfigurationOwner!;
            var budget = configuration.PlatformBudget!;
            await budget.FlushAsync();
            await using var op = new PgDatabase(database.OperatorConnectionString, "platform-test");
            var store = new OperatorStore(op, HostedTestBackend.Kek, deployment: deployment);
            Assert.Equal(expectedCost, (decimal)(await store.ReadAsync(PostgresServer.Tenant, default))["platform"]!["spentUsd"]!);
            await Turn("One more", "platform_budget_exhausted");
            Assert.Equal(1, upstream.RequestCount);
            var saved = (await storage.Authority.ReadRawAsync("budget"))!.Document!;
            var notice = saved["history"]!.AsArray().Single(row => (string?)row?["__meta"]?["noticeType"] == "llm-retry")!;
            Assert.False((bool)notice["modelVisible"]!);
            var retry = notice["__meta"]!["retry"]!;
            Assert.True((bool)retry["final"]!);
            Assert.Equal(1, (int)retry["attempt"]!);
            Assert.Equal("platform_budget_exhausted", (string?)retry["code"]);
            Assert.Null(retry["hasOwnModels"]);
            Assert.Equal(initialEnd.UtcDateTime.ToString("O"), (string?)retry["resetAt"]);
            var fallback = (string)notice["parts"]![0]!["text"]!;
            Assert.Contains($"{initialEnd.UtcDateTime:yyyy-MM-dd HH:mm} UTC", fallback);
            Assert.Contains("Models in the web app", fallback);
            clock.AdvanceWeek();
            status = (await Status())!;
            Assert.Equal(initialEnd, status["periodStart"]!.GetValue<DateTimeOffset>());
            Assert.Equal(0m, (decimal)status["spentUsd"]!);
            (await client.PostAsJsonAsync("api/setup/models", new
            {
                yaml = "providers: {}\nplatformContextLimits: {shared/other: 180000}"
            })).EnsureSuccessStatusCode();
            var other = (await Status())!["models"]!.AsArray().Single(row => (string?)row!["key"] == "shared/other")!;
            Assert.Equal(180000, (int)other["contextLimit"]!);
            Assert.Equal(300000, (int)other["defaultContextLimit"]!);
            Assert.Equal(1000000, (int)other["maxContextLimit"]!);
            (await client.PostAsJsonAsync("api/sessions/budget/model", new { model = "shared/other" })).EnsureSuccessStatusCode();
            await Turn("New week", "relay-answer");
            Assert.Equal(1, upstream.RequestCount);
            Assert.Equal(1, relay.RequestCount);
            Assert.Equal(.000053m, (decimal)(await Status())!["spentUsd"]!);
            await budget.FlushAsync();
            // Only the runtime clock advanced. The operator projection uses the database's current week.
            Assert.Equal(.000053m, await database.ScalarAsync(
                "SELECT spent_usd FROM tenant_platform_spend WHERE period_start=$1", initialEnd));

            // Simulate a lower deployment maximum, then a retired alias target, on a stored document.
            async Task<JsonNode> WithStoredModels(string yaml)
            {
                await configuration.Documents.ReplaceAsync(ConfigDocumentName.Models, Encoding.UTF8.GetBytes(yaml), default);
                var current = (await Status())!;
                Assert.Equal(.000053m, (decimal)current["spentUsd"]!);
                return current["models"]!.AsArray().Single(row => (string?)row!["key"] == "shared/other")!;
            }
            var clamped = await WithStoredModels("providers: {}\nplatformContextLimits: {shared/other: 1200000}");
            Assert.Equal(1000000, (int)clamped["contextLimit"]!);
            var fallbackModel = await WithStoredModels("providers: {shortcut: shared/retired}\nplatformContextLimits: {shared/other: 180000}");
            Assert.Equal(300000, (int)fallbackModel["contextLimit"]!);
            other["contextLimit"] = 300000;
            Assert.True(JsonNode.DeepEquals(other, fallbackModel));
        }
        finally
        {
            replica.Stop.Cancel();
            await replica.Run.WaitAsync(TimeSpan.FromSeconds(60));
        }
        Assert.Equal(HostedExit.Stopped, await replica.Run);
    }
}
