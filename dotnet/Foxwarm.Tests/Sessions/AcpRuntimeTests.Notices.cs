using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AcpRuntimeTests
{
    // Plays one run that answers its prompt and returns the prompt's text blocks.
    private static async Task<List<string>> PromptTextsAsync(
        AcpRuntimeFixture f,
        string? input,
        bool fail = false
    )
    {
        JsonObject? prompt = null;
        var resume = f.Checkpoint["sessionId"] is not null;
        await f.RunAsync(
            input,
            async peer =>
            {
                await (resume ? peer.OpenAsync() : peer.OpenAsync("s"));
                prompt = await peer.NextAsync("session/prompt");
                if (fail)
                    await peer.ChunkAsync("s", "⚠ quota exhausted\n");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn(usage: !fail));
            }
        );
        return prompt!["params"]!["prompt"]!
            .AsArray()
            .Select(block => SessionWait.Text(block?["text"]) ?? "")
            .ToList();
    }

    private static bool NodeNotice(string text, string oldNode, string newNode) =>
        text.StartsWith(
            "<foxwarm-system kind=\"session-settings-changed\"",
            StringComparison.Ordinal
        )
        && text.Contains($"oldNode=\"{oldNode}\"", StringComparison.Ordinal)
        && text.Contains($"newNode=\"{newNode}\"", StringComparison.Ordinal);

    [Fact]
    public async Task A_Node_change_between_runs_is_announced_once_with_the_next_input()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var first = await PromptTextsAsync(f, "first input");
        Assert.Null(f.Failure);
        Assert.DoesNotContain(first, text => text.Contains("session-settings-changed"));

        await f.Owner.Entry.SaveLane.CommitNodeAsync("other-node");
        var second = await PromptTextsAsync(f, "second input");
        Assert.Null(f.Failure);
        var input = second.FindIndex(text => text.Contains("second input"));
        var notice = second.FindIndex(text => NodeNotice(text, "master", "other-node"));
        Assert.True(input >= 0 && notice > input, string.Join("\n", second));
        // The notice is a persisted row, submitted once.
        Assert.Single(
            f.Owner.Entry.Snapshot().History.Materialize(),
            row => row.ToJsonString().Contains("session-settings-changed")
        );
        var third = await PromptTextsAsync(f, "third input");
        Assert.DoesNotContain(third, text => text.Contains("session-settings-changed"));

        // With no new input, the notice accompanies Continue rather than replacing it.
        await PromptTextsAsync(f, "fourth input", fail: true);
        Assert.Equal("interrupted", f.Checkpoint["status"]!.GetValue<string>());
        await f.Owner.Entry.SaveLane.CommitNodeAsync("master");
        var resumed = await PromptTextsAsync(f, null);
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
        Assert.Contains(resumed, text => NodeNotice(text, "other-node", "master"));
        Assert.Contains(resumed, text => text == ExternalSessionDriver.ContinueText);
        Assert.DoesNotContain(resumed, text => text.Contains("fourth input"));
    }

    [Fact]
    public async Task A_Node_the_agent_selected_is_known_and_a_later_switch_is_announced()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await f.Owner.Entry.SaveLane.CommitNodeAsync("other-node");
        await f.RunAsync(
            "select master",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                var result = await InboundMcpFixture.CallAsync(
                    mcp,
                    "ctl",
                    new JsonObject
                    {
                        ["command"] = "node select master",
                        ["summary"] = "Select master",
                    }
                );
                Assert.NotEqual(true, result["isError"]?.GetValue<bool>());
                Assert.Contains("master", result.ToJsonString());
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Equal(
            "master",
            SessionManager.ResolveExecutionNode(f.Owner.Entry.Snapshot().AuthorityEnvelope)
        );
        // The agent's own selection is not narrated back to it.
        Assert.DoesNotContain(
            await PromptTextsAsync(f, "next input"),
            text => text.Contains("session-settings-changed")
        );
        // A user switch after it is.
        await f.Owner.Entry.SaveLane.CommitNodeAsync("other-node");
        Assert.Contains(
            await PromptTextsAsync(f, "after the switch"),
            text => NodeNotice(text, "master", "other-node")
        );
    }

    [Fact]
    public async Task An_outside_cwd_change_is_announced_and_the_agents_own_is_not()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var outside = Path.Combine(f.Main.Manager.AgentDirectory("main"), "outside");
        var own = Path.Combine(f.Main.Manager.AgentDirectory("main"), "own");
        Directory.CreateDirectory(outside);
        Directory.CreateDirectory(own);
        await PromptTextsAsync(f, "first input");

        // A cwd set in the WebUI is announced with the next input.
        await f.Owner.UpdateCwdAsync(outside);
        var second = await PromptTextsAsync(f, "second input");
        Assert.Single(second, text => text.Contains("session-settings-changed"));
        Assert.Contains(
            second,
            text => text.Contains($"oldCwd=\"\" newCwd=\"{outside}\"", StringComparison.Ordinal)
        );

        // The agent's own exec cwd reaches it in the tool result only.
        await f.RunAsync(
            "change directory",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync();
                var prompt = await peer.NextAsync("session/prompt");
                var result = await InboundMcpFixture.CallAsync(
                    mcp,
                    "exec",
                    new JsonObject
                    {
                        ["command"] = "true",
                        ["cwd"] = own,
                        ["summary"] = "Change directory",
                    }
                );
                Assert.Contains("SESSION CWD CHANGED", result.ToJsonString());
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Equal(own, SessionWait.Text(f.Owner.Entry.Snapshot().AuthorityEnvelope["cwd"]));
        Assert.DoesNotContain(
            await PromptTextsAsync(f, "next input"),
            text => text.Contains("session-settings-changed")
        );

        // A Node switch that also clears the cwd gives one row with both changes.
        await f.Owner.Entry.SaveLane.CommitNodeAsync("other-node");
        var switched = await PromptTextsAsync(f, "after the switch");
        var notice = Assert.Single(switched, text => text.Contains("session-settings-changed"));
        Assert.True(NodeNotice(notice, "master", "other-node"), notice);
        Assert.Contains($"oldCwd=\"{own}\" newCwd=\"\"", notice);
    }

    [Fact]
    public async Task The_agents_own_cwd_change_keeps_an_outside_Node_change_pending()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var own = Path.Combine(f.Main.Manager.AgentDirectory("main"), "own");
        Directory.CreateDirectory(own);
        await f.Owner.Entry.SaveLane.CommitNodeAsync("other-node");
        await PromptTextsAsync(f, "first input");
        await f.RunAsync(
            "change directory",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync();
                var prompt = await peer.NextAsync("session/prompt");
                // The user switches Node during the run; the agent then sets a cwd itself.
                await f.Owner.Entry.SaveLane.CommitNodeAsync("master", clearCwd: false);
                var result = await InboundMcpFixture.CallAsync(
                    mcp,
                    "exec",
                    new JsonObject
                    {
                        ["command"] = "true",
                        ["cwd"] = own,
                        ["summary"] = "Change directory",
                    }
                );
                Assert.Contains("SESSION CWD CHANGED", result.ToJsonString());
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        var next = await PromptTextsAsync(f, "next input");
        var notice = Assert.Single(next, text => text.Contains("session-settings-changed"));
        Assert.True(NodeNotice(notice, "other-node", "master"), notice);
        Assert.DoesNotContain("newCwd", notice);
    }

    [Fact]
    public async Task A_new_context_after_Clear_starts_without_a_Node_notice()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await PromptTextsAsync(f, "first input");
        Assert.True((await f.Main.Manager.ClearAsync(f.Owner)).Cleared);
        Assert.Null(f.Owner.Entry.Snapshot().Meta["lastRuntimeNode"]);
        Assert.Null(f.Owner.Entry.Snapshot().Meta["lastRuntimeCwd"]);
        await f.Owner.Entry.SaveLane.CommitNodeAsync("other-node");
        var fresh = await PromptTextsAsync(f, "after Clear");
        Assert.DoesNotContain(fresh, text => text.Contains("session-settings-changed"));
        // The new context learns its Node from its opening tag.
        Assert.Contains(
            fresh,
            text =>
                text.StartsWith("<foxwarm-system kind=\"session\"", StringComparison.Ordinal)
                && text.Contains("currentNode=\"other-node\"", StringComparison.Ordinal)
        );
    }
}
