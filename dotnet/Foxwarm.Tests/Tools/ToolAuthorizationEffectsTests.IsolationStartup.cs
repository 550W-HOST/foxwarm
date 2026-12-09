using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// R2: legacy isolation is migrated at startup and no longer enforced.
public sealed partial class ToolAuthorizationEffectsTests
{
    private static JsonObject Row(SessionManager manager, string agent = "alpha") =>
        manager.AgentMetadataSnapshot[agent]!.AsObject();

    private static string? CurrentNode(SessionOwner owner) =>
        owner.Entry.WithState(state => SessionWait.Text(state.AuthorityEnvelope["currentNode"]));

    private static string Digest(JsonArray rules) => new IsolationMigrationPlan(rules, [], []).Digest;

    private static async Task<bool> PermitsBuiltin(
        SessionManager manager,
        SessionOwner owner,
        string root,
        string name,
        string args
    )
    {
        var execution = Executor(manager, owner, root);
        await using var mcp = execution.Mcp;
        try
        {
            return await Permits(manager, owner, execution.Files, "builtin", name, args);
        }
        catch (InvalidDataException)
        {
            // A corrupt creator chain cannot be evaluated; authorization fails closed.
            return false;
        }
    }

    [Fact]
    public async Task Startup_migrates_a_pre_R1_isolated_Agent_before_work_and_keeps_the_fence()
    {
        using var temp = new TempDirectory();
        await Seed(temp.Path, Obj(MigrationIsolation));
        await using (var manager = Manager(temp.Path))
        {
            await manager.LoadAsync();
            var row = Row(manager);
            Assert.True(JsonNode.DeepEquals(LayerFor(MigrationIsolation), row["rules"]));
            var marker = row["legacyIsolation"]!.AsObject();
            Assert.Equal(
                IsolationMigrationRules.GeneratorVersion,
                marker["generator"]!.GetValue<int>()
            );
            Assert.True(marker["automatic"]!.GetValue<bool>());
            Assert.True(marker["placementSettled"]!.GetValue<bool>());
            Assert.Equal(Digest(row["rules"]!.AsArray()), marker["rulesDigest"]!.GetValue<string>());
            Assert.Null(marker["failClosed"]);
            Assert.False(row["inheritable"]!.GetValue<bool>());
            Assert.Equal("bound-node", row["defaultNode"]!.GetValue<string>());
            // The legacy fields stay unchanged as the downgrade fence.
            Assert.True(row["isolated"]!.GetValue<bool>());
            Assert.Equal("bound-node", row["isolatedNode"]!.GetValue<string>());
            Assert.Equal(6, row["toolRules"]!.AsArray().Count);
            // Sessions that ran on the bound Node through the retired fallback record it.
            Assert.Equal("bound-node", CurrentNode(await manager.RequiredAsync("opaque")));
            Assert.Equal("bound-node", CurrentNode(await manager.RequiredAsync("direct")));
            Assert.Null(CurrentNode(await manager.RequiredAsync("foreign")));

            var report = manager.StartupIsolationMigration!;
            var entry = report["agents"]!.AsArray().Single()!;
            Assert.Equal("alpha", entry["agent"]!.GetValue<string>());
            Assert.Equal("migrated", entry["outcome"]!.GetValue<string>());
            Assert.NotEmpty(entry["notes"]!.AsArray());
            var placement = report["placement"]!.AsArray().Single()!;
            Assert.Equal(2, placement["materializedSessions"]!.AsArray().Count);
            Assert.NotNull(manager.IsolationMigrationInventory()["startup"]);

            await AssertParity(manager, temp.Path, "startup");
            var opaque = await manager.RequiredAsync("opaque");
            Assert.False(
                await PermitsBuiltin(
                    manager,
                    opaque,
                    temp.Path,
                    "session",
                    """{"action":"status","sessionId":"outside"}"""
                )
            );
            Assert.False(
                await PermitsBuiltin(
                    manager,
                    opaque,
                    temp.Path,
                    "session",
                    """{"sessionId":"kid"}"""
                )
            );
            Assert.True(
                await PermitsBuiltin(
                    manager,
                    opaque,
                    temp.Path,
                    "session",
                    """{"action":"status","sessionId":"self"}"""
                )
            );
        }

        // A restart finds nothing left to migrate and leaves the catalog unchanged.
        var before = await File.ReadAllTextAsync(
            Path.Combine(temp.Path, "data", "state", "agents.json")
        );
        await using var restarted = Manager(temp.Path);
        await restarted.LoadAsync();
        Assert.Empty(restarted.StartupIsolationMigration!["agents"]!.AsArray());
        Assert.Empty(restarted.StartupIsolationMigration!["placement"]!.AsArray());
        Assert.Equal(
            before,
            await File.ReadAllTextAsync(Path.Combine(temp.Path, "data", "state", "agents.json"))
        );
    }
}
