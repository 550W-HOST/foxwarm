using System.Diagnostics;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Storage;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.Tests.Models;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedStartupTests(Xunit.Abstractions.ITestOutputHelper testOutput)
{
    [Fact]
    public async Task Editor_bridge_owns_stdio_without_master_and_observes_the_tenant_budget()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var temp = new TempDirectory();
        var files = HostedFiles.Create(temp.Path);
        var key = Path.Combine(temp.Path, "model-key");
        await File.WriteAllTextAsync(key, "platform-fixture-key");
        await db.ExecuteOwnerAsync("INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'localhost','custom' FROM tenants WHERE name='" + PostgresServer.Tenant + "'");
        var clock = new BudgetClock(DateTimeOffset.UtcNow);
        await using var upstream = new ScriptedResponsesSequenceServer(2, async (index, stream, _) =>
        {
            const string answer = """
                data: {"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":1},"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"paid reply"}]}]}}
                """;
            await LoopbackResponsesServer.WriteResponseAsync(stream, 200, "text/event-stream", Encoding.UTF8.GetBytes(answer + "\n\n"));
        });
        var extra = $$"""
            egress: {allow: {hosted: [127.0.0.1]} }
            platformModels:
              defaultWeeklyBudgetUsd: 0.01
              default: shared/chat
              providers:
                shared:
                  providerType: openai-responses
                  apiKeyFile: {{key}}
                  baseUrl: {{upstream.BaseUri}}
                  models:
                    - {id: chat, pricing: {cached: 1, input: 200, output: 3, cacheWrite: 3, cacheWrite12h: 6} }
            """;
        IStorageContext? storage = null;
        var replica = await StartHostedAsync(db, files, s => storage = s, deploymentExtra: extra, clock: clock);
        try
        {
            await replica.Activation.WaitAsync(TimeSpan.FromSeconds(60));
            var sessions = ((MainHostRuntime)replica.Runtimes.Single()).Host.Sessions;
            Assert.False(sessions.Capabilities.MasterNode);
            Assert.False(sessions.Capabilities.StdioMcp);
            var origin = $"http://localhost:{replica.PublicPort}";
            using var client = new HttpClient(new HttpClientHandler { UseProxy = false }) { BaseAddress = new Uri(origin) };
            client.DefaultRequestHeaders.Authorization = new("Bearer", storage!.Credentials.Read(InstanceCredentialName.HttpToken));
            (await client.PostAsJsonAsync("api/setup/config", new { yaml = "sessionAutoTitle: false" })).EnsureSuccessStatusCode();
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(60));
            var ct = cts.Token;
            var work = Directory.CreateDirectory(Path.Combine(temp.Path, "editor")).FullName;
            Process Cli(params string[] args)
            {
                var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet")
                {
                    WorkingDirectory = work, RedirectStandardOutput = true, RedirectStandardInput = true, UseShellExecute = false,
                };
                foreach (var name in start.Environment.Keys.Where(k => k.StartsWith("FOXWARM_")).ToArray()) start.Environment.Remove(name);
                start.Environment["XDG_DATA_HOME"] = start.Environment["LOCALAPPDATA"] = work;
                start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "Foxwarm.CliNode.dll"));
                start.ArgumentList.Add("acp");
                foreach (var arg in args) start.ArgumentList.Add(arg);
                return Process.Start(start)!;
            }
            using (var pairing = Cli("pair", "--url", origin))
            {
                try
                {
                    string? request = null;
                    while (request is null)
                    {
                        Assert.False(pairing.HasExited);
                        var state = await client.GetFromJsonAsync<JsonObject>("api/acp/editors", ct);
                        request = (string?)state!["pending"]!.AsArray().SingleOrDefault()?["id"];
                        if (request is null) await Task.Delay(50, ct);
                    }
                    using var accepted = await client.PostAsJsonAsync("api/acp/editors", new { action = "approve", id = request, agents = new[] { "main" } }, ct);
                    accepted.EnsureSuccessStatusCode();
                    await pairing.WaitForExitAsync(ct);
                    Assert.Equal(0, pairing.ExitCode);
                }
                finally { if (!pairing.HasExited) pairing.Kill(entireProcessTree: true); }
            }
            using var bridge = Cli("--agent", "main");
            try
            {
                var seq = 0;
                var chunks = 0;
                async Task<JsonObject> Request(string method, object args)
                {
                    var id = ++seq;
                    await bridge.StandardInput.WriteLineAsync(System.Text.Json.JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method, @params = args }));
                    while (await bridge.StandardOutput.ReadLineAsync(ct) is { } line)
                    {
                        var frame = JsonNode.Parse(line)!.AsObject();
                        if ((string?)frame["params"]?["update"]?["sessionUpdate"] == "agent_message_chunk") chunks++;
                        if ((int?)frame["id"] == id) return frame;
                    }
                    throw new EndOfStreamException();
                }
                await Request("initialize", new { protocolVersion = 1, clientCapabilities = new { } });
                const string peer = """
                    const fs=require('node:fs');fs.appendFileSync('peer.log',process.ppid+'\n');
                    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
                      const {id,method}=JSON.parse(line);if(!id)return;
                      const result=method==='initialize'?{protocolVersion:'2025-06-18',capabilities:{tools:{}}}:{tools:[]};
                      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
                    });
                    """;
                var created = await Request("session/new", new
                {
                    cwd = work, mcpServers = new[] { new { name = "local", command = "node", args = new[] { "-e", peer }, env = Array.Empty<object>() } },
                });
                var sessionId = (string)created["result"]!["sessionId"]!;
                var peerOwner = int.Parse(Assert.Single(await File.ReadAllLinesAsync(Path.Combine(work, "peer.log"), ct)));
                Assert.NotEqual(Environment.ProcessId, peerOwner);
                using var project = Process.GetProcessById(peerOwner);
                Assert.False(project.HasExited);
                if (OperatingSystem.IsLinux())
                {
                    var status = await File.ReadAllLinesAsync($"/proc/{peerOwner}/status", ct);
                    Assert.Equal(bridge.Id, int.Parse(status.Single(line => line.StartsWith("PPid:"))[5..]));
                }
                Task<JsonObject> Prompt(string text) => Request("session/prompt", new { sessionId, prompt = new[] { new { type = "text", text } } });
                Assert.Equal("end_turn", (string?)(await Prompt("first"))["result"]?["stopReason"]);
                var budget = await client.GetFromJsonAsync<JsonObject>("api/platform-usage", ct);
                Assert.True((decimal)budget!["spentUsd"]! > 0.01m);
                var exhausted = await Prompt("over budget");
                Assert.Equal(-32004, (int?)exhausted["error"]?["code"]);
                Assert.Equal(1, upstream.RequestCount);
                clock.AdvanceWeek();
                Assert.Equal("end_turn", (string?)(await Prompt("next week"))["result"]?["stopReason"]);
                Assert.Equal(2, upstream.RequestCount);
                var empty = await Request("session/new", new { cwd = work, mcpServers = Array.Empty<object>() });
                var replayId = (string)empty["result"]!["sessionId"]!;
                var binding = sessions.AcpProjects.Values.Single(p => p.Binding.PublicId == replayId).Binding;
                var row = sessions.Catalog.AcpRows("main", binding.GrantId, work, replayId, null).Single();
                var owner = sessions.Find((string)row["id"]!)!;
                async Task<int> MeasureReplay(int add, int expected)
                {
                    var parts = new JsonArray(Enumerable.Range(0, add).Select(i => new JsonObject { ["text"] = $"chunk {i}" }).ToArray());
                    await owner.Entry.SaveLane.CommitCanonicalAppendAsync(state => LocalSessionTurnHost.PrepareCanonicalAppend(
                        state, [new JsonObject { ["role"] = "model", ["parts"] = parts }], [], true, false,
                        () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
                    // Each physical TenantDb transaction begins with exactly one tenant setup batch.
                    var transactions = 0;
                    using var listener = new ActivityListener
                    {
                        ShouldListenTo = source => source.Name == "Npgsql",
                        Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllData,
                        ActivityStopped = activity =>
                        {
                            if (activity.Tags.Any(tag => tag.Value?.Contains("set_config('foxwarm.tenant'") == true))
                                Interlocked.Increment(ref transactions);
                        },
                    };
                    ActivitySource.AddActivityListener(listener);
                    chunks = 0;
                    var loaded = await Request("session/load", new { sessionId = replayId, cwd = work, mcpServers = Array.Empty<object>() });
                    Assert.Null(loaded["error"]);
                    Assert.Equal(expected, chunks);
                    Assert.True(transactions > 0);
                    return transactions;
                }
                var shortReplay = await MeasureReplay(50, 50);
                var longReplay = await MeasureReplay(200, 250);
                testOutput.WriteLine($"Tenant transactions per replay: 50 frames = {shortReplay}, 250 frames = {longReplay}");
                Assert.InRange(longReplay, shortReplay - 5, shortReplay + 5);
                if (OperatingSystem.IsLinux())
                {
                    var exec = await sessions.ToolRegistry.ResolveAsync("exec", new JsonObject
                    {
                        ["command"] = "sleep 60", ["summary"] = "Wait for disconnect", ["timeout"] = 1,
                    }, binding.NodeId, ct, owner);
                    var executor = new SessionToolExecutor(new WorkspaceTools(work), owner, sessions, sessions.ToolRegistry);
                    var background = await exec.Project!.ExecuteAsync(exec, executor, ct);
                    Assert.True((bool)background!["background"]!);
                    Assert.Equal(0, sessions.Admission!.NodeExecs.InUse);
                }
                bridge.StandardInput.Close();
                await bridge.WaitForExitAsync(ct);
                await project.WaitForExitAsync(ct);
            }
            finally { if (!bridge.HasExited) bridge.Kill(entireProcessTree: true); }
        }
        finally
        {
            replica.Stop.Cancel();
            Assert.Equal(HostedExit.Stopped, await replica.Run.WaitAsync(TimeSpan.FromSeconds(60)));
        }
    }
}
