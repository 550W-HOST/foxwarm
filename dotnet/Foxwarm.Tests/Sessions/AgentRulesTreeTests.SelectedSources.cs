using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AgentRulesTreeTests
{
    [Fact]
    public async Task Foreign_Session_reparenting_cannot_manufacture_a_child_scoped_read_grant()
    {
        await using var f = await Fixture();
        var child = await ChildAgent(f, "child");
        var sibling = await ChildAgent(f, "sibling");
        await f.Manager.SetAgentRulesAsync(
            "child",
            Rules(
                """[{"action":"allow","tool":{"source":"builtin","name":"view_session"},"args":{"sessionId":{"session":{"relation":"child"}}}},{"action":"deny","tool":"view_session"}]"""
            )
        );
        var read = new JsonObject { ["sessionId"] = sibling.Id };
        Denied(await f.ToolAsync("view_session", read, child));
        var previous = sibling.Metadata().ParentSessionId;
        Denied(
            await f.ToolAsync(
                "session",
                new JsonObject
                {
                    ["action"] = "update-parent",
                    ["sessionId"] = sibling.Id,
                    ["parentSessionId"] = child.Id,
                },
                child
            )
        );
        Denied(
            await f.ToolAsync(
                "session",
                new JsonObject
                {
                    ["action"] = "update-parent",
                    ["sessionId"] = f.Owner.Id,
                    ["parentSessionId"] = child.Id,
                },
                child
            )
        );
        Assert.Equal(previous, sibling.Metadata().ParentSessionId);
        Denied(await f.ToolAsync("view_session", read, child));
        // A target and parent inside the subtree retain ordinary relationship behavior.
        var peer = await f.Manager.CreateNamedAsync("child", "peer", null, null);
        Successful(
            await f.ToolAsync(
                "session",
                new JsonObject
                {
                    ["action"] = "update-parent",
                    ["sessionId"] = peer.Id,
                    ["parentSessionId"] = child.Id,
                },
                child
            )
        );
        Successful(
            await f.ToolAsync("view_session", new JsonObject { ["sessionId"] = peer.Id }, child)
        );
    }

    [Fact]
    public async Task Memory_copy_rejects_foreign_sources_before_publication_and_allows_creator_ancestors()
    {
        await using var f = await Fixture();
        var child = await ChildAgent(f, "child");
        var sibling = await ChildAgent(f, "sibling");
        var source = Path.Combine(f.Manager.AgentDirectory("sibling"), "memory", "MEMORY.md");
        Successful(
            await f.ToolAsync(
                "write",
                new JsonObject
                {
                    ["filePath"] = source,
                    ["content"] = "foreign-memory-evidence",
                    ["overwrite"] = true,
                },
                sibling
            )
        );
        await f.Manager.SetAgentRulesAsync(
            "child",
            Rules(
                """[{"action":"allow","tool":"read","path":{"allWithin":"${agent.dir}"}},{"action":"deny","tool":"read"}]"""
            )
        );
        Denied(await f.ToolAsync("read", new JsonObject { ["filePath"] = source }, child));
        Denied(
            await f.ToolAsync(
                "create_agent",
                new JsonObject
                {
                    ["agentName"] = "copied",
                    ["sourceSessionId"] = sibling.Id,
                    ["inheritMemory"] = true,
                    ["convertSession"] = false,
                },
                child
            )
        );
        Assert.DoesNotContain("copied", f.Manager.Agents());
        Assert.False(Directory.Exists(Path.Combine(f.Work, "agents", "copied")));
        Assert.Null(f.Manager.Catalog.Get("copied/main"));
        Denied(await f.ToolAsync("read", new JsonObject { ["filePath"] = source }, child));
        var ancestor = Path.Combine(f.Manager.AgentDirectory("main"), "memory", "MEMORY.md");
        Successful(
            await f.ToolAsync(
                "write",
                new JsonObject
                {
                    ["filePath"] = ancestor,
                    ["content"] = "ancestor-memory-evidence",
                    ["overwrite"] = true,
                }
            )
        );
        Successful(
            await f.ToolAsync(
                "create_agent",
                new JsonObject
                {
                    ["agentName"] = "ancestor-copy",
                    ["sourceSessionId"] = f.Owner.Id,
                    ["inheritMemory"] = true,
                },
                child
            )
        );
        var copied = await f.Manager.RequiredAsync("ancestor-copy/main");
        var read = await f.ToolAsync(
            "read",
            new JsonObject
            {
                ["filePath"] = Path.Combine(
                    f.Manager.AgentDirectory(copied.Agent),
                    "memory",
                    "MEMORY.md"
                ),
            },
            copied
        );
        Successful(read);
        Assert.Contains("ancestor-memory-evidence", read!.ToJsonString());
        // The ancestor-copy exception cannot authorize identity transfer, including combined flags.
        foreach (var copy in new[] { false, true })
        {
            var name = copy ? "ancestor-combined" : "ancestor-convert";
            Denied(
                await f.ToolAsync(
                    "create_agent",
                    new JsonObject
                    {
                        ["agentName"] = name,
                        ["sourceSessionId"] = f.Owner.Id,
                        ["convertSession"] = true,
                        ["inheritMemory"] = copy,
                    },
                    child
                )
            );
            Assert.DoesNotContain(name, f.Manager.Agents());
            Assert.Equal("main", f.Owner.Agent);
        }
        // Selecting an unrelated existing source only for defaults remains supported.
        Successful(
            await f.ToolAsync(
                "create_agent",
                new JsonObject
                {
                    ["agentName"] = "defaults-only",
                    ["sourceSessionId"] = sibling.Id,
                },
                child
            )
        );
        Assert.False(
            File.Exists(
                Path.Combine(f.Manager.AgentDirectory("defaults-only"), "memory", "MEMORY.md")
            )
        );
    }
}
