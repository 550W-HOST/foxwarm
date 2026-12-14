using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// The built-in `claude-code` runtime: the ACP driver with the Claude profile, played through the
// ACP relay. Every test of this class shares the process-wide Claude Code configuration
// directory that AcpRuntimeFixture sets, so the class must stay one collection.
public sealed partial class ClaudeRuntimeTests
{
    private static JsonObject WriteCall(string path, string content) =>
        CtlTestArgs.Unified(
            new JsonObject
            {
                ["toolId"] = "node:master/write",
                ["args"] = new JsonObject { ["filePath"] = path, ["content"] = content },
            }
        );

    private static JsonObject ClaudeToolCall(string id, string status, bool update = false) =>
        new()
        {
            ["_meta"] = new JsonObject
            {
                ["claudeCode"] = new JsonObject { ["toolName"] = "mcp__foxwarm__ctl" },
            },
            ["sessionUpdate"] = update ? "tool_call_update" : "tool_call",
            ["toolCallId"] = id,
            ["title"] = "foxwarm: ctl",
            ["kind"] = "other",
            ["status"] = status,
        };

    // The adapter assigns its session ID; a migrated context uses its directory name, which this
    // peer copies so the context has the migrated shape.
    private static string ContextName(AcpPeerConnection peer) =>
        Path.GetFileName(peer.Header["cwd"]!.GetValue<string>());

    [Fact]
    public async Task Run_commits_one_effect_through_the_adapter_and_resumes_its_transcript()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        AcpPeerConnection? first = null;
        JsonObject? firstSession = null;
        JsonObject? firstPrompt = null;
        await f.RunAsync(
            "/compact first input",
            async peer =>
            {
                first = peer;
                var (session, mcp) = await peer.OpenAsync(ContextName(peer), "0.115.1");
                firstSession = session;
                var id = ContextName(peer);
                firstPrompt = await peer.NextAsync("session/prompt");
                await peer.ClaudeInitAsync(id);
                await peer.ChunkAsync(id, "Thinking", thought: true);
                await peer.UpdateAsync(id, ClaudeToolCall("toolu_1", "pending"));
                // The call travels over HTTP and may reach Foxwarm before the driver has read
                // the init report above; it waits for that report instead of being refused.
                var result = await InboundMcpFixture.CallAsync(
                    mcp,
                    "ctl",
                    WriteCall(output, "one effect")
                );
                Assert.NotEqual(true, result["isError"]?.GetValue<bool>());
                await peer.UpdateAsync(id, ClaudeToolCall("toolu_1", "completed", update: true));
                await peer.UpdateAsync(
                    id,
                    new JsonObject
                    {
                        ["sessionUpdate"] = "agent_message_chunk",
                        ["content"] = new JsonObject
                        {
                            ["type"] = "text",
                            ["text"] = "> **Notice:** adapter notice",
                        },
                        ["_meta"] = new JsonObject
                        {
                            ["claudeCode"] = new JsonObject { ["kind"] = "informational" },
                        },
                    }
                );
                await peer.MessageAsync(id, "Hello 🦊", "msg_01");
                await peer.UpdateAsync(
                    id,
                    new JsonObject
                    {
                        ["sessionUpdate"] = "usage_update",
                        ["used"] = 2079,
                        ["size"] = 1000000,
                        ["cost"] = new JsonObject { ["amount"] = 0.25, ["currency"] = "USD" },
                        ["_meta"] = new JsonObject { ["_claude/model"] = "claude-reported-model" },
                    }
                );
                await peer.RespondAsync(firstPrompt, AcpPeerConnection.EndTurn());
                Assert.True(await peer.ClosedAsync());
            }
        );
        Assert.Null(f.Failure);
        Assert.Equal("one effect", await File.ReadAllTextAsync(output));

        // Launch: the adapter with no arguments, in the private directory, and never a CLI
        // replacement from the Main server's environment.
        Assert.Empty(first!.Arguments);
        Assert.Null(first.Header["claudeCodeExecutable"]);
        var checkpoint = f.Checkpoint;
        var contextId = checkpoint["contextId"]!.GetValue<string>();
        var cwd = Path.Combine(f.Main.Data, "state", "claude-runtime", contextId);
        Assert.Equal(cwd, checkpoint["cwd"]!.GetValue<string>());
        Assert.Equal(cwd, first.Header["cwd"]!.GetValue<string>());
        Assert.False(Directory.Exists(Path.Combine(f.Main.Data, "state", "acp-runtime")));

