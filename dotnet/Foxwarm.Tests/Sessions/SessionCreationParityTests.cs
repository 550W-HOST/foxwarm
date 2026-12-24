using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class SessionCreationParityTests
{
    [Fact]
    public async Task Unset_settings_follow_the_catalog_and_creation_consumes_child_defaults_once()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        RegisterAgentTools(f);
        var original = f.Configuration.Capture();
        var originalState = f.Owner.Entry.Snapshot();
        Assert.Null(original.Select(originalState).RequestedEffort);
        const string yaml = """
            default: local
            defaultEffort: low
            defaultChildModel: worker
            defaultChildEffort: none
            providers:
              local: {model: wire}
              other: {model: fast, effort: {allowed: [none, medium], default: medium}}
              worker: other
            """;
        await f.Configuration.SaveAsync(new() { ["yaml"] = yaml });
        var catalog = f.Configuration.Capture();
        Assert.Equal("low", catalog.Select(originalState).RequestedEffort);
        Assert.Null(original.Select(originalState).RequestedEffort);
        var dto = f.Owner.BuildDto();
        Assert.Null(dto["effort"]);
        Assert.Null(dto["childModelDefault"]);
        Assert.Null(dto["childEffortDefault"]);
        Assert.Equal("low", (string?)dto["effectiveEffort"]);
        Assert.Equal("global", (string?)dto["childModelPolicySource"]);
        Assert.Equal("worker", (string?)dto["effectiveChildModelKey"]);
        Assert.Equal("none", (string?)dto["effectiveChildEffort"]);
        var suggestion = new JsonObject { ["modelId"] = "local", ["effort"] = "high" };
        var result = await f.ToolAsync("create_session", new JsonObject
        {
            ["agentName"] = "main",
            ["sessionName"] = "created",
            ["model"] = suggestion,
        });
        Assert.Null(result?["error"]);
        var created = await f.Manager.RequiredAsync("created");
        Assert.Equal("worker", created.Metadata().Model);
        Assert.Equal("none", created.Metadata().Effort);
        Assert.Null(created.Metadata().ChildModel);
        Assert.Null(created.Metadata().ChildEffort);

        var settings = SessionModelSettings.Normalize(new(), new()
        {
            ["childModelDefault"] = "local",
            ["childEffortDefault"] = "high",
        }, catalog);
        var plan = f.Manager.PlanCreationModel(settings, null, suggestion);
        Assert.Equal(("local/wire", "high"), plan.Inherited);
        var forced = new JsonObject { ["modelId"] = "other", ["effort"] = "medium" };
        Assert.True(JsonNode.DeepEquals(forced, f.Manager.PlanCreationModel(settings, forced, suggestion).Force));
        Assert.Throws<InvalidDataException>(() => SessionModelSettings.Normalize(new(),
            new() { ["childEffortDefault"] = "high" }, catalog));
        Assert.Equal("medium", catalog.Select(new JsonObject { ["model"] = "worker" }).EffectiveEffort);
        var updated = yaml.Replace("defaultEffort: low", "defaultEffort: max")
            .Replace("defaultChildEffort: none", "");
        await f.Configuration.SaveAsync(new() { ["yaml"] = updated });
        Assert.Equal("max", (string?)f.Owner.BuildDto()["effectiveEffort"]);
        Assert.Equal("medium", (string?)f.Owner.BuildDto()["effectiveChildEffort"]);
        Assert.Equal("none", (string?)created.BuildDto()["effectiveEffort"]);
        Assert.Null(f.Manager.PlanCreationModel(new(), null, suggestion).Force);
        Assert.Throws<InvalidDataException>(() => f.Configuration.PreviewEffective(
            yaml.Replace("defaultEffort: low", "defaultEffort: fast")));
        var missing = yaml.Replace("defaultChildModel: worker", "defaultChildModel: unknown");
        await f.Configuration.SaveAsync(new() { ["yaml"] = missing });
        Assert.Null(f.Configuration.Capture().DefaultChildModel);
        Assert.Equal("local/wire", (string?)f.Owner.BuildDto()["effectiveChildModelKey"]);
        Assert.Equal("unknown", (string?)f.Configuration.PreviewEffective(missing)["ignoredDefaultChildModel"]);
        Assert.Equal("model", f.Manager.PlanCreationModel(new(), null, suggestion).ModelSource);
    }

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
