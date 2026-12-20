using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.Vector;

namespace Foxwarm.Tests;

[Collection("Vector native")]
public sealed class VectorMainCallerTests
{
    internal static async Task<JsonObject> Recall(
        SessionManager manager,
        SessionOwner owner,
        JsonObject args
    )
    {
        var workspace = manager.IdentityWorkspace(owner)!.ToolDirectory;
        await using var mcp = new Foxwarm.McpClient(Foxwarm.Net.EgressPolicy.Unguarded, Path.Combine(workspace, ".vector-test-mcp"));
        var registry = SessionToolExecutor.CreateRegistry(
            new JsonArray(ArchiveRecallTool.Definition()),
            mcp,
            _ => workspace
        );
        var tools = new SessionToolExecutor(
            new WorkspaceTools(workspace),
            owner,
            manager,
            registry
        );
        tools.BeginTurn();
        return (
            await tools.ExecuteAsync(
                new JsonObject
                {
                    ["id"] = Guid.NewGuid().ToString("N"),
                    ["name"] = "recall",
                    ["args"] = args,
                },
                default
            )
        )!.AsObject();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Canonical_scope_fence_blocks_supported_cross_agent_move_leak_and_keeps_captured_lineage_and_admin_scope(
        bool child
    )
    {
        await using var f = await VectorFixture.CreateAsync();
        await using var manager = await f.ManagerAsync(child, lexical: true);
        await manager.CreateAgentAsync("origin", false);
        await manager.CreateAgentAsync("destination", false);
        var source = await manager.CreateNamedAsync("origin", "source", null, null);
        var caller = await manager.CreateNamedAsync("origin", "caller", null, null);
        await ForkClearLifecycleTests.AppendAsync(
            source,
            VectorFixture.Message("violet transferred authority marker")
        );
        await manager.ForceVectorIndexAsync(source);
        var before = await Recall(
            manager,
            caller,
            new() { ["vector_query"] = "violet", ["scope"] = "current-agent" }
        );
        Assert.Contains("transferred authority marker", before.ToJsonString());
        await manager.MoveIdentityAsync(
            caller,
            new JsonObject { ["sessionId"] = source.Id, ["newSessionId"] = "same-agent" }
        );
        Assert.Contains(
            "transferred authority marker",
            (
                await Recall(
                    manager,
                    caller,
                    new() { ["vector_query"] = "violet", ["scope"] = "current-agent" }
                )
            ).ToJsonString()
        );
        var fork = await manager.ForkAsync(source, "captured");
        var oldId = source.Id;
        await manager.MoveIdentityAsync(
            caller,
            new JsonObject
            {
                ["sessionId"] = source.Id,
                ["newAgentName"] = "destination",
                ["newSessionId"] = "moved",
            }
        );
        Assert.Equal("destination/moved", source.Id);
        Assert.Equal(source.Id, manager.ArchiveReader(oldId).CanonicalSessionId);
        var after = await Recall(
            manager,
            caller,
            new() { ["vector_query"] = "violet", ["scope"] = "current-agent" }
        );
        Assert.DoesNotContain("transferred authority marker", after.ToJsonString());
        // A Session of another Agent is searchable by ID like exact recall; policy governs it.
        var named = await Recall(
            manager,
            caller,
            new() { ["vector_query"] = "violet", ["sessionId"] = source.Id }
        );
        Assert.Contains("transferred authority marker", named.ToJsonString());
        // The fork copied the row into its active history; recall leaves those out.
        await RecallNavigationTests.ClearActiveAsync(fork);
        var inherited = await Recall(
            manager,
            fork,
            new() { ["vector_query"] = "violet", ["scope"] = "current-session" }
        );
        Assert.Contains("transferred authority marker", inherited.ToJsonString());
        var authorized = manager.ResolveVectorScope(caller, new() { ["scope"] = "current-agent" });
        var rejectedBeforeReload = await VectorRecall.SearchAsync(
            manager.Vector,
            _ =>
                throw new InvalidOperationException(
                    "Rejected sources must not reach Archive or stored-text fallback."
                ),
            "violet",
            5,
            authorized.Options,
            authorized.Scope,
            authorized.SessionId,
            sourceAllowed: id => manager.VectorCanonicalSourceAllowed(id, authorized.Options)
        );
        Assert.Empty(rejectedBeforeReload.Items);
        var admin = await manager.SearchVectorHistoryAsync("violet", 5, null, null);
        Assert.Contains("transferred authority marker", admin.ToJsonString());
        var exact = await Recall(
            manager,
            caller,
            new() { ["sessionId"] = source.Id, ["target"] = "msg#1" }
        );
        Assert.Contains("transferred authority marker", exact.ToJsonString());
        Assert.DoesNotContain(
            (await manager.Vector.SearchAsync("violet", 5, new(Agent: "destination"))).Hits,
            hit => hit["kind"]!.GetValue<string>() == "raw"
        );
        await manager.DeleteAsync(source.Id);
        Assert.Null(manager.Catalog.Get(source.Id));
        Assert.Equal(source.Id, manager.ArchiveReader(oldId).CanonicalSessionId);
        Assert.False(manager.VectorCanonicalSourceAllowed(oldId, authorized.Options));
        Assert.DoesNotContain(
            "transferred authority marker",
            (
                await Recall(
                    manager,
                    caller,
                    new() { ["vector_query"] = "violet", ["scope"] = "current-agent" }
                )
            ).ToJsonString()
        );
        Assert.Empty(
            (
                await VectorRecall.SearchAsync(
                    manager.Vector,
                    _ =>
                        throw new InvalidOperationException(
                            "Deleted foreign sources must not reach fallback."
                        ),
                    "violet",
                    5,
                    authorized.Options,
                    authorized.Scope,
                    authorized.SessionId,
                    sourceAllowed: id =>
                        manager.VectorCanonicalSourceAllowed(id, authorized.Options)
                )
            ).Items
        );
        Assert.Contains(
            "transferred authority marker",
            (
                await Recall(
                    manager,
                    fork,
                    new() { ["vector_query"] = "violet", ["scope"] = "current-session" }
                )
            ).ToJsonString()
        );
    }
}
