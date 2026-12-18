using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    private const string SimpleSection = "--- SIMPLE MODE ---";

    [Fact]
    public async Task Simple_mode_section_reaches_only_default_agent_top_level_sessions_and_stays_stable()
    {
        using var temp = new TempDirectory();
        var captures = new List<JsonObject>();
        await using var peer = new ScriptedResponsesSequenceServer(
            9,
            async (_, stream, captured) =>
            {
                lock (captures)
                    captures.Add(JsonNode.Parse(captured.Body)!.AsObject());
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes(Reply(null))
                );
            }
        );
        await using var manager = await CreateManager(temp.Path, peer.BaseUri);
        var settings = Path.Combine(temp.Path, "data", "state", "webui.json");
        await File.WriteAllTextAsync(settings, "{\"mode\":\"simple\"}");
        await manager.CreateAgentAsync("helper", createMainSession: false);

        var topic = await manager.CreateNamedAsync("main", "topic", null, null);
        var child = await manager.CreateUserChildAsync("main", "child", topic.Id);
        var other = await manager.CreateNamedAsync("helper", "other", null, null);
        foreach (var owner in new[] { topic, child, other })
            owner.Registry.TriggerOverride = _ => Task.CompletedTask;

        // Two ordinary turns of the topic: the section is present and the prefix is extended.
        await Turn(topic);
        await Turn(topic);
        await Turn(child);
        await Turn(other);
        Assert.Equal(4, captures.Count);
        var (first, second, childRequest, otherRequest) = (
            captures[0],
            captures[1],
            captures[2],
            captures[3]
        );
        Assert.Contains(SimpleSection, Instructions(first));
        Assert.Equal(Instructions(first), Instructions(second));
        var firstInput = first["input"]!.AsArray();
        var secondInput = second["input"]!.AsArray();
        Assert.True(secondInput.Count > firstInput.Count);
        for (var index = 0; index < firstInput.Count; index++)
            Assert.True(
                JsonNode.DeepEquals(firstInput[index], secondInput[index]),
                $"input item {index} changed between ordinary turns"
            );
        // The section follows the framework base and keeps it byte-identical.
        var withSection = Instructions(first);
        var baseEnd = withSection.IndexOf(
            "</memory_file>",
            withSection.IndexOf(FrameworkPrompt.FileName, StringComparison.Ordinal),
            StringComparison.Ordinal
        );
        Assert.True(
            baseEnd > 0 && withSection.IndexOf(SimpleSection, StringComparison.Ordinal) > baseEnd
        );
        Assert.DoesNotContain(SimpleSection, Instructions(childRequest));
        Assert.DoesNotContain(SimpleSection, Instructions(otherRequest));

        // The mode is read when a snapshot is built, never per request: changing the setting
        // alone leaves the next request's prompt unchanged, even for an active topic.
        await File.WriteAllTextAsync(settings, "{\"mode\":\"full\"}");
        await Turn(topic);
        Assert.Equal(Instructions(first), Instructions(captures[4]));

        // Only a natural snapshot rebuild adopts the current mode; ordinary turns then keep it.
        await manager.RefreshSnapshotAsync(topic);
        await Turn(topic);
        await Turn(topic);
        Assert.DoesNotContain(SimpleSection, Instructions(captures[5]));
        Assert.Equal(Instructions(captures[5]), Instructions(captures[6]));
        Assert.Equal(
            Instructions(first).Replace(SimpleModeSectionText(Instructions(first)), ""),
            Instructions(captures[5])
        );

        // Switching back to simple mode waits for the next rebuild too.
        await File.WriteAllTextAsync(settings, "{\"mode\":\"simple\"}");
        await Turn(topic);
        Assert.Equal(Instructions(captures[5]), Instructions(captures[7]));
        await manager.RefreshSnapshotAsync(topic);
        await Turn(topic);
        Assert.Equal(Instructions(first), Instructions(captures[8]));
    }

    // The section's memory block as it appears in a prompt; removing it leaves the full-mode prompt.
    private static string SimpleModeSectionText(string prompt)
    {
        var start = prompt.IndexOf(SimpleSection, StringComparison.Ordinal);
        Assert.True(start >= 0);
        var open = prompt.LastIndexOf(
            "\n<memory_file agent=framework",
            start,
            StringComparison.Ordinal
        );
        Assert.Contains(AgentMemory.SimpleModeFileName, prompt[open..start]);
        const string close = "\n</memory_file>";
        var end = prompt.IndexOf(close, start, StringComparison.Ordinal) + close.Length;
        return prompt[open..end];
    }
}
