using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    [Fact]
    public async Task Fresh_results_trigger_planning_without_waiting_on_estimated_overflow()
    {
        using var temp = new TempDirectory();
        var planning = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var continued = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var normal = 0;
        await using var peer = new ConcurrentResponsesServer(async (request, stream) =>
        {
            if (await AutomaticTitleRequests.AnswerAsync(stream, request))
                return;
            if (JsonNode.Parse(request.Body)!["input"]!.AsArray()[^1]!.ToString().Contains("sourceStart"))
            {
                planning.TrySetResult();
                await release.Task;
                await Send(stream, Reply(SummarizeCandidates(request.Body)));
                return;
            }
            if (Interlocked.Increment(ref normal) == 1)
            {
                var reply = Reads(1);
                reply["usage"] = new JsonObject { ["input_tokens"] = 26000 };
                await Send(stream, Event(reply));
                return;
            }
            continued.TrySetResult();
            await release.Task;
            await Send(stream, Reply(null));
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, background: true, contextLimit: 32000);
        var owner = await manager.CreateNamedAsync("main", "threshold", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await Append(owner, Text(new string('a', 15000)));
        await File.WriteAllTextAsync(Path.Combine(temp.Path, "work", "large"), new string('界', 6800));
        await File.WriteAllTextAsync(Path.Combine(temp.Path, "work", "tiny"), "tiny-content");
        owner.Registry.TriggerOverride = _ => owner.StartProcessing();
        var turn = Turn(owner);
        try
        {
            await Task.WhenAll(planning.Task, continued.Task).WaitAsync(TimeSpan.FromSeconds(8));
        }
        finally
        {
            release.TrySetResult();
            await turn;
            await owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(10));
        }
    }

    private static async Task AddExchange(SessionOwner owner, string label, int count)
    {
        var calls = new JsonArray();
        var results = new JsonArray();
        for (var i = 0; i < count; i++)
        {
            var id = $"{label}-{i}";
            calls.Add(new JsonObject { ["functionCall"] = new JsonObject
            {
                ["name"] = "read", ["id"] = id, ["args"] = new JsonObject { ["filePath"] = id },
            }});
            results.Add(new JsonObject { ["functionResponse"] = new JsonObject
            {
                ["name"] = "read", ["tool_use_id"] = id,
                ["response"] = new JsonObject { ["output"] = label + new string('z', 33000) + label },
            }});
        }
        await Append(owner, new JsonObject { ["role"] = "model", ["parts"] = calls });
        await Append(owner, new JsonObject { ["role"] = "tool", ["parts"] = results });
    }

    [Fact]
    public async Task Rejected_planner_prefix_retries_with_shortened_tools_only_in_its_copy()
    {
        using var temp = new TempDirectory();
        await using var peer = new ScriptedResponsesSequenceServer(3, (i, stream, request) =>
            i < 2 ? Send(stream, "prompt is too long", 400) : Send(stream, Reply(SummarizeCandidates(request.Body))));
        await using var manager = await CreateManager(temp.Path, peer.BaseUri);
        var owner = await manager.CreateNamedAsync("main", "prefix", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await AddExchange(owner, "previous", 2);
        await AddExchange(owner, "recent", 1);
        Assert.True((await owner.Compactor.StartManualAsync(keepPercent: .2)).Started);
        await owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(12));
        Assert.Equal(3, peer.RequestCount);
        Assert.Contains("recent", (await peer.RequestAt(0)).Body);
        Assert.DoesNotContain("recent-0", (await peer.RequestAt(1)).Body);
        Assert.Contains("historical tool response pruned", (await peer.RequestAt(2)).Body);
        Assert.Contains(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
        Assert.Contains(owner.History(), row => row.ToJsonString().Contains("recent" + new string('z', 33000)));
    }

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
