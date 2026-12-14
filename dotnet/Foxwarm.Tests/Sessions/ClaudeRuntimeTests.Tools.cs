using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class ClaudeRuntimeTests
{
    [Fact]
    public async Task Policy_changes_recheck_the_exact_Agent_at_every_effect_and_bound_identity_cannot_be_overridden()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        var path = Path.Combine(f.Main.Manager.AgentDirectory("main"), "denied.txt");
        JsonObject? denied = null;
        JsonObject? impersonation = null;
        string? bearer = null;
        await f.RunAsync(
            "input",
            async peer =>
            {
                var id = ContextName(peer);
                var (session, mcp) = await peer.OpenAsync(id, "0.115.1");
                bearer = session["params"]!["mcpServers"]![0]!["headers"]![0]![
                    "value"
                ]!.GetValue<string>();
                var prompt = await peer.NextAsync("session/prompt");
                await peer.ClaudeInitAsync(id);
                await f.Main.Manager.SetAgentRulesAsync(
                    "main",
                    new JsonArray(new JsonObject { ["tool"] = "write", ["action"] = "deny" })
                );
                denied = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(path, "no"));
                impersonation = await InboundMcpFixture.CallAsync(
                    mcp,
                    "ctl",
                    CtlTestArgs.Unified(
                        new JsonObject
                        {
                            ["sessionId"] = "target",
                            ["agentName"] = "other",
                            ["toolId"] = "builtin:write_memory",
                            ["args"] = new JsonObject
                            {
                                ["filePath"] = "no.md",
                                ["content"] = "no",
                            },
                        }
                    )
                );
                await f.Main.Manager.SetAgentRulesAsync("main", []);
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.True(denied!["isError"]!.GetValue<bool>());
        Assert.Contains("tool_authorization_denied", denied.ToJsonString());
        Assert.False(File.Exists(path));
        Assert.True(impersonation!["isError"]!.GetValue<bool>());
        Assert.False(
            File.Exists(Path.Combine(f.Main.Manager.AgentDirectory("main"), "memory", "no.md"))
        );
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
        await AssertRevokedAsync(f, bearer!);
    }

    [Fact]
    public async Task Input_queued_mid_turn_reaches_the_next_tool_result()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        var path = Path.Combine(f.Main.Manager.AgentDirectory("main"), "steered.txt");
        JsonObject? steered = null;
        await f.RunAsync(
            "input",
            async peer =>
            {
                var id = ContextName(peer);
                var (_, mcp) = await peer.OpenAsync(id, "0.115.1");
                var prompt = await peer.NextAsync("session/prompt");
                await peer.ClaudeInitAsync(id);
                await f.Owner.Registry.Ingress.EnqueueAsync(
                    f.Owner.Id,
                    QueueItem.UserText("steer now")
                );
                steered = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(path, "yes"));
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Equal("steer now", steered!["content"]!.AsArray()[^1]!["text"]!.GetValue<string>());
        Assert.Empty(f.Owner.Entry.Snapshot().Queue);
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
    }
}
