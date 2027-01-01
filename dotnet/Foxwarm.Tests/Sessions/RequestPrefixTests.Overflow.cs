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

    [Theory]
    [InlineData(32000, true, false)]
    [InlineData(128000, true, true)]
    [InlineData(128000, false, false)]
    public async Task Oversized_history_recovers_on_continue_or_new_input(int limit, bool retry, bool explicitLimit)
    {
        using var temp = new TempDirectory();
        var sizes = new List<int>();
        await using var peer = new ScriptedResponsesSequenceServer(6, async (_, stream, request) =>
        {
            var tokens = CompactCandidateBuilder.Tokens(request.Body);
            sizes.Add(tokens);
            var plan = JsonNode.Parse(request.Body)!["input"]!.AsArray()[^1]!.ToString().Contains("sourceStart");
            if (tokens > 32000)
                await Send(stream, explicitLimit
                    ? $"request ({tokens} tokens) exceeds the available context size (32000 tokens)"
                    : "request exceeds the available context size", 400);
            else
                await Send(stream, Reply(plan ? SummarizeCandidates(request.Body) : null));
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, contextLimit: limit);
        var owner = await manager.CreateNamedAsync("main", "overflow", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await Append(owner, Text("Earlier task."));
        await AddExchange(owner, "old-result", 3);
        await AddExchange(owner, "tail-result", 4);
        var tailSeq = owner.Entry.Snapshot().History[^1].Sequence!.Value;
        if (retry)
            await owner.StartProcessing(retry: true).WaitAsync(TimeSpan.FromSeconds(20));
        else
            await Turn(owner);
        Assert.Equal(retry ? new[] { true, true, false, true, false }
            : new[] { true, true, false, false }, sizes.Select(size => size > 32000));
        if (retry)
        {
            Assert.DoesNotContain("tail-result-0", (await peer.RequestAt(1)).Body);
            Assert.Contains("historical tool response pruned", (await peer.RequestAt(sizes.Count - 1)).Body);
        }
        var original = Assert.Single(manager.ArchiveReader(owner.Id).ReadEffectiveMessagesRange(tailSeq, tailSeq));
        Assert.Contains("tail-result" + new string('z', 33000), original.Message.ToJsonString());
        Assert.Contains(owner.History(), row => row.ToJsonString().Contains("Synthetic completed reply."));
    }

    // The prompt and the tools of an ordinary Session here. They grow with the framework's own text,
    // so a limit that leaves room for a certain history is counted from them.
    private static async Task<int> PromptAndToolTokens()
    {
        using var temp = new TempDirectory();
        await using var manager = await CreateManager(temp.Path, new Uri("http://127.0.0.1:1"));
        var owner = await manager.CreateNamedAsync("main", "measured", null, null);
        return CompactCandidateBuilder.Tokens(SessionWait.Text(owner.Entry.Snapshot().AuthorityEnvelope["persistentMemorySnapshot"])!)
            + CompactCandidateBuilder.Tokens(manager.ModelDefinitions(owner).ToJsonText());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Eight_reads_finish_through_a_small_gateway(bool configured)
    {
        using var temp = new TempDirectory();
        var measured = await PromptAndToolTokens();
        var limit = measured + 17000;
        var sizes = new List<int>();
        await using var peer = new ScriptedResponsesSequenceServer(7, async (i, stream, request) =>
        {
            var tokens = CompactCandidateBuilder.Tokens(request.Body);
            sizes.Add(tokens);
            if (tokens > limit)
            {
                await Send(stream, $"This model's maximum context length is {limit} tokens.", 400);
                return;
            }
            if (i == 0)
            {
                var reads = Reads(8);
                reads["output"]!.AsArray().RemoveAt(8);
                reads["usage"] = new JsonObject { ["input_tokens"] = tokens };
                await Send(stream, Event(reads));
                return;
            }
            var planning = JsonNode.Parse(request.Body)!["input"]!.AsArray()[^1]!.ToString().Contains("sourceStart");
            await Send(stream, Reply(planning ? SummarizeCandidates(request.Body) : null));
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, contextLimit: configured ? limit : 128000);
        var owner = await manager.CreateNamedAsync("main", "large-batch", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await File.WriteAllTextAsync(Path.Combine(temp.Path, "work", "large"), new string('x', 27000));
        await Append(owner, Text(new string('y', 31000)));
        await Turn(owner);
        Assert.True(sizes[0] <= limit && sizes[1] > limit && sizes[^1] <= limit, string.Join(",", sizes));
        Assert.Contains(owner.History(), row => row.ToJsonString().Contains("Synthetic completed reply."));
        var result = Assert.Single(owner.History(), row => row["role"]?.ToString() == "tool");
        Assert.Equal(8, result["parts"]!.AsArray().Count);
    }

    [Theory]
    [InlineData(0, 1)]
    [InlineData(1, 2)]
    public async Task Persistent_rejection_without_a_compactable_prefix_stops_after_available_rewrites(int calls, int attempts)
    {
        using var temp = new TempDirectory();
        await using var peer = new ScriptedResponsesSequenceServer(4, (_, stream, _) => Send(stream, "prompt is too long", 400));
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, contextLimit: 32000);
        var owner = await manager.CreateNamedAsync("main", "empty", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        if (calls > 0)
        {
            await AddExchange(owner, "only-batch", calls);
            await owner.StartProcessing(retry: true).WaitAsync(TimeSpan.FromSeconds(10));
        }
        else
            await Turn(owner);
        Assert.Equal(attempts, peer.RequestCount);
        Assert.False(owner.Compactor.Active);
        Assert.Contains(owner.History(), row => row.ToJsonString().Contains("prompt is too long"));
    }

    [Theory]
    [InlineData("prompt is too long", 3)]
    [InlineData("unsupported parameter", 2)]
    public async Task Only_a_size_rejection_of_the_planner_allows_tail_recovery(string plannerError, int sends)
    {
        using var temp = new TempDirectory();
        await using var peer = new ScriptedResponsesSequenceServer(4, (index, stream, _) => index switch
        {
            0 => Send(stream, "prompt is too long", 400),
            1 => Send(stream, plannerError, 400),
            _ => Send(stream, Reply(null)),
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri);
        var owner = await PrewarmSession(manager);
        await AddExchange(owner, "recent", 2);
        await owner.StartProcessing(retry: true).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(sends, peer.RequestCount);
        var tool = Assert.Single(owner.History(), row => row["role"]?.ToString() == "tool");
        Assert.Equal(sends == 3, tool.ToJsonString().Contains("historical tool response pruned"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Rejection_joins_a_pending_manual_plan(bool planTooLong)
    {
        using var temp = new TempDirectory();
        var planning = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var normal = 0;
        var plans = 0;
        await using var peer = new ConcurrentResponsesServer(async (request, stream) =>
        {
            if (await AutomaticTitleRequests.AnswerAsync(stream, request))
                return;
            if (JsonNode.Parse(request.Body)!["input"]!.AsArray()[^1]!.ToString().Contains("sourceStart"))
            {
                Interlocked.Increment(ref plans);
                planning.TrySetResult();
                await release.Task;
                if (planTooLong)
                    await Send(stream, "prompt is too long", 400);
                else
                    await Send(stream, Reply(SummarizeCandidates(request.Body)));
                return;
            }
            if (Interlocked.Increment(ref normal) == 1)
            {
                await Send(stream, "prompt is too long", 400);
                release.TrySetResult();
            }
            else
                await Send(stream, Reply(null));
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, background: true);
        var owner = await PrewarmSession(manager);
        if (planTooLong)
            await AddExchange(owner, "recent", 2);
        try
        {
            Assert.True((await owner.Compactor.StartManualAsync()).Started);
            await planning.Task.WaitAsync(TimeSpan.FromSeconds(10));
            await Turn(owner);
            Assert.Equal(planTooLong ? 2 : 1, plans);
            Assert.Equal(2, normal);
            Assert.DoesNotContain(owner.History(), row => row.ToJsonString().Contains("prompt is too long"));
            if (planTooLong)
                Assert.Contains(owner.History(), row => row.ToJsonString().Contains("historical tool response pruned"));
            else
                Assert.Contains(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
        }
        finally { release.TrySetResult(); }
    }

    [Fact]
    public async Task Websocket_rejection_restarts_on_the_compacted_history()
    {
        using var temp = new TempDirectory();
        await using var peer = await WsPeer.StartAsync();
        peer.Exchange = (request, index, send) => send(index == 1
            ? JsonNode.Parse("""{"type":"error","error":{"code":"context_length_exceeded","message":"invalid"}}""")!.AsObject()
            : new JsonObject { ["type"] = "response.completed", ["response"] = ResponseBody(index == 2
                ? SummarizeCandidates(request.ToJsonString()) : null) });
        await using var manager = await CreateManager(temp.Path, peer.Uri, websocket: true);
        var owner = await PrewarmSession(manager);
        await Turn(owner);
        Assert.Equal(3, peer.Requests.Count);
        Assert.Contains(owner.History(), row => row.ToJsonString().Contains("Synthetic completed reply."));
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
