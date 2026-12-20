using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Storage;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedStartupTests
{
    [Fact]
    public async Task Hosted_activity_route_reads_committed_archive_calls()
    {
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var temp = new TempDirectory();
        IStorageContext? storage = null;
        var replica = await StartHostedAsync(database, HostedFiles.Create(temp.Path), built => storage = built);
        try
        {
            await replica.Activation.WaitAsync(TimeSpan.FromSeconds(60));
            using var client = new HttpClient(new HttpClientHandler { UseProxy = false })
            {
                BaseAddress = new Uri($"http://127.0.0.1:{replica.PublicPort}")
            };
            client.DefaultRequestHeaders.Host = PostgresServer.Tenant + ".test";
            var token = storage!.Credentials.Read(InstanceCredentialName.HttpToken);
            client.DefaultRequestHeaders.Authorization = new("Bearer", token);
            using var setup = await client.PostAsJsonAsync("api/setup/models", new { yaml = LocalModels });
            setup.EnsureSuccessStatusCode();
            storage.Archive.ForSession(Fixture.SessionId).WriteMessages([HostedActivityTests.Tool(3)]);
            using var response = await client.PostAsJsonAsync("api/activity", new { kind = "exec", text = "build" });
            response.EnsureSuccessStatusCode();
            var page = await response.Content.ReadFromJsonAsync<JsonObject>();
            Assert.Equal("exec", Assert.Single(page!["items"]!.AsArray())!["tool"]!.GetValue<string>());
        }
        finally
        {
            replica.Stop.Cancel();
            Assert.Equal(HostedExit.Stopped, await replica.Run.WaitAsync(TimeSpan.FromSeconds(60)));
        }
    }
}
