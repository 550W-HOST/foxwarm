using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Sessions written by the Claude Code runtime before it ran through ACP.
public sealed partial class ClaudeRuntimeTests
{
    [Fact]
    public async Task A_legacy_authority_is_rewritten_on_load_and_recovers_for_Continue()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var id = ContextName(peer);
                await peer.OpenAsync(id, "0.115.1");
                var prompt = await peer.NextAsync("session/prompt");
                await peer.ClaudeInitAsync(id);
                await peer.MessageAsync(id, "answer", "msg_01");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        var current = f.Checkpoint;
        var contextId = current["contextId"]!.GetValue<string>();
        var cwd = current["cwd"]!.GetValue<string>();
        var frontier = current["submittedThroughSeq"]!.GetValue<long>();
        await f.Main.Manager.ShutdownAsync();

        // The Claude Code runtime named the private directory after its session ID.
        var path = Path.Combine(f.Main.Data, "state", "sessions", "external.json");
        var legacy = JsonNode.Parse(await File.ReadAllTextAsync(path))!.AsObject();
        legacy["runtime"] = "claude-code";
        // Main stopped while the input was running.
        legacy["busy"] = true;
        legacy["externalRuntime"] = new JsonObject
        {
            ["status"] = "running",
            ["sessionId"] = contextId,
            ["transcript"] = ClaudeProfile.TranscriptPath(cwd, contextId),
            ["cwd"] = cwd,
            ["model"] = "legacy-model",
            ["authMethod"] = "claude.ai",
            ["submittedThroughSeq"] = frontier,
            ["lastUserSeq"] = frontier,
            ["lastResult"] = new JsonObject
            {
                ["source"] = "claude-code",
                ["total_cost_usd"] = 1.25,
            },
        };
        await File.WriteAllTextAsync(path, legacy.ToJsonString());

        var migrated = SessionAuthorityDocument
            .Parse(legacy.ToJsonString(), "external")
            .CloneRoot();
        Assert.Equal("acp", migrated["runtime"]!.GetValue<string>());
        Assert.Equal(2, migrated["sessionStateVersion"]!.GetValue<int>());
        var checkpoint = migrated["externalRuntime"]!.AsObject();
        Assert.Equal("claude-code", checkpoint["runtimeName"]!.GetValue<string>());
        Assert.Equal(contextId, checkpoint["contextId"]!.GetValue<string>());
        Assert.Equal(contextId, checkpoint["sessionId"]!.GetValue<string>());
        Assert.Equal(cwd, checkpoint["cwd"]!.GetValue<string>());
        Assert.Equal("claude.ai", checkpoint["authMethod"]!.GetValue<string>());
        Assert.Equal(1.25, checkpoint["lastResult"]!["total_cost_usd"]!.GetValue<double>());
        Assert.Null(checkpoint["transcript"]);

