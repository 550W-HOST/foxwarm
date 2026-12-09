using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Secrets;
using Foxwarm.Code;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Foxwarm.Tools;

namespace Foxwarm.Tests.Hosted;

public sealed partial class OperatorProjectionTests
{
    private const string TransferBinding = "telegram:12345";
    private const string TransferWorkspace = "{\"folders\":[{\"uri\":\"foxwarm://node+worker/work\"}]}";

    private static async Task<(string DataRoot, string SessionId, string ChildSessionId)> ExportAgentAsync(string root, Action<SessionManager, SessionOwner>? beforeExport = null)
    {
        var data = Path.Combine(root, "source");
        var state = Directory.CreateDirectory(Path.Combine(data, "state")).FullName;
        await File.WriteAllTextAsync(Path.Combine(state, "config.yaml"), "sessionAutoTitle: false\n");
        await using var peer = new LoopbackResponsesServer((stream, _) => LoopbackResponsesServer.WriteResponseAsync(stream, 200,
            "text/event-stream", Encoding.UTF8.GetBytes("data: {\"type\":\"response.completed\",\"response\":{\"id\":\"source-reply\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"Reply before transfer.\"}]}]}}\n\n")));
        await File.WriteAllTextAsync(Path.Combine(state, "models.yaml"), $"default: synthetic/wire\nproviders:\n  synthetic:\n    providerType: openai-responses\n    baseUrl: '{peer.BaseUri}'\n    models: [wire]\n");
        var configuration = new ModelConfiguration(HostPaths.ForDataRoot(data, environment: _ => null));
        var settings = (await HttpServerSettings.CaptureAsync(configuration, data)) with { BindAddress = "127.0.0.1", Port = 0 };
        await using var host = await MainHost.CreateAsync([], configuration, settings);
        await host.StartAsync();
        var manager = host.Sessions;
        await manager.CreateAgentAsync("writer", initialMemory: "Write concise replies.");
        var owner = await manager.RequiredAsync("writer/main");
        var child = await manager.ForkAsync(owner, "outline", childMode: true);
        await owner.Entry.SaveLane.CommitNodeAsync("worker", clearCwd: true);
        Directory.CreateDirectory(Path.Combine(state, "vscode-web"));
        await File.WriteAllTextAsync(Path.Combine(state, "vscode-web", "node-worker.code-workspace"), TransferWorkspace);
        manager.AttachChannel(TransferBinding, owner);
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("Hello from the file installation."));
        await peer.Request.WaitAsync(TimeSpan.FromSeconds(30));
        var admin = await manager.CreateNamedAsync("main", "operator", null, null);
        var tools = new SessionToolExecutor(new WorkspaceTools(manager.AgentDirectory("main")), admin, manager, manager.ToolRegistry);
        tools.BeginTurn();
        beforeExport?.Invoke(manager, owner);
        var export = Path.Combine(root, "standalone");
        var result = await tools.ExecuteAsync(new JsonObject
        {
            ["name"] = "ctl", ["args"] = new JsonObject
            {
                ["command"] = "agent export writer --out @out --wait 30", ["values"] = new JsonObject { ["out"] = export },
            },
        }, default);
        Assert.Null(result.FailureMessage());
        return (export, owner.Id, child.Id);
    }

    [Fact]
    public async Task ImportedTenantUsesOperatorDefaultsSetupAndPlatformServices()
    {
        await using var cluster = await ReplicaProcessHarness.CreateAsync();
        var db = cluster.Database;
        using var root = new TempDirectory();
        var fixture = await ExportAgentAsync(root.Path);

        var kekFile = Path.Combine(root.Path, "kek");
        var kek = KeyEncryptionKey.From(InstanceKeys.OpenOrCreate(kekFile));
        var modelKey = Path.Combine(root.Path, "model-key");
        await File.WriteAllTextAsync(modelKey, "fixture-model-token");
        await using var embeddings = await VectorEmbeddingPeer.StartAsync();
        await using var model = new LoopbackResponsesServer((stream, _) => LoopbackResponsesServer.WriteResponseAsync(stream, 200,
            "text/event-stream", Encoding.UTF8.GetBytes("data: " + """
            {"type":"response.completed","response":{"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"The hosted reply."}]}],"usage":{"input_tokens":8,"output_tokens":2}}}
            """ + "\n\n")));
        var extra = $$$"""
            url: https://{slug}.test
            operator:
              url: https://ops.test
              port: 8080
              tenantDefaults:
                limits: {busyTurns: 2, platformWeeklyUsd: 20}
                grants: {sandbox: {nodes: 2}}
            nodeProviders: {sandbox: {type: executable, tenancy: per-tenant, command: echo}}
            egress: {allow: {hosted: [127.0.0.1]}}
            platformVector: {baseUrl: '{{{embeddings.BaseUrl}}}'}
            platformModels:
              defaultWeeklyBudgetUsd: 1
              default: synthetic/wire
              providers:
                synthetic:
                  providerType: openai-responses
                  baseUrl: '{{{model.BaseUri}}}'
                  apiKeyFile: '{{{modelKey}}}'
                  models: [{id: wire, pricing: {cached: 1, input: 1, output: 1, cacheWrite: 1, cacheWrite12h: 1}}]
            """;
        var config = Path.Combine(root.Path, "deployment.yaml");
        await File.WriteAllTextAsync(config, "health: {port: 3081}\nblobs: {backend: postgres}\n" + extra);
        var report = Path.Combine(root.Path, "import.json");
        using var output = new StringWriter();
        var exit = await HostedCli.RunAsync(["hosted", "import", "--data-root", fixture.DataRoot, "--tenant", "imported", "--report", report],
            output, output, new System.Collections.Hashtable
            {
                ["FOXWARM_DATABASE_URL"] = db.AppConnectionString, ["FOXWARM_MIGRATE_DATABASE_URL"] = db.OwnerConnectionString,
                ["FOXWARM_DEPLOYMENT_CONFIG"] = config, ["FOXWARM_KEK_FILE"] = kekFile,
            });
        Assert.True(exit == 0, output.ToString());
        var documents = new PgStateDocuments(new TenantDb(db.OpenApp(), await db.TenantIdAsync("imported"), 0));
        var bindings = JsonNode.Parse(documents.Open(StateDocumentName.Channels).ReadText()!)!["channels"]!;
        Assert.Equal(fixture.SessionId, (string?)bindings[TransferBinding]?["sessionId"]);
        Assert.Equal(TransferWorkspace, new CodeWorkspaceDocument(documents.Open(StateDocumentName.CodeWorkspaces)).All()["worker"].Text);
        var deployment = DeploymentConfiguration.Load(config);
        var store = new OperatorStore(db.OpenApp(db.OperatorConnectionString), kek, deployment: deployment);
        var api = new Api(store, OperatorListener.From(deployment), await OperatorStore.IssueAsync(db.OpenOwner(), default));
        const string target = "/tenants/imported";
        var tenant = (await api.Call("GET", target)).Json!;
        Assert.Equal("active", (string?)tenant["state"]);
        Assert.Equal("imported", (string?)tenant["slug"]);
        Assert.Equal("imported.test", (string?)tenant["primaryHostname"]);
        Assert.Equal(20m, (decimal)tenant["platform"]!["budgetUsd"]!);
        Assert.True(JsonNode.DeepEquals((await api.Call("GET", "/defaults")).Json!["limits"], tenant["limits"]));
        var freshTenant = await api.Call("POST", "/tenants", """{"slug":"fresh"}""");
        Assert.Equal(201, freshTenant.Status);
        Assert.True(JsonNode.DeepEquals((await api.Call("GET", "/tenants/fresh/provider-grants")).Json,
            (await api.Call("GET", target + "/provider-grants")).Json));
        var setup = (string)(await api.Call("POST", target + "/rotate")).Json!["setupToken"]!;

        var replica = await cluster.StartAsync("general", new Dictionary<string, string> { ["FOXWARM_KEK_FILE"] = kekFile }, extraConfig: extra);
        using var client = new HttpClient(new HttpClientHandler { UseProxy = false, UseCookies = false })
            { BaseAddress = new Uri($"http://127.0.0.1:{replica.FrontPort}") };
        client.DefaultRequestHeaders.Host = "fresh.test";
        using (var freshLogin = await client.PostAsJsonAsync("api/auth", new { token = (string?)freshTenant.Json!["setupToken"] }))
        {
            freshLogin.EnsureSuccessStatusCode();
            client.DefaultRequestHeaders.Authorization = new("Bearer", (string)(await freshLogin.Content.ReadFromJsonAsync<JsonObject>())!["instanceToken"]!);
            var pending = await client.GetFromJsonAsync<JsonObject>("api/webui/settings");
            Assert.True((bool)pending!["settings"]!["modeChoicePending"]!);
            using var chosen = await client.PostAsJsonAsync("api/webui/settings", new { mode = "simple" });
            chosen.EnsureSuccessStatusCode();
            var receipt = await chosen.Content.ReadFromJsonAsync<JsonObject>();
            Assert.Equal("simple", (string?)receipt!["settings"]!["mode"]);
            Assert.False((bool)receipt["settings"]!["modeChoicePending"]!);
            Assert.False(string.IsNullOrEmpty((string?)receipt["firstSessionId"]));
        }
        client.DefaultRequestHeaders.Authorization = null;
        client.DefaultRequestHeaders.Host = "imported.test";
        using var login = await client.PostAsJsonAsync("api/auth", new { token = setup });
        Assert.True(login.IsSuccessStatusCode, await login.Content.ReadAsStringAsync() + replica.Output);
        client.DefaultRequestHeaders.Authorization = new("Bearer", (string)(await login.Content.ReadFromJsonAsync<JsonObject>())!["instanceToken"]!);
        var webUi = await client.GetFromJsonAsync<JsonObject>("api/webui/settings");
        Assert.True((bool)webUi!["settings"]!["modeChoicePending"]!);
        using var childHistory = await client.GetAsync("api/sessions/" + Uri.EscapeDataString(fixture.ChildSessionId) + "/history");
        childHistory.EnsureSuccessStatusCode();
        var session = "api/sessions/" + Uri.EscapeDataString(fixture.SessionId);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        while (!embeddings.Requests.Any(r => r.Input.Contains("Hello from the file installation.")))
            await Task.Delay(100, deadline.Token);
        while (true)
        {
            var search = await client.GetFromJsonAsync<JsonObject>("api/history/search?query=file%20installation", deadline.Token);
            if (search!["results"]!.AsArray().Any(r => (string?)r?["sessionId"] == fixture.SessionId)) break;
            await Task.Delay(100, deadline.Token);
        }
        using var sent = await client.PostAsJsonAsync(session + "/message", new { text = "Continue after the move." });
        Assert.Equal(System.Net.HttpStatusCode.Accepted, sent.StatusCode);
        var request = await model.Request.WaitAsync(deadline.Token);
        Assert.Equal("Bearer fixture-model-token", request.Headers["Authorization"]);
        Assert.Contains("Continue after the move.", request.Body);
        while (!(await client.GetStringAsync(session + "/history", deadline.Token)).Contains("The hosted reply."))
            await Task.Delay(100, deadline.Token);
        Assert.Equal(200, (await api.Call("POST", target + "/suspend")).Status);
        Assert.Equal(202, (await api.Call("DELETE", target)).Status);
    }
}
