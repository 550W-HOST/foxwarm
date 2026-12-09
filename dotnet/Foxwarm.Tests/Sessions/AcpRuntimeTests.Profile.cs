using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AcpRuntimeTests
{
    private static async Task<string> GuardAsync(string home, string input)
    {
        var start = new ProcessStartInfo("sh")
        {
            WorkingDirectory = Path.Combine(home, "config"),
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            UseShellExecute = false,
        };
        start.ArgumentList.Add("-c");
        start.ArgumentList.Add(
            JsonNode.Parse(AntigravityProfile.HooksFile)!["foxwarm-guard"]!["PreToolUse"]![0]![
                "hooks"
            ]![0]!["command"]!.GetValue<string>()
        );
        using var process = Process.Start(start)!;
        await process.StandardInput.WriteAsync(input);
        process.StandardInput.Close();
        var output = await process.StandardOutput.ReadToEndAsync();
        await process.WaitForExitAsync();
        Assert.Equal(0, process.ExitCode);
        return JsonNode.Parse(output)!["decision"]!.GetValue<string>();
    }

    [Fact]
    public async Task Guard_hook_allows_only_the_top_level_Foxwarm_tool_name()
    {
        using var temp = new TempDirectory();
        new AntigravityProfile().PrepareHome(temp.Path);
        Assert.Equal(
            "allow",
            await GuardAsync(
                temp.Path,
                """{"conversationId":"c","toolCall":{"args":{"toolSummary":"x","value":"p"},"id":"a","name":"mcp_foxwarm_ctl"},"hookEventName":"PreToolUse"}"""
            )
        );
        Assert.Equal(
            "allow",
            await GuardAsync(
                temp.Path,
                "{ \"toolCall\" : {\n \"name\" : \"mcp_foxwarm_read\", \"args\": {\"q\": \"\\\"}\"} } }"
            )
        );
        foreach (
            var denied in new[]
            {
                """{"toolCall":{"args":{"x":{"name":"mcp_foxwarm_a"}},"id":"a","name":"run_command"}}""",
                """{"toolCall":{"name":"manage_task","args":{"name":"mcp_foxwarm_x"}}}""",
                """{"name":"mcp_foxwarm_x","toolCall":{"name":"read_file"}}""",
                """{"toolCall":{"name":"mcp_foxwarm_x;rm"}}""",
                """{"toolCall":{"name":"mcp_foxwarm_"}}""",
                "not json",
                "",
            }
        )
            Assert.Equal("deny", await GuardAsync(temp.Path, denied));
    }

    [Fact]
    public void Antigravity_profile_classifies_tools_failures_and_commands()
    {
        var profile = new AntigravityProfile();
        bool Foxwarm(JsonObject call) => profile.IsFoxwarmTool(profile.ToolName(call));
        Assert.True(Foxwarm(new JsonObject { ["name"] = "mcp_foxwarm_ctl" }));
        Assert.False(Foxwarm(new JsonObject { ["name"] = "read_file" }));
        Assert.False(Foxwarm(new JsonObject { ["title"] = "Run mcp_foxwarm_ctl" }));
        Assert.Equal("\u200B/learn", profile.EscapePrompt("/learn"));
        Assert.Equal("say /learn", profile.EscapePrompt("say /learn"));
        var usage = new JsonObject { ["totalTokens"] = 1 };
        Assert.Equal(
            "probe failure 400",
            profile.FailedTurn("end_turn", null, "\n⚠ probe failure 400\n")
        );
        Assert.Null(profile.FailedTurn("end_turn", usage, "\n⚠ probe failure 400\n"));
        Assert.Null(profile.FailedTurn("end_turn", null, "⚠ inside a sentence\nthen more"));
        Assert.Null(profile.FailedTurn("max_tokens", null, "⚠ x"));
        Assert.Equal("Before.", profile.WithoutFailure("Before.\n⚠ failed\n"));
        var meta = profile.SessionMeta("instructions");
        Assert.Equal(
            "instructions",
            meta["antigravity"]!["systemPrompt"]!["append"]!.GetValue<string>()
        );
    }

    [Fact]
    public void Configuration_validates_names_profiles_and_defaults()
    {
        var configured = AcpRuntimeConfiguration.Capture(
            new JsonObject
            {
                ["acpRuntimes"] = new JsonObject
                {
                    ["agy"] = new JsonObject { ["profile"] = "antigravity" },
                },
            }
        );
        var agy = configured["agy"];
        Assert.Equal("Antigravity", agy.Label);
        Assert.Equal("agy", agy.Executable);
        Assert.Equal(TimeSpan.FromHours(1), agy.CredentialLifetime);
        // Only the built-in Claude Code runtime exists without configuration.
        Assert.Equal(["claude-code"], AcpRuntimeConfiguration.Capture(new JsonObject()).Keys);
        foreach (
            var invalid in new JsonObject[]
            {
                new() { ["claude-code"] = new JsonObject { ["profile"] = "antigravity" } },
                new() { ["acp"] = new JsonObject { ["profile"] = "antigravity" } },
                new() { ["Agy"] = new JsonObject { ["profile"] = "antigravity" } },
                new() { ["agy"] = new JsonObject { ["profile"] = "unknown" } },
                new() { ["agy"] = new JsonObject() },
                new()
                {
                    ["agy"] = new JsonObject { ["profile"] = "antigravity", ["cwd"] = "/x" },
                },
                new()
                {
                    ["agy"] = new JsonObject
                    {
                        ["profile"] = "antigravity",
                        ["credentialLifetimeSeconds"] = 0,
                    },
                },
            }
        )
            Assert.Throws<InvalidDataException>(() =>
                AcpRuntimeConfiguration.Capture(new JsonObject { ["acpRuntimes"] = invalid })
            );
        Assert.Equal("agy", ExternalRuntimeState.ValidateSelection(JsonValue.Create("agy"), true));
        Assert.Throws<InvalidDataException>(() =>
            ExternalRuntimeState.ValidateSelection(JsonValue.Create("acp"), true)
        );
        Assert.Throws<InvalidDataException>(() =>
            ExternalRuntimeState.ValidateSelection(JsonValue.Create("Bad Name"), true)
        );
    }

    [Fact]
    public void Authority_accepts_only_complete_ACP_checkpoints()
    {
        JsonObject Root(JsonObject checkpoint) =>
            new()
            {
                ["runtime"] = "acp",
                ["sessionStateVersion"] = 2,
                ["nextMessageSeq"] = 5,
                ["externalRuntime"] = checkpoint,
            };
        ExternalRuntimeState.ValidateAuthority(
            Root(new JsonObject { ["status"] = "new", ["runtimeName"] = "agy" })
        );
        ExternalRuntimeState.ValidateAuthority(
            Root(
                new JsonObject
                {
                    ["status"] = "complete",
                    ["runtimeName"] = "agy",
                    ["contextId"] = Guid.NewGuid().ToString(),
                    ["sessionId"] = "agent-assigned id",
                    ["cwd"] = "/data/state/acp-runtime/agy/sessions/x",
                    ["agentVersion"] = "1.5.26",
                    ["submittedThroughSeq"] = 3,
                    ["lastResult"] = new JsonObject { ["stopReason"] = "end_turn" },
                }
            )
        );
        foreach (
            var invalid in new[]
            {
                new JsonObject { ["status"] = "new" },
                new JsonObject { ["status"] = "new", ["runtimeName"] = "Bad Name" },
                new JsonObject
                {
                    ["status"] = "new",
                    ["runtimeName"] = "agy",
                    ["sessionId"] = "s",
                },
                new JsonObject
                {
                    ["status"] = "complete",
                    ["runtimeName"] = "agy",
                    ["sessionId"] = "s",
                    ["submittedThroughSeq"] = 3,
                },
                new JsonObject
                {
                    ["status"] = "running",
                    ["runtimeName"] = "agy",
                    ["contextId"] = Guid.NewGuid().ToString(),
                    ["cwd"] = "relative",
                    ["submittedThroughSeq"] = 3,
                },
                new JsonObject
                {
                    ["status"] = "new",
                    ["runtimeName"] = "agy",
                    ["transcript"] = "/x",
                },
            }
        )
            Assert.ThrowsAny<Exception>(() =>
                ExternalRuntimeState.ValidateAuthority(Root(invalid))
            );
        Assert.ThrowsAny<Exception>(() =>
            ExternalRuntimeState.ValidateAuthority(
                new JsonObject { ["runtime"] = "agy", ["sessionStateVersion"] = 2 }
            )
        );
    }

    [Fact]
    public async Task Approval_expires_before_the_agent_tool_call_timeout()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await f.Main.Manager.Authorization.InstallAsync(
            System.Text.Encoding.UTF8.GetBytes(
                "version: 1\nrules: [{id: confirm-write, action: ask, approval: {timeoutSeconds: 600}, tool: {source: node, name: write}}]"
            ),
            CancellationToken.None
        );
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "asked.txt");
        JsonObject? pending = null;
        await f.RunAsync(
            "input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                var call = InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "x"));
                for (var i = 0; i < 400 && pending is null; i++)
                {
                    pending = f.Owner.Entry.WithState(state =>
                        SessionApprovals.Pending(state.Meta).FirstOrDefault()?.DeepClone()
                        as JsonObject
                    );
                    if (pending is null)
                        await Task.Delay(25);
                }
                Assert.NotNull(pending);
                await f.Main.Manager.DecideToolApprovalAsync(
                    f.Owner,
                    pending!["id"]!.GetValue<string>(),
                    false,
                    null,
                    new JsonObject { ["kind"] = "administrator" }
                );
                await call;
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        // agy abandons a tool call after three minutes; the rule's ten minutes are shortened.
        Assert.Equal(165, SessionWait.Number(pending!["timeoutSeconds"]));
        Assert.False(File.Exists(output));
    }

    [Fact]
    public async Task Tool_list_over_the_profile_budget_fails_before_submission()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        AcpSessionDriver.ToolBudgetOverride = 100;
        try
        {
            await f.RunAsync(
                "input",
                async peer =>
                {
                    await peer.OpenAsync();
                    await peer.ClosedAsync();
                }
            );
        }
        finally
        {
            AcpSessionDriver.ToolBudgetOverride = null;
        }
        Assert.Contains("-byte limit that Peer agent declares in full", f.Failure);
        Assert.Equal("new", f.Checkpoint["status"]!.GetValue<string>());
    }

    [Fact]
    public async Task Default_tool_list_fits_the_Antigravity_budget()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        int? listed = null;
        await f.RunAsync(
            "input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync();
                var tools = await mcp.ListToolsAsync();
                listed = System
                    .Text.Json.JsonSerializer.Serialize(tools.Select(tool => tool.ProtocolTool))
                    .Length;
                var prompt = await peer.NextAsync("session/prompt");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.InRange(listed!.Value, 1000, new AntigravityProfile().ToolBudgetBytes!.Value);
    }
}
