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
    public async Task An_unrepresentable_runtime_argument_fails_only_its_own_call()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        var path = Path.Combine(f.Main.Manager.AgentDirectory("main"), "number.txt");
        await f.RunAsync("input", async peer =>
        {
            var id = ContextName(peer);
            var (_, mcp) = await peer.OpenAsync(id, "0.115.1");
            var prompt = await peer.NextAsync("session/prompt");
            await peer.ClaudeInitAsync(id);
            var bad = WriteCall(path, "bad");
            bad["number"] = JsonNode.Parse("25984997032579563.0");
            var error = await InboundMcpFixture.CallAsync(mcp, "ctl", bad);
            Assert.True(error["isError"]!.GetValue<bool>());
            Assert.Contains("Invalid tool arguments JSON", error.ToJsonString());
            Assert.False(File.Exists(path));
            await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(path, "ok"));
            await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
        });
        Assert.Null(f.Failure);
        Assert.Equal("ok", await File.ReadAllTextAsync(path));
    }

    [Fact]
    public async Task Input_queued_mid_turn_reaches_the_next_tool_result()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        var path = Path.Combine(f.Main.Manager.AgentDirectory("main"), "steered.txt");
        JsonObject? plain = null;
        JsonObject? steered = null;
        await f.RunAsync(
            "input",
            async peer =>
            {
                var id = ContextName(peer);
                var (_, mcp) = await peer.OpenAsync(id, "0.115.1");
                var prompt = await peer.NextAsync("session/prompt");
                await peer.ClaudeInitAsync(id);
                plain = await InboundMcpFixture.CallAsync(
                    mcp,
                    "ctl",
                    WriteCall(path + ".plain", "plain")
                );
                await f.Owner.Registry.Ingress.EnqueueAsync(
                    f.Owner.Id,
                    QueueItem.UserText("steer now")
                );
                steered = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(path, "yes"));
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        // Claude Code would show structuredContent in place of the text, so no result has it.
        Assert.Null(plain!["structuredContent"]);
        var text = Assert.Single(plain["content"]!.AsArray())!["text"]!.GetValue<string>();
        Assert.False(text.StartsWith('{'), text);
        Assert.Null(steered!["structuredContent"]);
        Assert.Equal("steer now", steered["content"]!.AsArray()[^1]!["text"]!.GetValue<string>());
        Assert.Empty(f.Owner.Entry.Snapshot().Queue);
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
    }

    [Fact]
    public async Task Input_past_the_bridge_result_limit_waits_and_the_prefix_that_fits_arrives()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        var path = Path.Combine(f.Main.Manager.AgentDirectory("main"), "steered.txt");
        // Three inputs of 5.5 MiB: two fit the bridge's 16 MiB result limit, the third doesn't.
        var body = new string('x', 5 * 1024 * 1024 + 512 * 1024);
        JsonObject? result = null;
        string[] left = [];
        string? next = null;
        await f.RunAsync(
            "input",
            async peer =>
            {
                var id = ContextName(peer);
                var (_, mcp) = await peer.OpenAsync(id, "0.115.1");
                var prompt = await peer.NextAsync("session/prompt");
                await peer.ClaudeInitAsync(id);
                foreach (var marker in new[] { "A", "B", "C" })
                    await f.Owner.Registry.Ingress.EnqueueAsync(
                        f.Owner.Id,
                        QueueItem.UserText(marker + body)
                    );
                result = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(path, "yes"));
                left =
                [
                    .. f
                        .Owner.Entry.Snapshot()
                        .Queue.Select(item =>
                            SessionWait.Text(item.Parts?[0]?["text"])?[..1] ?? ""
                        ),
                ];
                // The queued rest opens the next turn, which resumes this context.
                var transcript = ClaudeProfile.TranscriptPath(
                    f.Checkpoint["cwd"]!.GetValue<string>(),
                    id
                );
                Directory.CreateDirectory(Path.GetDirectoryName(transcript)!);
                await File.WriteAllTextAsync(transcript, "{}\n");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            },
            async peer =>
            {
                var id = ContextName(peer);
                await peer.OpenAsync(id, "0.115.1");
                var prompt = await peer.NextAsync("session/prompt");
                await peer.ClaudeInitAsync(id);
                next = prompt["params"]!["prompt"]!.ToJsonString();
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.NotEqual(true, result!["isError"]?.GetValue<bool>());
        Assert.Equal(
            ["A", "B"],
            result["content"]!
                .AsArray()
                .Skip(1)
                .Select(block => block!["text"]!.GetValue<string>()[..1])
        );
        Assert.Equal(["C"], left);
        Assert.Contains("\"C" + body[..16], next);
    }

    [Fact]
    public void Text_only_results_keep_a_structured_value_their_blocks_do_not_carry()
    {
        static JsonObject Row(JsonNode response) =>
            new()
            {
                ["role"] = "tool",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["functionResponse"] = new JsonObject
                        {
                            ["name"] = "ctl",
                            ["response"] = response,
                        },
                    }
                ),
            };
        // A Foxwarm value: its formatted text is already the text block.
        var value = RuntimeMcpService.ToolResult(
            Row(new JsonObject { ["output"] = "done", ["bytes"] = 4 }),
            textOnly: true
        );
        Assert.Null(value["structuredContent"]);
        Assert.Equal(
            ["output: done\nbytes: 4"],
            value["content"]!.AsArray().Select(block => block!["text"]!.GetValue<string>())
        );
        Assert.NotNull(
            RuntimeMcpService.ToolResult(
                Row(new JsonObject { ["output"] = "done", ["bytes"] = 4 })
            )["structuredContent"]
        );
        // An MCP server's result whose blocks don't repeat its structured value.
        var passed = RuntimeMcpService.ToolResult(
            Row(
                new JsonObject
                {
                    ["content"] = new JsonArray(
                        new JsonObject { ["type"] = "text", ["text"] = "summary" }
                    ),
                    ["structuredContent"] = new JsonObject { ["count"] = 2 },
                }
            ),
            textOnly: true
        );
        Assert.Null(passed["structuredContent"]);
        Assert.Equal(
            ["summary", "count: 2"],
            passed["content"]!.AsArray().Select(block => block!["text"]!.GetValue<string>())
        );
    }
}
