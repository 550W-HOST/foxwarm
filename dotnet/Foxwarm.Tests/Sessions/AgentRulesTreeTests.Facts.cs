using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class AgentRulesTreeTests
{
    [Theory]
    [InlineData("{\"broken\":{\"createdBy\":\"missing\"}}")]
    [InlineData("{\"broken\":{\"createdBy\":\"other\"},\"other\":{\"createdBy\":\"broken\"}}")]
    [InlineData("{\"broken\":{\"rules\":[{\"action\":\"deny\",\"agent\":\"broken\"}]}}")]
    public async Task Invalid_persisted_creator_authority_rejects_execution_and_discovery(
        string metadata
    )
    {
        using var temp = new TempDirectory();
        var paths = HostPaths.ForDataRoot(temp.Path, temp.Path, environment: _ => null);
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        Directory.CreateDirectory(Path.Combine(paths.AgentsRoot, "broken"));
        Directory.CreateDirectory(Path.Combine(paths.AgentsRoot, "other"));
        await File.WriteAllTextAsync(Path.Combine(temp.Path, "state", "agents.json"), metadata);
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "",
            "",
            "",
            713
        );
        await using var manager = new SessionManager(
            temp.Path,
            paths.AgentsRoot,
            options,
            HostModels.ForTest(options),
            hostPaths: paths
        );
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("broken", "main", null, null);
        Assert.False(manager.ToolVisible(owner, "node", "exec", node: "master"));
        Assert.False(manager.ToolVisible(owner, "builtin", "ctl"));
        Assert.Equal(
            new[] { "edit", "exec", "read", "write" },
            manager
                .ModelDefinitions(owner)
                .Select(definition => SessionWait.Text(definition?["name"]))
                .Order(StringComparer.Ordinal)
        );
        var invalidAuthority = await Assert.ThrowsAsync<InvalidDataException>(() =>
            manager.AuthorizeToolAsync(
                owner,
                new("skill", "builtin", "skill", new JsonObject { ["action"] = "list" }),
                null,
                default
            )
        );

        var directory = Path.Combine(paths.AgentsRoot, "broken");
        var definitions = WorkspaceTools.Definitions();
        foreach (var definition in UnifiedToolDefinitions.All())
            definitions.Add(definition?.DeepClone());
        var registry = SessionToolExecutor.CreateRegistry(
            definitions,
            manager.OutboundMcp,
            _ => directory,
            manager.Nodes,
            manager.NodeProviders
        );
        foreach (var unified in new[] { false, true })
        {
            var path = Path.Combine(directory, unified ? "unified.txt" : "direct.txt");
            var args = new JsonObject { ["filePath"] = path, ["content"] = "must not be written" };
            var executor = new SessionToolExecutor(
                new WorkspaceTools(directory),
                owner,
                manager,
                registry
            );
            executor.BeginTurn();
            var response = await executor.ExecuteAsync(
                new JsonObject
                {
                    ["id"] = Guid.NewGuid().ToString("N"),
                    ["name"] = unified ? "ctl" : "write",
                    ["args"] = unified
                        ? CtlTestArgs.Unified(
                            new JsonObject { ["toolId"] = "node:master/write", ["args"] = args }
                        )
                        : args,
                },
                default
            );
            Assert.NotNull(response?.FailureMessage());
            Assert.Equal(invalidAuthority.Message, response?.FailureMessage());
            Assert.False(File.Exists(path));
        }
    }
}
