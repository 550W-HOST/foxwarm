using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AcpRuntimeTests
{
    private static JsonObject WriteCall(string path, string content) =>
        CtlTestArgs.Unified(
            new JsonObject
            {
                ["toolId"] = "node:master/write",
                ["args"] = new JsonObject { ["filePath"] = path, ["content"] = content },
            }
        );

    [Fact]
    public async Task Complete_record_on_a_full_pipe_read_does_not_need_more_output_or_eof()
    {
        using var temp = new TempDirectory();
        var start = ExternalProcess.StartInfo("cat", temp.Path, []);
        await using var process = ExternalProcess.Start(start, "peer");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));

        // Exactly 4096 bytes including LF. An agent waiting for a permission reply holds
        // its output open and writes nothing else until the client handles this line.
        var record = new string('界', 1365);
        await process.Input.BaseStream.WriteAsync(
            Encoding.UTF8.GetBytes(record + "\n"),
            timeout.Token
        );
        Assert.Equal(record, await process.Output.ReadAsync(timeout.Token));

        // A multibyte character across reads, CRLF and another record in the same write.
        var next = new string('x', 8191) + "🦊";
        await process.Input.BaseStream.WriteAsync(
            Encoding.UTF8.GetBytes(next + "\r\nlast\n"),
            timeout.Token
        );
        Assert.Equal(next, await process.Output.ReadAsync(timeout.Token));
        Assert.Equal("last", await process.Output.ReadAsync(timeout.Token));
    }

    [Fact]
    public async Task New_context_commits_one_effect_and_the_next_run_resumes_with_only_new_input()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        JsonObject? firstSession = null;
        JsonObject? firstPrompt = null;
        string? permission = null;
        AcpPeerConnection? first = null;
        await f.RunAsync(
            "/plan first input",
            async peer =>
            {
                first = peer;
                var (session, mcp) = await peer.OpenAsync("peer-session-1");
                firstSession = session;
                firstPrompt = await peer.NextAsync("session/prompt");
                await peer.ChunkAsync("peer-session-1", "Thinking", thought: true);
                await peer.ChunkAsync("peer-session-1", "Writing the file.");
                await peer.ToolCallAsync("peer-session-1", "call-1", "mcp_foxwarm_ctl", "pending");
                permission = await peer.PermissionAsync(
                    "peer-session-1",
                    "call-1",
                    "mcp_foxwarm_ctl"
                );
                var result = await InboundMcpFixture.CallAsync(
                    mcp,
                    "ctl",
                    WriteCall(output, "one effect")
                );
                Assert.NotEqual(true, result["isError"]?.GetValue<bool>());
                await peer.ToolCallAsync(
                    "peer-session-1",
                    "call-1",
                    "mcp_foxwarm_ctl",
                    "completed",
                    update: true
                );
                await peer.ChunkAsync("peer-session-1", "Hello 🦊");
                await peer.UpdateAsync(
                    "peer-session-1",
                    new JsonObject
                    {
                        ["sessionUpdate"] = "usage_update",
                        ["used"] = 1234,
                        ["size"] = 1000000,
                    }
                );
                await peer.RespondAsync(firstPrompt, AcpPeerConnection.EndTurn());
                Assert.True(await peer.ClosedAsync());
            }
        );
        Assert.Null(f.Failure);
        Assert.Equal("allow", permission);
        Assert.Equal("one effect", await File.ReadAllTextAsync(output));

        // Launch: the fixed agent in the runtime's own home, never the account's defaults.
        var args = first!.Arguments;
        var home = Path.Combine(f.Main.Data, "state", "acp-runtime", "peer", "home");
        Assert.Equal(
            [
                "acp",
                "--gemini-dir",
                home,
                "--app-data-dir",
                "agy",
                "--disable-telemetry",
                "--agent",
                "foxwarm",
            ],
            args
        );
        Assert.Contains(
            "excludeDefaultComponents: true",
            await File.ReadAllTextAsync(Path.Combine(home, "config", "agents", "foxwarm.md"))
        );
        Assert.Contains(
            "PreToolUse",
            await File.ReadAllTextAsync(Path.Combine(home, "config", "hooks.json"))
        );
        Assert.True(File.Exists(Path.Combine(home, "config", "foxwarm-guard.sh")));

        // Context: private cwd, the run's own bearer and the instruction snapshot.
        var parameters = firstSession!["params"]!.AsObject();
        Assert.Equal("session/new", firstSession["method"]!.GetValue<string>());
        var checkpoint = f.Checkpoint;
        Assert.Equal("complete", checkpoint["status"]!.GetValue<string>());
        Assert.Equal("peer", checkpoint["runtimeName"]!.GetValue<string>());
        Assert.Equal("peer-session-1", checkpoint["sessionId"]!.GetValue<string>());
        Assert.Equal("9.9.9", checkpoint["agentVersion"]!.GetValue<string>());
        Assert.Equal("peer-model", checkpoint["model"]!.GetValue<string>());
        Assert.Equal("high", checkpoint["thoughtLevel"]!.GetValue<string>());
        var cwd = checkpoint["cwd"]!.GetValue<string>();
        Assert.Equal(cwd, parameters["cwd"]!.GetValue<string>());
        Assert.Equal(
            Path.Combine(
                f.Main.Data,
                "state",
                "acp-runtime",
                "peer",
                "sessions",
                checkpoint["contextId"]!.GetValue<string>()
            ),
            cwd
        );
        Assert.Equal(cwd, first.Header["cwd"]!.GetValue<string>());
        var meta = parameters["_meta"]!["antigravity"]!;
        var append = meta["systemPrompt"]!["append"]!.GetValue<string>();
        Assert.Contains("Owned runtime instruction.", append);
        // Conditional memory matches the configured runtime name.
        Assert.Contains("Peer-only rule.", append);
        Assert.DoesNotContain("Claude-only rule.", append);
        Assert.Equal("foxwarm", meta["eagerMcpServers"]![0]!.GetValue<string>());
        var bearer = parameters["mcpServers"]![0]!["headers"]![0]!["value"]!.GetValue<string>();
        await AssertRevokedAsync(f, bearer);

        // Input: a leading slash cannot expand an agent command.
        Assert.Contains(
            firstPrompt!["params"]!["prompt"]!.AsArray(),
            block => block?["text"]?.GetValue<string>() == "\u200B/plan first input"
        );

        // Result: text, thought and the Foxwarm tool rows; usage and context are observed.
        var snapshot = f.Owner.Entry.Snapshot();
        var history = snapshot.History.Materialize();
        Assert.Single(history, row => row["role"]!.GetValue<string>() == "tool");
        Assert.Contains(
            history,
            row => row["parts"]!.AsArray().Any(p => SessionWait.Text(p?["text"]) == "Hello 🦊")
        );
        var beforeTool = history.First(row =>
            row["parts"]!.AsArray().Any(p => SessionWait.Text(p?["text"]) == "Writing the file.")
        );
        Assert.Contains(
            beforeTool["parts"]!.AsArray(),
            p => SessionWait.Text(p?["thinking"]) == "Thinking"
        );
        Assert.True(
            SessionWait.Number(beforeTool["__meta"]!["seq"])
                < SessionWait.Number(
                    history.First(row => row["role"]!.GetValue<string>() == "tool")["__meta"]![
                        "seq"
                    ]
                )
        );
        Assert.Equal(11, checkpoint["lastResult"]!["usage"]!["inputTokens"]!.GetValue<int>());
        Assert.Equal(1000000, SessionWait.Number(checkpoint["lastResult"]!["contextSize"]));
        Assert.Null(snapshot.AuthorityEnvelope["model"]);
        Assert.Equal(2, snapshot.AuthorityEnvelope["sessionStateVersion"]?.GetValue<int>() ?? 2);

        var dto = f.Owner.BuildDto();
        Assert.Equal("acp", dto["runtime"]!.GetValue<string>());
        Assert.Equal("peer", dto["runtimeName"]!.GetValue<string>());
        Assert.Equal("peer-model", dto["modelKey"]!.GetValue<string>());
        Assert.Equal(1000000, SessionWait.Number(dto["contextLimit"]));
        Assert.Null(dto["externalRuntime"]!["cwd"]);
        var catalog = f.Main.Manager.CatalogPresentations([f.Owner.Id], false)[0];
        Assert.Equal("peer", catalog["runtimeName"]!.GetValue<string>());
        Assert.Equal("peer-model", catalog["modelKey"]!.GetValue<string>());

        JsonObject? resumed = null;
        JsonObject? secondPrompt = null;
        await f.RunAsync(
            "second input",
            async peer =>
            {
                var (session, _) = await peer.OpenAsync();
                resumed = session;
                secondPrompt = await peer.NextAsync("session/prompt");
                await peer.ChunkAsync("peer-session-1", "Again");
                await peer.RespondAsync(secondPrompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Equal("session/resume", resumed!["method"]!.GetValue<string>());
        Assert.Equal("peer-session-1", resumed["params"]!["sessionId"]!.GetValue<string>());
        Assert.Equal(cwd, resumed["params"]!["cwd"]!.GetValue<string>());
        Assert.NotEqual(
            bearer,
            resumed["params"]!["mcpServers"]![0]!["headers"]![0]!["value"]!.GetValue<string>()
        );
        var input = secondPrompt!["params"]!["prompt"]!.ToJsonString();
        Assert.Contains("second input", input);
        Assert.DoesNotContain("first input", input);

        Assert.True((await f.Main.Manager.ClearAsync(f.Owner)).Cleared);
        Assert.Equal("new", f.Checkpoint["status"]!.GetValue<string>());
        Assert.Equal("peer", f.Checkpoint["runtimeName"]!.GetValue<string>());
        JsonObject? fresh = null;
        await f.RunAsync(
            "after Clear",
            async peer =>
            {
                var (session, _) = await peer.OpenAsync("peer-session-2");
                fresh = session;
                var prompt = await peer.NextAsync("session/prompt");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Equal("session/new", fresh!["method"]!.GetValue<string>());
        Assert.NotEqual(cwd, fresh["params"]!["cwd"]!.GetValue<string>());
    }

    [Fact]
    public async Task Sign_in_required_restores_the_checkpoint_and_keeps_the_input_for_Continue()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await f.RunAsync(
            "kept input",
            async peer =>
            {
                await peer.RespondAsync(
                    await peer.NextAsync("initialize"),
                    AcpPeerConnection.Initialized()
                );
                await peer.ErrorAsync(
                    await peer.NextAsync("session/new"),
                    -32000,
                    "Authentication required"
                );
            }
        );
        Assert.Contains("requires sign-in", f.Failure);
        var home = Path.Combine(f.Main.Data, "state", "acp-runtime", "peer", "home");
        Assert.Contains(
            "run `"
                + f.Launcher
                + " acp --gemini-dir "
                + home
                + " --app-data-dir agy --disable-telemetry --agent foxwarm --login` in a terminal",
            f.Failure
        );
        Assert.Equal("new", f.Checkpoint["status"]!.GetValue<string>());
        Assert.True(ExternalRuntimeState.CanContinue(f.Owner.Entry.Snapshot().AuthorityEnvelope));
        JsonObject? prompt = null;
        await f.RunAsync(
            null,
            async peer =>
            {
                await peer.OpenAsync();
                prompt = await peer.NextAsync("session/prompt");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Contains("kept input", prompt!["params"]!["prompt"]!.ToJsonString());
    }

    [Fact]
    public async Task Missing_tool_list_fails_before_submission()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var previous = AcpSessionDriver.ToolsTimeout;
        AcpSessionDriver.ToolsTimeout = TimeSpan.FromSeconds(1);
        try
        {
            await f.RunAsync(
                "input",
                async peer =>
                {
                    await peer.RespondAsync(
                        await peer.NextAsync("initialize"),
                        AcpPeerConnection.Initialized()
                    );
                    var session = await peer.NextAsync("session/new");
                    // The agent answers without ever fetching the Foxwarm tools, as it does on MCP errors.
                    await peer.RespondAsync(session, AcpPeerConnection.Opened("s"));
                    await peer.ClosedAsync();
                }
            );
        }
        finally
        {
            AcpSessionDriver.ToolsTimeout = previous;
        }
        Assert.Contains("did not load the Foxwarm tools", f.Failure);
        Assert.Equal("new", f.Checkpoint["status"]!.GetValue<string>());
    }

    [Fact]
    public async Task Native_tool_policy_rejects_and_a_completed_native_tool_interrupts_the_turn()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        string? rejected = null;
        AcpPeerConnection? played = null;
        await f.RunAsync(
            "input",
            async peer =>
            {
                played = peer;
                await peer.OpenAsync("s");
                await peer.NextAsync("session/prompt");
                await peer.ToolCallAsync("s", "n1", "read_file", "pending");
                rejected = await peer.PermissionAsync("s", "n1", "read_file");
                await peer.ToolCallAsync("s", "n1", "read_file", "failed", update: true);
                await peer.ChunkAsync("s", "partial answer");
                await peer.ToolCallAsync("s", "n2", "run_command", "in_progress");
                await peer.ToolCallAsync("s", "n2", "run_command", "completed", update: true);
                await peer.NextAsync("session/cancel");
            }
        );
        Assert.Equal("deny", rejected);
        Assert.Contains("ran its own tool run_command", f.Failure);
        Assert.Equal("interrupted", f.Checkpoint["status"]!.GetValue<string>());
        var history = f.Owner.Entry.Snapshot().History.Materialize();
        Assert.Equal(
            ["read_file", "run_command"],
            history
                .Where(row =>
                    SessionWait.Text(row["__meta"]?["runtimeObservation"]) == "native_tool"
                )
                .Select(row => row["__meta"]!["detail"]!["name"]!.GetValue<string>())
        );
        Assert.All(
            history.Where(row => row["__meta"]?["runtimeObservation"] is not null),
            row => Assert.False(row["modelVisible"]!.GetValue<bool>())
        );
    }

    [Fact]
    public async Task Failed_turn_text_is_an_error_and_Continue_does_not_replay_the_input()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await f.RunAsync(
            "first input",
            async peer =>
            {
                await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                await peer.ChunkAsync("s", "Before.\n⚠ quota exhausted\n");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn(usage: false));
            }
        );
        Assert.Contains("reported a failed turn: quota exhausted", f.Failure);
        Assert.Equal("interrupted", f.Checkpoint["status"]!.GetValue<string>());
        var partial = f
            .Owner.Entry.Snapshot()
            .History.Materialize()
            .Last(row => row["__meta"]?["runtimePartial"]?.GetValue<bool>() == true);
        Assert.Equal("Before.", partial["parts"]![0]!["text"]!.GetValue<string>());
        JsonObject? resumed = null;
        await f.RunAsync(
            null,
            async peer =>
            {
                await peer.OpenAsync();
                resumed = await peer.NextAsync("session/prompt");
                await peer.RespondAsync(resumed, AcpPeerConnection.EndTurn());
            }
        );
        var text = resumed!["params"]!["prompt"]!.ToJsonString();
        Assert.Contains("may already have been processed", text);
        Assert.DoesNotContain("first input", text);
    }

    [Fact]
    public async Task Agent_exit_after_submission_interrupts_and_Stop_revokes_the_run()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await f.RunAsync(
            "input",
            async peer =>
            {
                await peer.OpenAsync("s");
                await peer.NextAsync("session/prompt");
                await peer.ChunkAsync("s", "half");
                await peer.DisposeAsync();
            }
        );
        Assert.Contains("ended without a result", f.Failure);
        Assert.Equal("interrupted", f.Checkpoint["status"]!.GetValue<string>());

        string? bearer = null;
        var started = new TaskCompletionSource();
        var running = f.RunAsync(
            "held",
            async peer =>
            {
                var (session, _) = await peer.OpenAsync();
                bearer = session["params"]!["mcpServers"]![0]!["headers"]![0]![
                    "value"
                ]!.GetValue<string>();
                await peer.NextAsync("session/prompt");
                started.SetResult();
                await peer.ClosedAsync();
            }
        );
        await started.Task.WaitAsync(TimeSpan.FromSeconds(20));
        await new SessionRuntime(f.Main.Manager).StopAsync(f.Owner.Id);
        await running;
        await AssertRevokedAsync(f, bearer!);
        Assert.Equal("interrupted", f.Checkpoint["status"]!.GetValue<string>());
    }

    [Fact]
    public async Task Removed_configuration_fails_before_checkpoint_mutation()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await f.Main.Manager.ShutdownAsync();
        var config = Path.Combine(f.Main.Data, "state", "config.yaml");
        var app = JsonNode.Parse(await File.ReadAllTextAsync(config))!.AsObject();
        app.Remove("acpRuntimes");
        await File.WriteAllTextAsync(config, app.ToJsonString());
        await using var reopened = new SessionManager(
            f.Main.Data,
            f.Main.Work,
            new Foxwarm.Models.ResponsesClientOptions(
                new Uri("http://127.0.0.1:1"),
                "wire",
                "",
                "",
                "",
                100
            ),
            new Foxwarm.Models.ModelConfiguration(f.Main.Data).Models
        );
        await reopened.LoadMainHostAsync();
        var owner = await reopened.RequiredAsync(f.Owner.Id);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("kept"));
        await owner.Registry.Runner.ProcessQueueAsync(owner.Id).WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Contains(
            "ACP runtime peer is not configured",
            owner.Entry.LastBackgroundProcessorFailure?.Message
        );
        var envelope = owner.Entry.Snapshot().AuthorityEnvelope;
        Assert.Equal("new", envelope["externalRuntime"]!["status"]!.GetValue<string>());
        Assert.True(ExternalRuntimeState.CanContinue(envelope));
    }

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
