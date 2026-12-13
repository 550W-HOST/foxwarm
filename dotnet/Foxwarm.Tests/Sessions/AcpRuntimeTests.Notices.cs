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
}
