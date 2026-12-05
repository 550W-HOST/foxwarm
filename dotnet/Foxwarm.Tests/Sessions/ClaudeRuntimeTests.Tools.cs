using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class ClaudeRuntimeTests
{
    [Fact]
    public async Task Policy_changes_recheck_the_exact_Agent_at_every_effect_and_bound_identity_cannot_be_overridden()
    {
        await using var f = await ClaudeRuntimeFixture.CreateAsync(
            new JsonObject { ["hold"] = true }
        );
        var running = f.RunAsync();
        await f.ReadyAsync();
        var input = f.Lines("inputs.jsonl")[0];
        var token = input["token"]!.GetValue<string>();
        using var client = new System.Net.Http.HttpClient();
        var transport = new ModelContextProtocol.Client.HttpClientTransport(
            new ModelContextProtocol.Client.HttpClientTransportOptions
            {
                Endpoint = f.Main.Manager.RuntimeMcpEndpoint!,
                TransportMode = ModelContextProtocol.Client.HttpTransportMode.StreamableHttp,
                AdditionalHeaders = new Dictionary<string, string> { ["Authorization"] = token },
                EnableStandaloneGetStream = false,
            }
        );
        await using var sdk = await ModelContextProtocol.Client.McpClient.CreateAsync(transport);
        await f.Main.Manager.SetAgentRulesAsync(
            "main",
            new JsonArray(new JsonObject { ["tool"] = "write", ["action"] = "deny" })
        );
        var path = Path.Combine(f.Main.Manager.AgentDirectory("main"), "denied.txt");
        var denied = await InboundMcpFixture.CallAsync(
            sdk,
            "ctl",
            CtlTestArgs.Unified(
                new JsonObject
                {
                    ["toolId"] = "node:master/write",
                    ["args"] = new JsonObject { ["filePath"] = path, ["content"] = "no" },
                }
            )
        );
        Assert.True(denied["isError"]!.GetValue<bool>());
        Assert.Contains("tool_authorization_denied", denied.ToJsonString());
        Assert.False(File.Exists(path));
        var impersonation = await InboundMcpFixture.CallAsync(
            sdk,
            "ctl",
            CtlTestArgs.Unified(
                new JsonObject
                {
                    ["sessionId"] = "target",
                    ["agentName"] = "other",
                    ["toolId"] = "builtin:write_memory",
                    ["args"] = new JsonObject { ["filePath"] = "no.md", ["content"] = "no" },
                }
            )
        );
        Assert.True(impersonation["isError"]!.GetValue<bool>());
        Assert.False(
            File.Exists(Path.Combine(f.Main.Manager.AgentDirectory("main"), "memory", "no.md"))
        );
        await f.Main.Manager.SetAgentRulesAsync("main", []);
        await new SessionRuntime(f.Main.Manager).StopAsync(f.Owner.Id);
        await running;
        await AssertRevokedAsync(f, token);
    }
}
