using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Claude Code 2.1.337 behavior recorded from a real CLI run against a scripted model endpoint
// (`Mcp/Fixtures/claude-code-2.1.337-stream.ndjson`; session ID and cwd are placeholders).
public sealed partial class ClaudeRuntimeTests
{
    private const string RecordedStream = "claude-code-2.1.337-stream.ndjson";

    private static JsonObject RecordedInit()
    {
        var root =
            Environment.GetEnvironmentVariable("FOXWARM_REPO_ROOT")
            ?? throw new InvalidOperationException("FOXWARM_REPO_ROOT is required.");
        var init = File.ReadLines(
                Path.Combine(root, "dotnet", "Foxwarm.Tests", "Mcp", "Fixtures", RecordedStream)
            )
            .Select(line => JsonNode.Parse(line)!.AsObject())
            .Single(e => SessionWait.Text(e["subtype"]) == "init");
        Assert.Equal("2.1.337", SessionWait.Text(init["claude_code_version"]));
        return init;
    }

    private static JsonObject Plugin(string name, string path = "builtin", string? source = null) =>
        new()
        {
            ["name"] = name,
            ["path"] = path,
            ["source"] = source ?? name + "@builtin",
        };

    [Fact]
    public void Init_accepts_reviewed_builtin_plugins_and_refuses_any_other_plugin()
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
        ClaudeSessionDriver.ValidateInit(recorded);
        // Without CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC the same CLI also reports telemetry.
        var telemetry = (JsonObject)recorded.DeepClone();
        telemetry["plugins"]!.AsArray().Add(Plugin("cc-plugin-telemetry"));
        ClaudeSessionDriver.ValidateInit(telemetry);
        var none = (JsonObject)recorded.DeepClone();
        none.Remove("plugins");
        ClaudeSessionDriver.ValidateInit(none);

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
                ClaudeSessionDriver.ValidateInit(init)
            );
            Assert.Contains("unsupported plugin", error.Message);
        }
        var invalid = (JsonObject)recorded.DeepClone();
        invalid["plugins"] = "cc-plugin-verbs@builtin";
        Assert.Throws<ExternalRuntimeException>(() => ClaudeSessionDriver.ValidateInit(invalid));

        // Accepting the built-ins does not relax the tool or MCP checks.
        var tool = (JsonObject)recorded.DeepClone();
        tool["tools"]!.AsArray().Add("Bash");
        Assert.Throws<ExternalRuntimeException>(() => ClaudeSessionDriver.ValidateInit(tool));
        var server = (JsonObject)recorded.DeepClone();
        server["mcp_servers"]!
            .AsArray()
            .Add(new JsonObject { ["name"] = "other", ["status"] = "connected" });
        Assert.Throws<ExternalRuntimeException>(() => ClaudeSessionDriver.ValidateInit(server));
    }

    [Fact]
    public async Task Recorded_2_1_337_stream_completes_a_run()
    {
        await using var f = await ClaudeRuntimeFixture.CreateAsync(
            new JsonObject { ["replay"] = RecordedStream }
        );
        await f.RunAsync();
        Assert.True(
            f.Owner.Entry.LastBackgroundProcessorFailure is null,
            f.Owner.Entry.LastBackgroundProcessorFailure?.ToString()
        );
        var snapshot = f.Owner.Entry.Snapshot();
        var checkpoint = snapshot.AuthorityEnvelope["externalRuntime"]!.AsObject();
        Assert.Equal("complete", SessionWait.Text(checkpoint["status"]));
        Assert.Equal("claude-opus-5-5", SessionWait.Text(checkpoint["model"]));
        Assert.Equal("ANTHROPIC_API_KEY", SessionWait.Text(checkpoint["authMethod"]));
        Assert.Equal("end_turn", SessionWait.Text(checkpoint["lastResult"]!["stop_reason"]));
        Assert.NotNull(checkpoint["lastResult"]!["usage"]);
        var history = snapshot.History.Materialize();
        Assert.Contains(
            history,
            row =>
                SessionWait.Text(row["__meta"]?["runtimeObservation"]) == "tool_use"
                && SessionWait.Text(row["__meta"]?["detail"]?["name"]) == "mcp__foxwarm__ctl"
        );
        Assert.Single(
            history,
            row =>
                SessionWait.Text(row["role"]) == "model"
                && row["parts"]!.AsArray().Any(p => SessionWait.Text(p?["text"]) == "done")
        );
    }

    [Fact]
    public async Task Every_run_renders_the_current_instruction_snapshot()
    {
        await using var f = await ClaudeRuntimeFixture.CreateAsync();
        await f.RunAsync("first input");
        await File.WriteAllTextAsync(
            Path.Combine(f.Main.Manager.AgentDirectory("main"), "memory", "RULES.md"),
            "Refreshed runtime instruction.\n"
        );
        await f.Main.Manager.RefreshSnapshotAsync(f.Owner);
        await f.RunAsync("second input");
        Assert.True(
            f.Owner.Entry.LastBackgroundProcessorFailure is null,
            f.Owner.Entry.LastBackgroundProcessorFailure?.ToString()
        );
        var runs = f.Lines("inputs.jsonl");
        Assert.Equal(2, runs.Length);
        Assert.Contains("Owned runtime instruction.", runs[0]["prompt"]!.GetValue<string>());
        Assert.True(runs[1]["resumed"]!.GetValue<bool>());
        Assert.Contains("Refreshed runtime instruction.", runs[1]["prompt"]!.GetValue<string>());
        Assert.DoesNotContain("Owned runtime instruction.", runs[1]["prompt"]!.GetValue<string>());
        // The CLI otherwise replays the first request's recorded system prompt on resume.
        foreach (var run in runs)
        {
            var arguments = run["args"]!.AsArray().Select(SessionWait.Text).ToList();
            var flag = arguments.IndexOf("--system-prompt-snapshot");
            Assert.True(flag >= 0);
            Assert.Equal("off", arguments[flag + 1]);
        }
    }
}
