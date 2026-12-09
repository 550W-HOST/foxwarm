using System.Diagnostics;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Storage;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedStartupTests
{
    [Fact]
    public async Task ExternalCliPairsAtTheTenantFrontAndExecutesForItsSession()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var root = new TempDirectory();
        var files = HostedFiles.Create(root.Path);
        // A routable tenant hostname for both the CLI subprocess and the administrator.
        await db.ExecuteOwnerAsync("INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'localhost','custom' FROM tenants WHERE name='" + PostgresServer.Tenant + "'");
        IStorageContext? storage = null;
        var replica = await StartHostedAsync(db, files, built => storage = built);
        try
        {
            await replica.Activation.WaitAsync(TimeSpan.FromSeconds(60));
            var origin = $"http://localhost:{replica.PublicPort}";
            using var client = new HttpClient(new HttpClientHandler { UseProxy = false }) { BaseAddress = new Uri(origin) };
            client.DefaultRequestHeaders.Authorization = new("Bearer", storage!.Credentials.Read(InstanceCredentialName.HttpToken));
            using var bootstrap = await client.PostAsJsonAsync("api/nodes/onboarding/browser", new { baseUrl = origin });
            bootstrap.EnsureSuccessStatusCode();
            var pairing = (await bootstrap.Content.ReadFromJsonAsync<JsonObject>())!;
            var work = Directory.CreateDirectory(Path.Combine(root.Path, "client")).FullName;
            var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet") { WorkingDirectory = work };
            foreach (var key in start.Environment.Keys.Where(k => k.StartsWith("FOXWARM_")).ToArray()) start.Environment.Remove(key);
            start.Environment["FOXWARM_AGENTS_DIR"] = Path.Combine(work, "agents");
            foreach (var arg in new[] { Path.Combine(AppContext.BaseDirectory, "Foxwarm.CliNode.dll"), "--host", (string)pairing["baseUrl"]!,
                "--id", "external", "--token", (string)pairing["pairingToken"]!, "--credentials-file", Path.Combine(work, "credential.json"), "--no-local-trigger" })
                start.ArgumentList.Add(arg);
            using var cli = Process.Start(start)!;
            try
            {
                using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(30));
                string? id = null;
                while (id is null)
                {
                    Assert.False(cli.HasExited, "The CLI exited before pairing.");
                    var pending = await client.GetFromJsonAsync<JsonObject>("api/nodes/onboarding/pending", bound.Token);
                    id = (string?)pending!["items"]!.AsArray().SingleOrDefault(p => (string?)p?["requestedName"] == "external")?["id"];
                    if (id is null) await Task.Delay(50, bound.Token);
                }
                using var approved = await client.PostAsJsonAsync("api/nodes/onboarding/approve", new { pendingId = id }, bound.Token);
                approved.EnsureSuccessStatusCode();
                var sessions = ((MainHostRuntime)replica.Runtimes.Single()).Host.Sessions;
                await WaitUntilAsync(() => sessions.Nodes.Online("external"), TimeSpan.FromSeconds(15), "the approved CLI authenticates");
                var owner = await sessions.CreateNamedAsync("main", "node-check", null, null);
                await sessions.SelectNodeAsync(owner, "external");
                var result = await sessions.Nodes.ExecuteAsync("external", "exec", new() { ["command"] = "echo paired > proof.txt" },
                    owner.Id, owner.Agent, "external", work, false, bound.Token, owner);
                Assert.True(File.Exists(Path.Combine(work, "proof.txt")), result?.ToJsonString());
                Assert.Equal("paired", (await File.ReadAllTextAsync(Path.Combine(work, "proof.txt"))).Trim());
            }
            finally
            {
                if (!cli.HasExited) cli.Kill(entireProcessTree: true);
                await cli.WaitForExitAsync();
            }
        }
        finally
        {
            replica.Stop.Cancel();
            Assert.Equal(HostedExit.Stopped, await replica.Run.WaitAsync(TimeSpan.FromSeconds(60)));
        }
    }
}
