using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Export;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;
using Foxwarm.Storage;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedStartupTests
{
    private const string RetainedSession = "main/retained";

    private static async Task SeedSearchArchiveAsync(HostedTestDatabase database, HostedFiles files, string app, string? models)
    {
        var id = await database.TenantIdAsync();
        var epoch = await database.TakeLeaseAsync(id, "seed");
        await using (var seed = new PostgresStorageContext(new TenantDb(database.OpenApp(), id, epoch), files.Scratch))
        {
            var config = seed.ConfigDocuments("seed");
            if (models is not null)
                await config.ReplaceAsync(ConfigDocumentName.Models, Encoding.UTF8.GetBytes(models), default);
            await config.ReplaceAsync(ConfigDocumentName.Config, Encoding.UTF8.GetBytes(app), default);
            var archive = seed.Archive.ForSession(RetainedSession);
            archive.EnsureBranch();
            archive.WriteMessages([ArchiveMessageRecord.Create(RetainedSession, "main", 1, 1000, Fixture.Message(1, "violet archive documents", 1000))]);
        }
        await database.ScalarAsync("UPDATE tenant_leases SET state = 'released', expires_at = now() RETURNING 1");
    }

    private static HttpClient SearchClient(Replica replica, IStorageContext storage)
    {
        var client = new HttpClient(new HttpClientHandler { UseProxy = false }) { BaseAddress = new Uri($"http://127.0.0.1:{replica.PublicPort}") };
        client.DefaultRequestHeaders.Host = PostgresServer.Tenant + ".test";
        client.DefaultRequestHeaders.Authorization = new("Bearer", storage.Credentials.Read(InstanceCredentialName.HttpToken));
        return client;
    }

    private static async Task AssertArchiveSearchAsync(HostedTestDatabase database, HttpClient client)
    {
        using var wait = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        while (await database.ScalarAsync("SELECT count(*) FROM vector_checkpoints WHERE lane='dense' AND raw_seq=1") is not 1L)
            await Task.Delay(50, wait.Token);
        var page = await client.GetFromJsonAsync<JsonObject>("api/history/search?query=violet&limit=1");
        var hit = Assert.Single(page!["results"]!.AsArray())!;
        Assert.Equal(RetainedSession, hit["sessionId"]!.GetValue<string>());
        Assert.Contains("violet archive documents", hit["messages"]!.ToString());
        var compact = await client.GetFromJsonAsync<JsonObject>("api/history/search?view=compact&query=violet&agentName=main&limit=1");
        var anchor = Assert.Single(compact!["results"]!.AsArray())!;
        Assert.Equal(1, (int)anchor["anchorSeq"]!);
        Assert.Contains("violet", (string?)anchor["snippet"]!["text"]);
        Assert.Null(anchor["messages"]);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Tenant_Vector_overrides_the_platform_and_legacy_Ollama_alone_stays_disabled(bool enableVector)
    {
        await using var peer = await VectorEmbeddingPeer.StartAsync();
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var temp = new TempDirectory();
        var files = HostedFiles.Create(temp.Path);
        var settings = enableVector
            ? $"vector: {{enabled: true, baseUrl: '{peer.BaseUrl}', lexicalIndex: true, hybridSearch: true}}\nvectorMaintenance: false\n"
            : $"llm: {{ollamaBaseUrl: '{peer.BaseUrl}'}}\n";
        await SeedSearchArchiveAsync(database, files, settings, LocalModels);
        var extra = "egress: {allow: {hosted: ['127.0.0.1']}}\n";
        if (enableVector) extra += "platformVector: {baseUrl: 'http://platform.invalid/v1'}\n";
        IStorageContext? storage = null;
        var replica = await StartHostedAsync(database, files, built => storage = built, deploymentExtra: extra);
        try
        {
            await replica.Activation.WaitAsync(TimeSpan.FromSeconds(60));
            using var client = SearchClient(replica, storage!);
            if (enableVector)
                await AssertArchiveSearchAsync(database, client);
            else
            {
                using var disabled = await client.GetAsync("api/history/search?query=violet&limit=1");
                Assert.Equal(System.Net.HttpStatusCode.ServiceUnavailable, disabled.StatusCode);
                Assert.Equal("VECTOR_DISABLED", (await disabled.Content.ReadFromJsonAsync<JsonObject>())!["code"]!.GetValue<string>());
                Assert.Empty(peer.Requests);
            }
        }
        finally
        {
            replica.Stop.Cancel();
            Assert.Equal(HostedExit.Stopped, await replica.Run.WaitAsync(TimeSpan.FromSeconds(60)));
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Platform_Vector_backfills_existing_history_without_tenant_configuration_or_model_budget(bool authenticated)
    {
        await using var peer = await VectorEmbeddingPeer.StartAsync();
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var temp = new TempDirectory();
        var files = HostedFiles.Create(temp.Path);
        const string tenantConfig = "sessionAutoTitle: false\n";
        await SeedSearchArchiveAsync(database, files, tenantConfig, models: null);
        const string key = "fixture-platform-key";
        var keyPath = Path.Combine(temp.Path, "platform-key");
        await File.WriteAllTextAsync(keyPath, "  " + key + "\n");
        if (authenticated) peer.ExpectedAuthorization = "Bearer " + key;
        var vectorKey = authenticated ? $", apiKeyFile: '{keyPath}'" : "";
        var extra = $$"""
            platformVector: {baseUrl: '{{peer.BaseUrl}}'{{vectorKey}} }
            platformModels:
              defaultWeeklyBudgetUsd: 0
              default: chat
              providers:
                public:
                  providerType: openai-responses
                  baseUrl: 'https://chat.invalid/v1'
                  apiKeyFile: '{{keyPath}}'
                  models:
                    - {id: chat, pricing: {input: 1, output: 1, cached: 1, cacheWrite: 1, cacheWrite12h: 1} }
            """;
        IStorageContext? storage = null;
        var replica = await StartHostedAsync(database, files, built => storage = built, deploymentExtra: extra);
        try
        {
            await replica.Activation.WaitAsync(TimeSpan.FromSeconds(60));
            using var client = SearchClient(replica, storage!);
            await AssertArchiveSearchAsync(database, client);
            Assert.Contains(peer.Requests, request => request.Model == "qwen3-embedding:0.6b" && request.Input.Contains("violet archive documents"));
            var setup = (await client.GetFromJsonAsync<JsonObject>("api/setup/status"))!;
            Assert.True((bool)setup["capabilities"]!["historySearch"]!["platformProvided"]!);
            Assert.Equal(tenantConfig, (string?)setup["config"]!["rawYaml"]);
            foreach (var hidden in new[] { peer.BaseUrl, keyPath, key })
                Assert.DoesNotContain(hidden, setup.ToJsonString());
            var usage = (await client.GetFromJsonAsync<JsonObject>("api/platform-usage"))!;
            Assert.Equal(0m, (decimal)usage["spentUsd"]!);
            Assert.Null(await database.ScalarAsync("SELECT text FROM config_documents WHERE name='models'"));
        }
        finally
        {
            replica.Stop.Cancel();
            Assert.Equal(HostedExit.Stopped, await replica.Run.WaitAsync(TimeSpan.FromSeconds(60)));
        }
        await database.ExecuteOwnerAsync("UPDATE tenants SET state='suspended'");
        var target = Path.Combine(temp.Path, "export");
        await HostedExport.RunAsync(database.OpenApp(), database.OpenOwner(), KeyEncryptionKey.Load(files.Kek), null,
            PostgresServer.Tenant, target, false, null, null, TextWriter.Null);
        Assert.Equal(tenantConfig, await File.ReadAllTextAsync(Path.Combine(target, "state", "config.yaml")));
        Assert.False(File.Exists(Path.Combine(target, "state", "models.yaml")));
    }
}
