using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// R2 reconciliation with the whole legacy fence (isolated, isolatedNode, toolRules) and the
// parsed check of whether an Agent's own layer still restricts it.
public sealed partial class ToolAuthorizationEffectsTests
{

    [Fact]
    public async Task Real_R1_data_follows_tool_rules_changed_after_migration()
    {
        foreach (var boundExecAllowed in new[] { true, false })
        {
            using var temp = new TempDirectory();
            await Seed(temp.Path);
            var captured = await File.ReadAllTextAsync(
                Path.Combine(AppContext.BaseDirectory, "Tools", "Fixtures", "isolation-r1-apply-unedited.agents.json")
            );
            var legacy = JsonNode.Parse(captured)!;
            if (!boundExecAllowed)
                legacy["metadata"]!["alpha"]!["toolRules"]!.AsArray().Add(new JsonObject
                {
                    ["effect"] = "deny",
                    ["source"] = "node",
                    ["node"] = "bound-node",
                    ["tool"] = "exec",
                });
            await File.WriteAllTextAsync(AgentsPath(temp.Path), legacy.ToJsonString());
            await File.WriteAllTextAsync(
                Path.Combine(temp.Path, "data", "state", "installation.json"),
                """{"minimumReaderVersion":1}"""
            );
            await using (var manager = Manager(temp.Path))
            {
                await manager.LoadAsync();
                Assert.Equal("regenerated", SingleEntry(manager)["outcome"]!.GetValue<string>());
                // A regenerated layer no longer lists the retired search_tools name.
                Assert.DoesNotContain("\"search_tools\"", Row(manager)["rules"]!.ToJsonString());
                var (masterExec, boundExec, otherExec) = await NodeExecAuthority(manager, temp.Path);
                Assert.False(masterExec);
                Assert.Equal(boundExecAllowed, boundExec);
                Assert.False(otherExec);
                var owner = await manager.RequiredAsync("opaque");
                var execution = Executor(manager, owner, temp.Path);
                await using var mcp = execution.Mcp;
                Assert.True(
                    await Permits(manager, owner, execution.Files, "mcp", "t\"1é", "{}", "master", "srv+ü<x>&'")
                );
            }
            await using var restarted = Manager(temp.Path);
            await restarted.LoadAsync();
            Assert.Empty(restarted.StartupIsolationMigration!["agents"]!.AsArray());
            Assert.Null(Row(restarted)["legacyIsolation"]!["failClosed"]);
            Assert.Equal(boundExecAllowed, (await NodeExecAuthority(restarted, temp.Path)).BoundExec);
        }
    }
}