        await using var reopened = new SessionManager(
            f.Main.Data,
            f.Main.Work,
            new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "", "", "", 100),
            new ModelConfiguration(f.Main.Data).Models
        );
        await reopened.LoadMainHostAsync();
        var owner = await reopened.RequiredAsync("external");
        var envelope = owner.Entry.Snapshot().AuthorityEnvelope;
        Assert.Equal("acp", envelope["runtime"]!.GetValue<string>());
        Assert.Equal("claude-code", ExternalRuntimeState.ConditionName(envelope));
        // The unknown outcome of the running input is recovered as interrupted, not replayed.
        Assert.Equal("interrupted", envelope["externalRuntime"]!["status"]!.GetValue<string>());
        Assert.True(ExternalRuntimeState.CanContinue(envelope));
        Assert.Equal(cwd, envelope["externalRuntime"]!["cwd"]!.GetValue<string>());
        await reopened.ShutdownAsync();
        var saved = JsonNode.Parse(await File.ReadAllTextAsync(path))!.AsObject();
        Assert.Equal("acp", saved["runtime"]!.GetValue<string>());
    }

    [Fact]
    public void Legacy_checkpoints_and_catalog_rows_read_as_the_claude_code_ACP_runtime()
    {
        var fresh = new JsonObject
        {
            ["runtime"] = "claude-code",
            ["externalRuntime"] = new JsonObject { ["status"] = "new", ["lastUserSeq"] = 3 },
        };
        ExternalRuntimeState.MigrateLegacy(fresh);
        Assert.Equal(
            """{"runtime":"acp","externalRuntime":{"status":"new","runtimeName":"claude-code","lastUserSeq":3}}""",
            fresh.ToJsonString()
        );

        var id = Guid.NewGuid().ToString();
        var row = new JsonObject
        {
            ["id"] = "external",
            ["agent"] = "main",
            ["runtime"] = "claude-code",
            ["externalRuntime"] = new JsonObject
            {
                ["status"] = "complete",
                ["sessionId"] = id,
                ["transcript"] = "/claude/projects/x/" + id + ".jsonl",
                ["cwd"] = "/data/state/claude-runtime/" + id,
                ["model"] = "legacy-model",
                ["submittedThroughSeq"] = 1,
            },
        };
        var projected = SessionCatalog.Project(row);
        Assert.Equal("claude-code", row["runtime"]!.GetValue<string>());
        Assert.Equal("acp", projected["runtime"]!.GetValue<string>());
        Assert.Equal(
            "claude-code",
            projected["externalRuntime"]!["runtimeName"]!.GetValue<string>()
        );
        Assert.Equal("legacy-model", projected["externalRuntime"]!["model"]!.GetValue<string>());
        Assert.Null(projected["externalRuntime"]!["sessionId"]);
    }

    [Fact]
    public void Configuration_reads_the_legacy_executable_without_using_it()
    {
        AcpRuntimeConfiguration Claude(JsonObject? block)
        {
            var app = new JsonObject();
            if (block is not null)
                app["claudeCode"] = block;
            return AcpRuntimeConfiguration.Capture(app)["claude-code"];
        }
        var implicitDefault = Claude(null);
        Assert.Equal("claude-agent-acp", implicitDefault.Executable);
        Assert.Equal("Claude Code", implicitDefault.Label);
        Assert.Null(implicitDefault.ConfigurationProblem);
        Assert.Equal(TimeSpan.FromHours(1), implicitDefault.CredentialLifetime);
        Assert.Equal("claudeCode.adapter", implicitDefault.ExecutableSetting);
        Assert.Null(Claude(new JsonObject { ["executable"] = "claude" }).ConfigurationProblem);
        var adapter = Claude(
            new JsonObject
            {
                ["adapter"] = "/opt/claude-agent-acp",
                ["credentialLifetimeSeconds"] = 60,
            }
        );
        Assert.Equal("/opt/claude-agent-acp", adapter.Executable);
        Assert.Equal(TimeSpan.FromSeconds(60), adapter.CredentialLifetime);
        var wrapper = Claude(new JsonObject { ["executable"] = "/opt/claude-wrapper" });
        Assert.Contains("set claudeCode.adapter", wrapper.ConfigurationProblem);
        Assert.Equal(wrapper.ConfigurationProblem, wrapper.UnavailableReason(null!));
        Assert.Throws<InvalidDataException>(() => Claude(new JsonObject { ["model"] = "opus" }));
        Assert.Throws<InvalidDataException>(() => Claude(new JsonObject { ["adapter"] = "" }));
        Assert.Throws<InvalidDataException>(() =>
            AcpRuntimeConfiguration.Capture(
                new JsonObject
                {
                    ["acpRuntimes"] = new JsonObject
                    {
                        ["claude-code"] = new JsonObject { ["profile"] = "antigravity" },
                    },
                }
            )
        );
        Assert.Throws<InvalidDataException>(() =>
            AcpRuntimeConfiguration.Capture(
                new JsonObject
                {
                    ["acpRuntimes"] = new JsonObject
                    {
                        ["x"] = new JsonObject { ["profile"] = "claude" },
                    },
                }
            )
        );
    }
}
