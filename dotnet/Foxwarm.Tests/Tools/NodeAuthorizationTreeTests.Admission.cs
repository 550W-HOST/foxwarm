using System.Reflection;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class NodeAuthorizationTreeTests
{
    [Fact]
    public void Legacy_registry_without_tree_fields_keeps_credentials_and_roots_when_children_are_added()
    {
        using var temp = new TempDirectory();
        var registry = new ApprovedNodeRegistry(temp.Path);
        var credential = registry.Create("retained");
        registry.Create("other");
        var path = Path.Combine(temp.Path, "state", "nodes.json");
        // The pre-tree reader/writer stored approvedNodes and pendingPairings only.
        var old = Obj(File.ReadAllText(path));
        old.Remove("providerNodes");
        foreach (var row in old["approvedNodes"]!.AsObject())
            row.Value!.AsObject().Remove("parentNode");
        File.WriteAllText(path, old.ToJsonString());

        var upgraded = new ApprovedNodeRegistry(temp.Path);
        Assert.True(upgraded.Authenticate("retained", credential["authToken"]!.GetValue<string>()));
        Assert.Null(upgraded.Forest().Parent("retained"));
        Assert.Null(upgraded.Forest().Parent("other"));
        Assert.Equal(new[] { "retained" }, upgraded.Forest().Chain("retained"));
        upgraded.Create("child", "retained");

        var reopened = new ApprovedNodeRegistry(temp.Path);
        Assert.True(reopened.Authenticate("retained", credential["authToken"]!.GetValue<string>()));
        Assert.Equal(new[] { "child", "retained" }, reopened.Forest().Chain("child"));
        Assert.Null(reopened.Forest().Parent("other"));
        Assert.Throws<InvalidDataException>(() => reopened.Remove("retained"));
        Assert.Equal(3, reopened.ListApproved().Count);
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("broken")]
    public async Task Persisted_broken_ancestry_denies_real_removal_and_discovery_without_revoking_credentials(
        string parent
    )
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        var registry = new ApprovedNodeRegistry(data);
        var credential = registry.Create("broken");
        var path = Path.Combine(data, "state", "nodes.json");
        var document = Obj(await File.ReadAllTextAsync(path));
        document["approvedNodes"]!["broken"]!["parentNode"] = parent;
        await File.WriteAllTextAsync(path, document.ToJsonString());
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        await using var manager = new SessionManager(
            data,
            work,
            options,
            HostModels.ForTest(options)
        );
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "broken-tree", null, null);
        var definitions = Foxwarm.Nodes.NodeToolDefinitions.All();
        var tools = Foxwarm.Tools.SessionToolExecutor.CreateRegistry(
            definitions,
            manager.OutboundMcp,
            _ => work,
            manager.Nodes
        );
        var executor = new Foxwarm.Tools.SessionToolExecutor(
            new Foxwarm.Tools.WorkspaceTools(work),
            owner,
            manager,
            tools
        );
        Denied(
            await executor.ExecuteAsync(
                new JsonObject
                {
                    ["name"] = "node_remove",
                    ["args"] = Obj("""{"nodeId":"broken","cascade":true}"""),
                },
                default
            )
        );
        Assert.False(manager.ToolVisible(owner, "node", "read", node: "broken"));
        Assert.True(
            manager.Nodes.Registry.Authenticate(
                "broken",
                credential["authToken"]!.GetValue<string>()
            )
        );
        Assert.Single(manager.Nodes.Registry.ListApproved());
    }
}