        // Context: the runtime's fixed options, per-request instructions and mode `default`.
        var parameters = firstSession!["params"]!.AsObject();
        Assert.Equal("session/new", firstSession["method"]!.GetValue<string>());
        Assert.Equal(
            """[{"configId":"mode","value":"default"}]""",
            parameters["configOptions"]!.ToJsonString()
        );
        var meta = parameters["_meta"]!.AsObject();
        Assert.False(meta["systemPrompt"]!["snapshot"]!.GetValue<bool>());
        var append = meta["systemPrompt"]!["append"]!.GetValue<string>();
        Assert.Contains("Owned runtime instruction.", append);
        Assert.Contains("Claude-only rule.", append);
        Assert.DoesNotContain("Peer-only rule.", append);
        var options = meta["claudeCode"]!["options"]!.AsObject();
        Assert.Empty(options["tools"]!.AsArray());
        Assert.Equal("""["user"]""", options["settingSources"]!.ToJsonString());
        Assert.True(options["strictMcpConfig"]!.GetValue<bool>());
        Assert.Equal("""["mcp__foxwarm__*"]""", options["allowedTools"]!.ToJsonString());
        Assert.True(options["settings"]!["disableAllHooks"]!.GetValue<bool>());
        Assert.Null(options["settings"]!["model"]);
        Assert.Null(options["model"]);
        Assert.True(options["extraArgs"]!.AsObject().ContainsKey("disable-slash-commands"));
        Assert.False(options["allowDangerouslySkipPermissions"]!.GetValue<bool>());
        Assert.Equal(
            ClaudeProfile.ToolTimeoutMs.ToString(),
            options["env"]!["MCP_TOOL_TIMEOUT"]!.GetValue<string>()
        );
        Assert.Equal(
            """[{"type":"system","subtype":"init"}]""",
            meta["claudeCode"]!["emitRawSDKMessages"]!.ToJsonString()
        );
        var bearer = parameters["mcpServers"]![0]!["headers"]![0]!["value"]!.GetValue<string>();
        await AssertRevokedAsync(f, bearer);
        Assert.Contains(
            firstPrompt!["params"]!["prompt"]!.AsArray(),
            block => block?["text"]?.GetValue<string>() == "\u200B/compact first input"
        );

        // Checkpoint: versions, the model init and usage reported, and the agent's cost.
        Assert.Equal("complete", checkpoint["status"]!.GetValue<string>());
        Assert.Equal("claude-code", checkpoint["runtimeName"]!.GetValue<string>());
        Assert.Equal(contextId, checkpoint["sessionId"]!.GetValue<string>());
        Assert.Equal("0.115.1", checkpoint["agentVersion"]!.GetValue<string>());
        Assert.Equal("2.1.337", checkpoint["cliVersion"]!.GetValue<string>());
        Assert.Equal("claude-reported-model", checkpoint["model"]!.GetValue<string>());
        Assert.Equal("none", checkpoint["authMethod"]!.GetValue<string>());
        Assert.Equal(0.25, checkpoint["lastResult"]!["cost"]!["amount"]!.GetValue<double>());
        var snapshot = f.Owner.Entry.Snapshot();
        Assert.Equal("acp", snapshot.AuthorityEnvelope["runtime"]!.GetValue<string>());
        var history = snapshot.History.Materialize();
        Assert.Contains(
            history,
            row => row["parts"]!.AsArray().Any(p => SessionWait.Text(p?["text"]) == "Hello 🦊")
        );
        Assert.DoesNotContain("adapter notice", JsonText(history));
        Assert.Single(history, row => row["role"]!.GetValue<string>() == "tool");
        var dto = f.Owner.BuildDto();
        Assert.Equal("acp", dto["runtime"]!.GetValue<string>());
        Assert.Equal("claude-code", dto["runtimeName"]!.GetValue<string>());
        Assert.Equal("claude-reported-model", dto["modelKey"]!.GetValue<string>());

