using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Sessions;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedStartupTests
{
    // A hosted tenant serves a Session's plan from its Agent store through the same route.
    [Fact]
    public async Task TheTenantServesASessionPlanFromItsAgentStore()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        using var temp = new TempDirectory();
        var replica = await StartHostedAsync(database, HostedFiles.Create(temp.Path));
        try
        {
            await replica.Activation.WaitAsync(TimeSpan.FromSeconds(60));
            var sessions = ((MainHostRuntime)replica.Runtimes.Single()).Host.Sessions;
            Assert.NotNull(sessions.AgentStore);
            var topic = await sessions.CreateNamedAsync("main", "topic", null, null);
            using var client = new HttpClient(new HttpClientHandler { UseProxy = false, UseCookies = false })
            {
                BaseAddress = new Uri($"http://127.0.0.1:{replica.PublicPort}/"),
                Timeout = TimeSpan.FromSeconds(20),
            };
            client.DefaultRequestHeaders.Host = PostgresServer.Tenant + ".test";
            client.DefaultRequestHeaders.Authorization = new(
                "Bearer",
                sessions.Storage.Credentials.Read(Foxwarm.Storage.InstanceCredentialName.HttpToken)
            );
            var route = $"api/sessions/{Uri.EscapeDataString(topic.Id)}/plan";
            Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(route)).StatusCode);

            await sessions.AgentStore!.WriteAsync("main", SessionManager.PlanPath(topic.Id), Encoding.UTF8.GetBytes(SessionPlanTests.Plan()), null, default);
            var created = await sessions.Tasks.ExecuteAsync(
                new JsonObject { ["action"] = "create", ["title"] = "Draft task", ["planStep"] = "draft" },
                topic.Id
            );
            Assert.NotNull(created.Payload["task"]);
            var view = (await client.GetFromJsonAsync<JsonObject>(route))!;
            Assert.Equal(2, view["version"]!.GetValue<int>());
            Assert.Equal(topic.Id, view["sessionId"]!.GetValue<string>());
            var nodes = view["plan"]!["nodes"]!.AsArray();
            Assert.Equal(5, nodes.Count);
            Assert.Null(nodes[0]!["outputs"]);
            Assert.Equal(1, nodes[0]!["taskCount"]!.GetValue<int>());
            Assert.Equal(1, nodes[0]!["activeTaskCount"]!.GetValue<int>());
            var node = (await client.GetFromJsonAsync<JsonObject>(route + "?node=draft"))!;
            Assert.Equal(2, node["version"]!.GetValue<int>());
            Assert.Null(node["node"]!["outputs"]);
            Assert.Equal("Draft task", Assert.Single(node["tasks"]!.AsArray())!["title"]!.GetValue<string>());
        }
        finally
        {
            replica.Stop.Cancel();
            Assert.Equal(HostedExit.Stopped, await replica.Run.WaitAsync(TimeSpan.FromSeconds(60)));
        }
    }
}
