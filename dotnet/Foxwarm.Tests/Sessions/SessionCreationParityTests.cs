using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class SessionCreationParityTests
{
    internal static void RegisterAgentTools(ExternalChannelFixture f)
    {
        var definitions = WorkspaceTools.Definitions();
        foreach (
            var definition in AgentToolDefinitions
                .Definitions()
                .Concat(KnowledgeToolDefinitions.Definitions())
                .Concat(UnifiedToolDefinitions.All().OfType<JsonObject>())
        )
            definitions.Add(definition.DeepClone());
        f.Registry = SessionToolExecutor.CreateRegistry(
            definitions,
            f.Manager.OutboundMcp,
            owner => f.Manager.IdentityWorkspace(owner).ToolDirectory,
            f.Manager.Nodes,
            f.Manager.NodeProviders
        );
    }

    [Fact]
    public async Task Normal_tool_creation_uses_source_policy_but_only_records_the_requested_parent_and_keeps_display_name_separate()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        RegisterAgentTools(f);
        f.Owner = await f.Manager.CreateNamedAsync(
            "main",
            "caller",
            null,
            null,
            initialNode: "caller-node"
        );
        await f.Owner.Entry.SaveLane.CommitSettingsAsync(
            new JsonObject
            {
                ["model"] = "local/wire",
                ["effort"] = "low",
                ["childModelDefault"] = "local/wire",
                ["childEffortDefault"] = "high",
            },
            f.Manager.Models
        );
        await f.Owner.UpdateCwdAsync("caller-cwd");
        var parent = await f.Manager.CreateNamedAsync(
            "main",
            "recorded-parent",
            null,
            null,
            initialNode: "parent-node"
        );
        await f.Manager.CreateAgentAsync("target", false);
        var selected = Path.Combine(f.Manager.AgentDirectory("target"), "selected.md");
        await File.WriteAllTextAsync(selected, "selected creation memory");
        var response = await f.ToolAsync(
            "create_session",
            new JsonObject
            {
                ["agentName"] = "target",
                ["sessionName"] = "Explicit_ID",
                ["displayName"] = "  readable / name  ",
                ["parentSessionId"] = parent.Id,
                ["systemPromptFiles"] = new JsonArray("selected.md"),
            }
        );
        Assert.True(response is JsonObject && response["error"] is null, response?.ToJsonString());
        var created = await f.Manager.RequiredAsync("target/Explicit_ID");
        Assert.Equal(parent.Id, created.Metadata().ParentSessionId);
        Assert.Equal("  readable / name  ", created.Metadata().DisplayName);
        // Neither the caller's Node nor the recorded parent's Node places it.
        Assert.Equal("master", f.Manager.CurrentNode(created));
        var snapshot = created.Entry.Snapshot();
        Assert.Null(snapshot.AuthorityEnvelope["cwd"]);
        Assert.Equal("local/wire", SessionWait.Text(snapshot.AuthorityEnvelope["model"]));
        Assert.Equal("high", SessionWait.Text(snapshot.AuthorityEnvelope["effort"]));
        Assert.Null(snapshot.AuthorityEnvelope["childModelDefault"]);
        Assert.Null(snapshot.AuthorityEnvelope["childEffortDefault"]);
        Assert.Contains(
            "selected creation memory",
            SessionWait.Text(snapshot.AuthorityEnvelope["persistentMemorySnapshot"])
        );
        Assert.Equal(
            "selected.md",
            snapshot.AuthorityEnvelope["systemPromptFiles"]![0]!.GetValue<string>()
        );
        Assert.Empty(snapshot.History);
        Assert.Empty(snapshot.Queue);
        Assert.NotEqual(
            f.Owner.Entry.Snapshot().AuthorityEnvelope["promptCacheKey"]!.ToString(),
            snapshot.AuthorityEnvelope["promptCacheKey"]!.ToString()
        );
        response = await f.ToolAsync(
            "create_session",
            new JsonObject
            {
                ["agentName"] = "target",
                ["sessionName"] = "override",
                ["node"] = "explicit-node",
                ["systemPromptFiles"] = new JsonArray(),
                ["forceModel"] = new JsonObject { ["effort"] = "medium" },
            }
        );
        Assert.True(response is JsonObject && response["error"] is null, response?.ToJsonString());
        var overridden = await f.Manager.RequiredAsync("target/override");
        Assert.Equal("explicit-node", f.Manager.CurrentNode(overridden));
        Assert.Equal("medium", overridden.Metadata().Effort);
        Assert.DoesNotContain(
            "selected creation memory",
            SessionWait.Text(
                overridden.Entry.Snapshot().AuthorityEnvelope["persistentMemorySnapshot"]
            )
        );
    }
}