        // Resume needs the transcript Claude Code keeps for the context.
        // Without it, the run fails before the agent starts.
        await f.RunUnstartedAsync("second input");
        Assert.Contains("transcript is unavailable", f.Failure);
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
        var transcript = ClaudeProfile.TranscriptPath(cwd, contextId);
        Assert.StartsWith(f.ClaudeConfig, transcript);
        Directory.CreateDirectory(Path.GetDirectoryName(transcript)!);
        await File.WriteAllTextAsync(transcript, "{}\n");
        JsonObject? resumed = null;
        JsonObject? secondPrompt = null;
        await f.RunAsync(
            null,
            async peer =>
            {
                (resumed, _) = await peer.OpenAsync(contextId, "0.115.1");
                secondPrompt = await peer.NextAsync("session/prompt");
                await peer.ClaudeInitAsync(contextId);
                await peer.MessageAsync(contextId, "Second answer", "msg_02");
                await peer.RespondAsync(secondPrompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
        Assert.Equal("session/resume", resumed!["method"]!.GetValue<string>());
        Assert.Equal(contextId, resumed["params"]!["sessionId"]!.GetValue<string>());
        Assert.NotNull(resumed["params"]!["configOptions"]);
        var input = secondPrompt!["params"]!["prompt"]!.ToJsonString();
        Assert.Contains("second input", input);
        Assert.DoesNotContain("first input", input);

        Assert.True((await f.Main.Manager.ClearAsync(f.Owner)).Cleared);
        Assert.Equal(
            """{"status":"new","runtimeName":"claude-code"}""",
            f.Checkpoint.ToJsonString()
        );
    }

    [Fact]
    public async Task Another_adapter_release_fails_before_the_context_and_keeps_the_input()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        JsonObject? next = null;
        await f.RunAsync(
            "kept input",
            async peer =>
            {
                await peer.RespondAsync(
                    await peer.NextAsync("initialize"),
                    AcpPeerConnection.Initialized("0.116.0")
                );
                Assert.True(await peer.ClosedAsync());
            }
        );
        Assert.Contains("adapter 0.116.0 isn't the release", f.Failure);
        Assert.Contains(
            "`npm install -g @agentclientprotocol/claude-agent-acp@0.115.1`",
            f.Failure
        );
        Assert.Equal("new", f.Checkpoint["status"]!.GetValue<string>());
        Assert.True(ExternalRuntimeState.CanContinue(f.Owner.Entry.Snapshot().AuthorityEnvelope));
        await f.RunAsync(
            null,
            async peer =>
            {
                var (_, _) = await peer.OpenAsync(ContextName(peer), "0.115.1");
                next = await peer.NextAsync("session/prompt");
                await peer.ClaudeInitAsync(ContextName(peer));
                await peer.RespondAsync(next, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
        Assert.Contains("kept input", next!["params"]!["prompt"]!.ToJsonString());
    }

    [Fact]
    public async Task Sign_in_required_names_the_adapter_login()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        await f.RunAsync(
            "input",
            async peer =>
            {
                await peer.RespondAsync(
                    await peer.NextAsync("initialize"),
                    AcpPeerConnection.Initialized("0.115.1")
                );
                await peer.ErrorAsync(
                    await peer.NextAsync("session/new"),
                    -32000,
                    "Authentication required"
                );
            }
        );
        Assert.Contains("Claude Code requires sign-in", f.Failure);
        Assert.Contains("run `" + f.Launcher + " --cli auth login` in a terminal", f.Failure);
        Assert.Equal("new", f.Checkpoint["status"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_tool_call_or_output_before_the_init_report_is_refused()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "early.txt");
        JsonObject? early = null;
        var previous = AcpSessionDriver.ToolSurfaceWait;
        AcpSessionDriver.ToolSurfaceWait = TimeSpan.FromMilliseconds(300);
        try
        {
            await f.RunAsync(
                "input",
                async peer =>
                {
                    var (_, mcp) = await peer.OpenAsync(ContextName(peer), "0.115.1");
                    var prompt = await peer.NextAsync("session/prompt");
                    // No init follows: the call is refused once its wait for the report ends.
                    early = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "no"));
                    await peer.MessageAsync(ContextName(peer), "early text", "msg_01");
                    await peer.ClosedAsync();
                }
            );
        }
        finally
        {
            AcpSessionDriver.ToolSurfaceWait = previous;
        }
        Assert.True(early!["isError"]?.GetValue<bool>());
        Assert.Contains("before reporting its tool configuration", early.ToJsonString());
        Assert.False(File.Exists(output));
        Assert.Contains("did not report its tool configuration", f.Failure);
        Assert.Equal("interrupted", f.Checkpoint["status"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_tool_call_that_overtakes_the_init_report_waits_for_it()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "overtaken.txt");
        JsonObject? result = null;
        await f.RunAsync(
            "input",
            async peer =>
            {
                var id = ContextName(peer);
                var (session, mcp) = await peer.OpenAsync(id, "0.115.1");
                var prompt = await peer.NextAsync("session/prompt");
                var waiting = WaitingCalls(f, session);
                // The call reaches Foxwarm over HTTP before the driver reads the init report,
                // which the adapter sends on stdio.
                var call = InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "admitted"));
                await WaitingAsync(waiting);
                Assert.False(File.Exists(output));
                await peer.ClaudeInitAsync(id);
                result = await call.WaitAsync(TimeSpan.FromSeconds(5));
                await peer.MessageAsync(id, "done", "msg_01");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.NotEqual(true, result!["isError"]?.GetValue<bool>());
        Assert.Equal("admitted", await File.ReadAllTextAsync(output));
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
    }

    [Fact]
    public async Task An_init_report_with_native_tools_interrupts_the_turn()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        await f.RunAsync(
            "input",
            async peer =>
            {
                await peer.OpenAsync(ContextName(peer), "0.115.1");
                await peer.NextAsync("session/prompt");
                var init = AcpPeerConnection.ClaudeInit();
                init["tools"]!.AsArray().Add("Bash");
                await peer.ClaudeInitAsync(ContextName(peer), init);
                await peer.ClosedAsync();
            }
        );
        Assert.Contains("did not report the required MCP-only tool set", f.Failure);
        Assert.Equal("interrupted", f.Checkpoint["status"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_request_error_keeps_model_text_and_drops_the_streamed_error_copy()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        await f.RunAsync(
            "input",
            async peer =>
            {
                var id = ContextName(peer);
                await peer.OpenAsync(id, "0.115.1");
                var prompt = await peer.NextAsync("session/prompt");
                await peer.ClaudeInitAsync(id);
                await peer.MessageAsync(id, "partial answer", "msg_01");
                await peer.MessageAsync(
                    id,
                    "API Error: Request rejected (429) · rate limited",
                    "6f1d3c2e-0000-4000-8000-000000000001"
                );
                await peer.SendAsync(
                    new JsonObject
                    {
                        ["jsonrpc"] = "2.0",
                        ["id"] = prompt["id"]!.DeepClone(),
                        ["error"] = new JsonObject
                        {
                            ["code"] = -32603,
                            ["message"] =
                                "Internal error: API Error: Request rejected (429) · rate limited",
                            ["data"] = new JsonObject { ["errorKind"] = "rate_limit" },
                        },
                    }
                );
                await peer.ClosedAsync();
            }
        );
        Assert.Contains("Claude Code reported an error: Internal error: API Error", f.Failure);
        Assert.Equal("interrupted", f.Checkpoint["status"]!.GetValue<string>());
        var partial = Assert.Single(
            f.Owner.Entry.Snapshot().History.Materialize(),
            row => row["__meta"]?["runtimePartial"]?.GetValue<bool>() == true
        );
        Assert.Equal("partial answer", partial["parts"]![0]!["text"]!.GetValue<string>());
        Assert.Single(partial["parts"]!.AsArray());
    }

    [Fact]
    public void Init_accepts_reviewed_builtin_plugins_and_refuses_any_other_surface()
    {
        var recorded = RecordedInit();
        Assert.Equal(
            [
                "cc-plugin-agents-md@builtin",
                "cc-plugin-privacy@builtin",
                "cc-plugin-plugin-authoring@builtin",
                "cc-plugin-verbs@builtin",
            ],
            recorded["plugins"]!.AsArray().Select(p => SessionWait.Text(p!["source"])).ToArray()
        );
        var checkpoint = new JsonObject();
        Assert.True(
            AcpProfiles.Claude.ObserveNotification(
                "_claude/sdkMessage",
                new JsonObject { ["message"] = recorded.DeepClone() },
                checkpoint
            )
        );
        Assert.Equal("2.1.337", checkpoint["cliVersion"]!.GetValue<string>());
        // Without CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC the same CLI also reports telemetry.
        var telemetry = (JsonObject)recorded.DeepClone();
        telemetry["plugins"]!.AsArray().Add(Plugin("cc-plugin-telemetry"));
        ClaudeProfile.ValidateInit(telemetry);
        var none = (JsonObject)recorded.DeepClone();
        none.Remove("plugins");
        ClaudeProfile.ValidateInit(none);

        foreach (
            var plugin in new JsonNode?[]
            {
                Plugin("cc-plugin-you-should-know"),
                // 2.1.337's report for a `--plugin-dir` plugin that reuses a built-in name.
                Plugin(
                    "cc-plugin-verbs",
                    path: "/plugins/cc-plugin-verbs",
                    source: "cc-plugin-verbs@inline"
                ),
                Plugin("cc-plugin-verbs", path: "/plugins/cc-plugin-verbs"),
                Plugin("cc-plugin-verbs", source: "cc-plugin-verbs@marketplace"),
                new JsonObject { ["name"] = "unexpected-plugin" },
                null,
            }
        )
        {
            var init = (JsonObject)recorded.DeepClone();
            init["plugins"]!.AsArray().Add(plugin);
            var error = Assert.Throws<ExternalRuntimeException>(() =>
                ClaudeProfile.ValidateInit(init)
            );
            Assert.Contains("unsupported plugin", error.Message);
        }
        var invalid = (JsonObject)recorded.DeepClone();
        invalid["plugins"] = "cc-plugin-verbs@builtin";
        Assert.Throws<ExternalRuntimeException>(() => ClaudeProfile.ValidateInit(invalid));

        // Accepting the built-ins does not relax the tool, MCP or mode checks.
        var tool = (JsonObject)recorded.DeepClone();
        tool["tools"]!.AsArray().Add("Bash");
        Assert.Throws<ExternalRuntimeException>(() => ClaudeProfile.ValidateInit(tool));
        var server = (JsonObject)recorded.DeepClone();
        server["mcp_servers"]!
            .AsArray()
            .Add(new JsonObject { ["name"] = "other", ["status"] = "connected" });
        Assert.Throws<ExternalRuntimeException>(() => ClaudeProfile.ValidateInit(server));
        foreach (var mode in new[] { "auto", "dontAsk", "bypassPermissions" })
        {
            var other = (JsonObject)recorded.DeepClone();
            other["permissionMode"] = mode;
            Assert.Throws<ExternalRuntimeException>(() => ClaudeProfile.ValidateInit(other));
        }
    }

    [Fact]
    public void Profile_classifies_tools_notices_and_error_copies()
    {
        var profile = AcpProfiles.Claude;
        Assert.True(profile.IsFoxwarmTool(profile.ToolName(ClaudeToolCall("t", "pending"))));
        Assert.False(
            profile.IsFoxwarmTool(
                profile.ToolName(
                    new JsonObject
                    {
                        ["name"] = "mcp__foxwarm__ctl",
                        ["_meta"] = new JsonObject
                        {
                            ["claudeCode"] = new JsonObject { ["toolName"] = "Bash" },
                        },
                    }
                )
            )
        );
        Assert.False(profile.IsFoxwarmTool("mcp__foxwarm__"));
        Assert.False(profile.IsFoxwarmTool("mcp__other__ctl"));
        Assert.Equal("\u200B/model x", profile.EscapePrompt("/model x"));
        Assert.Equal("use /model x", profile.EscapePrompt("use /model x"));
        Assert.False(profile.MayEchoError(new JsonObject { ["messageId"] = "msg_01" }));
        Assert.True(
            profile.MayEchoError(new JsonObject { ["messageId"] = Guid.NewGuid().ToString() })
        );
        Assert.True(
            profile.IsAgentNotice(
                new JsonObject
                {
                    ["_meta"] = new JsonObject
                    {
                        ["claudeCode"] = new JsonObject { ["kind"] = "informational" },
                    },
                }
            )
        );
        Assert.False(profile.IsAgentNotice(new JsonObject { ["messageId"] = "msg_01" }));
    }

    private static JsonObject RecordedInit()
    {
        var root =
            Environment.GetEnvironmentVariable("FOXWARM_REPO_ROOT")
            ?? throw new InvalidOperationException("FOXWARM_REPO_ROOT is required.");
        // Recorded from claude-agent-acp 0.115.1 with this runtime's options against a scripted
        // model endpoint; IDs, paths and timestamps are placeholders.
        var init = JsonNode
            .Parse(
                File.ReadAllText(
                    Path.Combine(
                        root,
                        "dotnet",
                        "Foxwarm.Tests",
                        "Mcp",
                        "Fixtures",
                        "claude-agent-acp-0.115.1-init.json"
                    )
                )
            )!
            .AsObject();
        Assert.Equal("default", SessionWait.Text(init["permissionMode"]));
        return init;
    }

    private static JsonObject Plugin(string name, string path = "builtin", string? source = null) =>
        new()
        {
            ["name"] = name,
            ["path"] = path,
            ["source"] = source ?? name + "@builtin",
        };

    private static string JsonText(IEnumerable<JsonObject> rows) =>
        string.Join("\n", rows.Select(row => row.ToJsonString()));

    private static async Task AssertRevokedAsync(AcpRuntimeFixture f, string bearer)
    {
        using var request = new HttpRequestMessage(
            HttpMethod.Post,
            f.Main.Manager.RuntimeMcpEndpoint
        );
        request.Headers.TryAddWithoutValidation("Authorization", bearer);
        request.Headers.Accept.ParseAdd("application/json");
        request.Headers.Accept.ParseAdd("text/event-stream");
        request.Content = new StringContent("{}", Encoding.UTF8, "application/json");
        using var response = await f.Main.Http.SendAsync(request);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }
}
