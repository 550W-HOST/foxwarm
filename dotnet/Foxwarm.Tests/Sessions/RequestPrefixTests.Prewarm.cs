using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    private static async Task<SessionOwner> PrewarmSession(SessionManager manager)
    {
        var owner = await manager.CreateNamedAsync("main", "prewarm", null, null);
        // Turn explicitly starts and awaits the processor. An ingress-triggered second
        // processor can win the claim and leave Turn awaiting the losing no-op instead.
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        for (var i = 0; i < 8; i++)
            await Append(owner, Text($"source {i} " + new string('a', 2500), i % 2 == 0 ? "user" : "model"));
        await Append(owner, Text("retained row"));
        return owner;
    }

    private static void AssertWarmPrefix(JsonObject warm, JsonObject normal)
    {
        Assert.Equal(16, warm["max_output_tokens"]!.GetValue<int>());
        Assert.NotEqual(16, normal["max_output_tokens"]!.GetValue<int>());
        foreach (var key in new[] { "instructions", "tools", "tool_choice", "reasoning", "prompt_cache_key", "model" })
            Assert.Equal(warm[key]?.ToJsonString(), normal[key]?.ToJsonString());
        var prefix = warm["input"]!.AsArray();
        Assert.Contains("[CTX-BLOCK", prefix.ToJsonString());
        Assert.Contains("retained row", prefix.ToJsonString());
        Assert.True(prefix.Count < normal["input"]!.AsArray().Count);
        for (var index = 0; index < prefix.Count; index++)
            Assert.Equal(prefix[index]!.ToJsonString(), normal["input"]![index]!.ToJsonString());
    }

    [Theory]
    [InlineData("off", false, false)]
    [InlineData("busy", true, false)]
    [InlineData("always", false, false)]
    [InlineData("always", true, true)]
    public async Task Idle_compact_prewarms_only_in_always_mode(string mode, bool background, bool websocket)
    {
        using var temp = new TempDirectory();
        var requests = new List<JsonObject>();
        JsonObject Respond(JsonObject body)
        {
            requests.Add(body);
            if (requests.Count == 1)
                return ResponseBody(SummarizeCandidates(body.ToJsonString()));
            var reply = ResponseBody(null);
            if ((int?)body["max_output_tokens"] == 16)
            {
                reply["output"] = new JsonArray(new JsonObject
                {
                    ["type"] = "function_call", ["call_id"] = "discard-me", ["name"] = "write",
                    ["arguments"] = "{}",
                });
                reply["usage"] = new JsonObject { ["input_tokens"] = 4567, ["output_tokens"] = 1 };
            }
            return reply;
        }
        await using var ws = websocket ? await WsPeer.StartAsync((wire, _) => Respond(wire)) : null;
        await using var peer = websocket ? null : new ScriptedResponsesSequenceServer(3, (_, stream, request) =>
            Send(stream, Event(Respond(JsonNode.Parse(request.Body)!.AsObject()))));
        await using var manager = await CreateManager(temp.Path, ws?.Uri ?? peer!.BaseUri,
            background: background, websocket: websocket, hostedTools: true, messageEffort: true, prewarm: mode);
        var owner = await PrewarmSession(manager);
        if (mode == "always")
        {
            // At the next normal adoption, the first effort update will retain the old
            // top-level effort. No such update should enter history during prewarm.
            owner.Entry.WithState(state => state.Meta["lastEffectiveRequest"] =
                new EffectiveRequestSelection("synthetic/wire", "master", "high").ToJson());
            await owner.UpdateSettingsAsync(new JsonObject { ["effort"] = "low" }, false);
        }
        Assert.True((await owner.Compactor.StartManualAsync()).Started);
        await owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(10));
        await owner.DrainForegroundAsync();
        Assert.Contains(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
        Assert.Equal(mode == "always" ? 2 : 1, requests.Count);
        await Turn(owner);
        if (mode != "always")
        {
            Assert.Equal(2, requests.Count);
            return;
        }
        Assert.Equal(3, requests.Count);
        AssertWarmPrefix(requests[1], requests[2]);
        Assert.Equal("high", (string?)requests[1]["reasoning"]?["effort"]);
        Assert.DoesNotContain("configuration_update", requests[1]["input"]!.ToJsonString());
        Assert.Contains("configuration_update", requests[2]["input"]!.ToJsonString());
        Assert.DoesNotContain("discard-me", requests[2].ToJsonString());
        Assert.Single(await manager.Journal.ListAsync(owner.Id, "compact-prewarm", null, null, 10));
        var usage = Assert.Single(manager.Journal.QueryUsage([0, 9999999999999], "purpose", bySession: true),
            cell => cell.Key == "compact-prewarm");
        Assert.Equal(owner.Id, usage.SessionId);
        Assert.Equal(4567, usage.InputTokens);
        Assert.Equal(1, usage.OutputTokens);
    }

    [Theory]
    [InlineData(false, "always", 3)]
    [InlineData(true, "always", 3)]
    [InlineData(true, "busy", 2)]
    public async Task A_sealed_turn_is_idle_even_while_the_processor_is_busy(bool background, string mode, int count)
    {
        using var temp = new TempDirectory();
        await using var peer = new ScriptedResponsesSequenceServer(3, async (index, stream, request) =>
        {
            var reply = ResponseBody(index == 1 ? SummarizeCandidates(request.Body) : null);
            if (index == 0)
                reply["usage"] = new JsonObject { ["input_tokens"] = 190000, ["output_tokens"] = 1 };
            await Send(stream, Event(reply));
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, background: background, prewarm: mode);
        var owner = await PrewarmSession(manager);
        await Turn(owner);
        await owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Contains(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
        Assert.Equal(count, peer.RequestCount);
        if (count == 3)
            Assert.Contains("compact-completed", (await peer.RequestAt(2)).Body);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Idle_prewarm_is_detached_and_cancelled_by_stop_or_shutdown(bool shutdown)
    {
        using var temp = new TempDirectory();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var peer = new ScriptedResponsesSequenceServer(2, async (index, stream, request) =>
        {
            if (index == 0)
                await Send(stream, Reply(SummarizeCandidates(request.Body)));
            else
                await release.Task;
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, prewarm: "always");
        var owner = await PrewarmSession(manager);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        try
        {
            Assert.True((await owner.Compactor.StartManualAsync()).Started);
            await peer.RequestAt(1).WaitAsync(timeout.Token);
            while (owner.Compactor.Active)
                await Task.Delay(10, timeout.Token);
            Assert.False(owner.Entry.Snapshot().Busy);
            Assert.True(owner.Compactor.Prewarming);
            if (shutdown)
                await manager.ShutdownAsync().WaitAsync(timeout.Token);
            else
                await owner.Registry.Control.StopAsync(owner.Id);
            await owner.Compactor.DrainAsync().WaitAsync(timeout.Token);
            Assert.Contains(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
        }
        finally
        {
            release.TrySetResult();
        }
    }

    private static Task Send(NetworkStream stream, string body, int status = 200) =>
        LoopbackResponsesServer.WriteResponseAsync(stream, status, "text/event-stream", Encoding.UTF8.GetBytes(body));

    [Theory]
    [InlineData("busy", 180000)]
    [InlineData("busy", 1000)]
    [InlineData("always", 180000)]
    [InlineData("always", 1000)]
    [InlineData("always", 200001)]
    public async Task Threshold_continuations_preserve_busy_and_idle_prewarm(string mode, int tokens)
    {
        using var temp = new TempDirectory();
        using var timeout = new CancellationTokenSource();
        var planning = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releasePlan = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var continued = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finishTurn = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var warming = new TaskCompletionSource<JsonObject>(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseWarm = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var normal = 0;
        var attempts = 0;
        JsonObject? next = null;
        await using var peer = new ConcurrentResponsesServer(async (request, stream) =>
        {
            if (await AutomaticTitleRequests.AnswerAsync(stream, request))
                return;
            var body = JsonNode.Parse(request.Body)!.AsObject();
            if (body["input"]!.AsArray()[^1]!.ToJsonString().Contains("sourceStart"))
            {
                planning.TrySetResult();
                await releasePlan.Task;
                await Send(stream, Reply(SummarizeCandidates(request.Body)));
                return;
            }
            if ((int?)body["max_output_tokens"] == 16)
            {
                Interlocked.Increment(ref attempts);
                warming.TrySetResult(body);
                await releaseWarm.Task;
                await Send(stream, Reply(null));
                return;
            }
            var index = Interlocked.Increment(ref normal);
            if (index <= 2)
            {
                // First exchange starts automatic planning. The second is committed on
                // the old history and reaches another safe point before planning finishes.
                if (index == 2)
                    await planning.Task.WaitAsync(timeout.Token);
                var reply = ResponseBody(null);
                reply["output"] = new JsonArray(new JsonObject
                {
                    ["type"] = "function_call", ["call_id"] = $"call-{index}", ["name"] = "read",
                    ["arguments"] = """{"filePath":"memory/prefix.md"}""",
                });
                reply["usage"] = new JsonObject { ["input_tokens"] = index == 1 ? 180000 : Math.Min(180000, tokens) };
                await Send(stream, Event(reply));
                return;
            }
            if (index == 3)
            {
                continued.TrySetResult();
                await finishTurn.Task;
            }
            else
                next = body;
            await Send(stream, Reply(null));
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, background: true, prewarm: mode);
        var owner = await PrewarmSession(manager);
        timeout.CancelAfter(TimeSpan.FromSeconds(15));
        var turn = Turn(owner);
        try
        {
            await continued.Task.WaitAsync(timeout.Token);
            if (tokens > 200000)
            {
                // Stop waiting for a mandatory plan without stopping the planner. The
                // eventual idle commit must still be able to warm in always mode.
                using var wait = new CancellationTokenSource();
                var pending = owner.Compactor.BeforeContinuationAsync(
                    new ChatResult(null, new JsonObject { ["contextTokens"] = (double)tokens }),
                    consume => consume(), wait.Token);
                Assert.False(pending.IsCompleted);
                wait.Cancel();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
            }
            if (mode == "always")
            {
                finishTurn.TrySetResult();
                await turn.WaitAsync(timeout.Token);
            }
            var host = owner.Registry.HostFor(owner.Id);
            if (mode == "busy")
            {
                // A third call is already durable, but its tool output is still pending.
                await host.AppendHistoryMessageStrictAsync(JsonNode.Parse("""
                    {"role":"model","parts":[{"functionCall":{"id":"in-flight","name":"read","args":{"filePath":"file"}}}]}
                    """)!.AsObject());
            }
            releasePlan.TrySetResult();
            var warm = await warming.Task.WaitAsync(timeout.Token);
            var input = warm["input"]!.AsArray();
            Assert.Contains(input, item => (string?)item?["type"] == "function_call_output"
                && (string?)item?["call_id"] == "call-2");
            Assert.DoesNotContain("in-flight", input.ToJsonString());
            if (mode == "busy")
            {
                await owner.Compactor.BeforeContinuationAsync(
                    new ChatResult(null, new JsonObject { ["contextTokens"] = (double)tokens }),
                    consume => consume(), timeout.Token);
                Assert.True(owner.Compactor.Prewarming);
                Assert.False(owner.Compactor.HasCompletedJob);
                await host.AppendHistoryMessageStrictAsync(JsonNode.Parse("""
                    {"role":"tool","parts":[{"functionResponse":{"tool_use_id":"in-flight","name":"read","response":{"text":"complete"}}}]}
                    """)!.AsObject());
                releaseWarm.TrySetResult();
                while (!owner.Compactor.HasCompletedJob)
                    await Task.Delay(10, timeout.Token);
                finishTurn.TrySetResult();
                await turn.WaitAsync(timeout.Token);
            }
            else
            {
                Assert.Contains("compact-completed", warm["input"]!.ToJsonString());
                releaseWarm.TrySetResult();
            }
            await owner.Compactor.DrainAsync().WaitAsync(timeout.Token);
            // An idle plan wakes its own processor, which can outlive the commit.
            await owner.DrainForegroundAsync().WaitAsync(timeout.Token);
            await Turn(owner);
            AssertWarmPrefix(warm, next!);
            if (mode == "busy")
                Assert.Contains("in-flight", next!["input"]!.ToJsonString());
            Assert.Equal(1, attempts);
        }
        finally
        {
            releasePlan.TrySetResult();
            finishTurn.TrySetResult();
            releaseWarm.TrySetResult();
        }
    }

    [Theory]
    [InlineData("off", "skip")]
    [InlineData("busy", "limit")]
    [InlineData("always", "failure")]
    [InlineData("busy", "timeout")]
    [InlineData("busy", "stop")]
    [InlineData("busy", "hard-limit")]
    public async Task Background_switch_waits_for_prewarm_but_never_depends_on_success(string mode, string outcome)
    {
        using var temp = new TempDirectory();
        var clock = new ManualWsClock();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var warm = new TaskCompletionSource<JsonObject>(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var attempts = 0;
        JsonObject? next = null;
        await using var peer = new ConcurrentResponsesServer(async (request, stream) =>
        {
            if (await AutomaticTitleRequests.AnswerAsync(stream, request)) return;
            var body = JsonNode.Parse(request.Body)!.AsObject();
            if (body["input"]!.AsArray()[^1]!.ToJsonString().Contains("sourceStart"))
            {
                await Send(stream, Reply(SummarizeCandidates(request.Body)));
                return;
            }
            if ((int?)body["max_output_tokens"] == 16)
            {
                Interlocked.Increment(ref attempts);
                warm.SetResult(body);
                await release.Task;
                if (outcome == "failure")
                    await Send(stream, "{}", 500);
                else
                    await Send(stream, "data: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"max_output_tokens\"},\"usage\":{\"input_tokens\":1234,\"output_tokens\":16}}}\n\n");
                return;
            }
            if (started.TrySetResult())
                await finish.Task;
            else
                next = body;
            await Send(stream, Reply(null));
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, background: true,
            routedSeparateImages: true, messageEffort: true, clock: clock, prewarm: mode);
        var owner = await PrewarmSession(manager);
        var turn = Turn(owner);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        try
        {
            await started.Task.WaitAsync(timeout.Token);
            Assert.True((await owner.Compactor.StartManualAsync()).Started);
            if (mode != "off")
            {
                var request = await warm.Task.WaitAsync(timeout.Token);
                Assert.DoesNotContain("compact-completed", request["input"]!.ToJsonString());
                Assert.Null(await owner.Compactor.SafePointAsync());
                if (outcome == "timeout")
                    clock.Advance(TimeSpan.FromSeconds(31));
                else if (outcome == "stop")
                    await owner.Registry.Control.StopAsync(owner.Id);
                else if (outcome == "hard-limit")
                    await owner.Compactor.BeforeContinuationAsync(
                        new ChatResult(null, new JsonObject { ["contextTokens"] = 200001d }),
                        consume => consume(), timeout.Token);
                else
                    release.TrySetResult();
            }
            if (outcome is not ("stop" or "hard-limit"))
                while (!owner.Compactor.HasCompletedJob)
                    await Task.Delay(10, timeout.Token);
            finish.TrySetResult();
            await turn.WaitAsync(timeout.Token);
            await owner.Compactor.DrainAsync().WaitAsync(timeout.Token);
            Assert.Equal(mode == "off" ? 0 : 1, attempts);
            Assert.Contains(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
            if (outcome == "limit")
            {
                await Turn(owner);
                AssertWarmPrefix(await warm.Task, next!);
                var usage = Assert.Single(manager.Journal.QueryUsage([0, 9999999999999], "purpose"),
                    cell => cell.Key == "compact-prewarm");
                Assert.Equal(16, usage.OutputTokens);
            }
        }
        finally
        {
            finish.TrySetResult();
            release.TrySetResult();
        }
    }
}
