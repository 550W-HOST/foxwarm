using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    private static JsonObject Reads(int large)
    {
        var output = new JsonArray();
        for (var i = 0; i <= large; i++)
            output.Add(new JsonObject
            {
                ["type"] = "function_call",
                ["call_id"] = $"read-{i}",
                ["name"] = "read",
                ["arguments"] = new JsonObject { ["filePath"] = i == large ? "tiny" : "large" }.ToJsonString(),
            });
        return new JsonObject { ["id"] = "read-files", ["output"] = output };
    }

    [Theory]
    [InlineData(1, 32000)]
    [InlineData(8, 32000)]
    [InlineData(8, 64000)]
    public async Task Batch_budget_preserves_small_results_and_spools_large_ones(int count, int limit)
    {
        using var temp = new TempDirectory();
        await using var peer = new ScriptedResponsesSequenceServer(2, (i, stream, _) =>
            Send(stream, Event(i == 0 ? Reads(count) : ResponseBody(null))));
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, contextLimit: limit);
        var owner = await manager.CreateNamedAsync("main", "batch", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var large = "start-content" + new string('界', 18000) + "end-content";
        await File.WriteAllTextAsync(Path.Combine(temp.Path, "work", "large"), large);
        await File.WriteAllTextAsync(Path.Combine(temp.Path, "work", "tiny"), "tiny-content");
        await Turn(owner);
        var tool = Assert.Single(owner.History(), row => row["role"]?.ToString() == "tool");
        var responses = tool["parts"]!.AsArray().Select(p => p!["functionResponse"]!["response"]!).ToArray();
        Assert.Equal(count + 1, responses.Length);
        Assert.Contains("tiny-content", ToolResponseFormatting.Format(responses[^1]));
        Assert.Null(responses[^1]["outputFullPath"]);
        Assert.InRange(responses.Sum(r => CompactCandidateBuilder.Tokens(ToolResponseFormatting.Format(r))), 1, limit / 4);
        foreach (var response in responses[..^1])
        {
            var displayed = ToolResponseFormatting.Format(response);
            Assert.Contains("start-content", displayed);
            Assert.Contains("end-content", displayed);
            Assert.Contains(large, await File.ReadAllTextAsync(response["outputFullPath"]!.ToString()));
        }
        Assert.Equal(2, peer.RequestCount);
    }
}
