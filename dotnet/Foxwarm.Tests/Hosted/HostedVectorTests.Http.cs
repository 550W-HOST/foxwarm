using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;
using Foxwarm.Storage;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedStartupTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Hosted_history_search_requires_explicit_Vector_configuration(bool enableVector)
    {
        await using var peer = await VectorEmbeddingPeer.StartAsync();
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var temp = new TempDirectory();
        var files = HostedFiles.Create(temp.Path);
        var id = await database.TenantIdAsync();
        var epoch = await database.TakeLeaseAsync(id, "seed");
        const string session = "main/retained";
        await using (var seed = new PostgresStorageContext(new TenantDb(database.OpenApp(), id, epoch), files.Scratch))
        {
            var config = seed.ConfigDocuments("seed");
            await config.ReplaceAsync(ConfigDocumentName.Models, Encoding.UTF8.GetBytes(LocalModels), default);
            var settings = enableVector
                ? $"vector: {{enabled: true, baseUrl: '{peer.BaseUrl}', lexicalIndex: true, hybridSearch: true}}\nvectorMaintenance: false\n"
                : $"llm: {{ollamaBaseUrl: '{peer.BaseUrl}'}}\n";
            await config.ReplaceAsync(ConfigDocumentName.Config, Encoding.UTF8.GetBytes(settings), default);
            var archive = seed.Archive.ForSession(session);
            archive.EnsureBranch();
            archive.WriteMessages([ArchiveMessageRecord.Create(session, "main", 1, 1000, Fixture.Message(1, "violet archive documents", 1000))]);
        }
        await database.ScalarAsync("UPDATE tenant_leases SET state = 'released', expires_at = now() RETURNING 1");
        IStorageContext? storage = null;
        var replica = await StartHostedAsync(database, files, built => storage = built, deploymentExtra: "egress: {allow: {hosted: ['127.0.0.1']}}\n");
        try
        {
            await replica.Activation.WaitAsync(TimeSpan.FromSeconds(60));
            using var client = new HttpClient(new HttpClientHandler { UseProxy = false }) { BaseAddress = new Uri($"http://127.0.0.1:{replica.PublicPort}") };
            client.DefaultRequestHeaders.Host = PostgresServer.Tenant + ".test";
            client.DefaultRequestHeaders.Authorization = new("Bearer", storage!.Credentials.Read(InstanceCredentialName.HttpToken));
            if (!enableVector)
            {
                using var disabled = await client.GetAsync("api/history/search?query=violet&limit=1");
                Assert.Equal(System.Net.HttpStatusCode.ServiceUnavailable, disabled.StatusCode);
                Assert.Equal("VECTOR_DISABLED", (await disabled.Content.ReadFromJsonAsync<JsonObject>())!["code"]!.GetValue<string>());
                Assert.Empty(peer.Requests);
                return;
            }
            using var wait = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            while (await database.ScalarAsync("SELECT count(*) FROM vector_checkpoints WHERE lane='dense' AND raw_seq=1") is not 1L)
                await Task.Delay(50, wait.Token);
            var page = await client.GetFromJsonAsync<JsonObject>("api/history/search?query=violet&limit=1");
            var hit = Assert.Single(page!["results"]!.AsArray())!;
            Assert.Equal(session, hit["sessionId"]!.GetValue<string>());
            Assert.Contains("violet archive documents", hit["messages"]!.ToString());
        }
        finally
        {
            replica.Stop.Cancel();
            Assert.Equal(HostedExit.Stopped, await replica.Run.WaitAsync(TimeSpan.FromSeconds(60)));
        }
    }
}
