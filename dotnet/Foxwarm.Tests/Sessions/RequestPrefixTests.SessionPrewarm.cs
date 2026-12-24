using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    private static JsonObject CommandReply(string command, int input = 100)
    {
        var response = ResponseBody(null);
        response["output"] = new JsonArray(new JsonObject
        {
            ["type"] = "function_call",
            ["call_id"] = command == "session compact" ? "compact" : "setting",
            ["name"] = "ctl",
            ["arguments"] = new JsonObject { ["command"] = command }.ToJsonString(),
        });
        response["usage"] = new JsonObject { ["input_tokens"] = input };
        return response;
    }

    private static JsonObject SettingResult(SessionOwner owner) => owner.History()
        .Single(row => (string?)row["parts"]?[0]?["functionResponse"]?["tool_use_id"] == "setting")
        ["parts"]![0]!["functionResponse"]!["response"]!.AsObject();

    [Theory]
    [InlineData("off", false, false)]
    [InlineData("busy", false, true)]
    [InlineData("always", false, true)]
    [InlineData("busy", true, false)]
    [InlineData("default", false, true)]
    public async Task Prewarm_override_survives_reload_and_preserves_the_ordinary_prefix(
        string mode, bool background, bool warning)
    {
        using var temp = new TempDirectory();
        await using var peer = new ScriptedResponsesSequenceServer(2, (index, stream, _) =>
            Send(stream, index == 0 ? Event(CommandReply($"session model --compact-prewarm {mode}")) : Reply(null)));
        Task<SessionManager> Open() => CreateManager(temp.Path, peer.BaseUri,
            background: background, prewarm: "always", messageEffort: true);
        string? expected = mode == "default" ? null : mode;
        string id;
        await using (var manager = await Open())
        {
            var owner = await manager.CreateNamedAsync("main", "prewarm", null, null);
            id = owner.Id;
            owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            if (mode == "default")
                await owner.UpdateSettingsAsync(new JsonObject { ["compactPrewarm"] = "off" }, false);
            await Turn(owner);
            var result = SettingResult(owner);
            Assert.Equal(warning, result.ContainsKey("warning"));
            Assert.Equal(expected, (string?)result["compactPrewarm"]);
            Assert.Equal(expected ?? "always", (string?)result["effectiveCompactPrewarm"]);
            var first = JsonNode.Parse((await peer.RequestAt(0)).Body)!.AsObject();
            var next = JsonNode.Parse((await peer.RequestAt(1)).Body)!.AsObject();
            foreach (var key in new[] { "instructions", "tools", "prompt_cache_key", "reasoning" })
                Assert.Equal(first[key]?.ToJsonString(), next[key]?.ToJsonString());
            var input = first["input"]!.AsArray();
            Assert.Equal(input.Count + 2, next["input"]!.AsArray().Count);
            for (var i = 0; i < input.Count; i++)
                Assert.Equal(input[i]!.ToJsonString(), next["input"]![i]!.ToJsonString());
        }
        await using var reopened = await Open();
        using var use = await reopened.UseRequiredAsync(id);
        Assert.Equal(expected, use.Owner.Metadata().CompactPrewarm);
        Assert.Equal(expected ?? "always", (string?)use.Owner.BuildDto()["effectiveCompactPrewarm"]);
        await Assert.ThrowsAsync<InvalidDataException>(() => use.Owner.UpdateSettingsAsync(
            new JsonObject { ["compactPrewarm"] = "sometimes" }, false));
        var cleared = await use.Owner.UpdateSettingsAsync(new JsonObject { ["compactPrewarm"] = null }, false);
        Assert.Null(cleared["compactPrewarm"]);
        Assert.Equal("always", (string?)cleared["effectiveCompactPrewarm"]);
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    public async Task A_plan_that_drains_the_fast_thread_keeps_its_default_but_obeys_a_later_off(
        bool manual, bool disableDuringPlanning)
    {
        using var temp = new TempDirectory();
        using var timeout = new CancellationTokenSource();
        var planning = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releasePlan = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseTurn = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var attempts = 0;
        var ordinary = 0;
        await using var peer = new ConcurrentResponsesServer(async (request, stream) =>
        {
            if (await AutomaticTitleRequests.AnswerAsync(stream, request)) return;
            var body = JsonNode.Parse(request.Body)!.AsObject();
            var last = body["input"]!.AsArray()[^1]!;
            if (last.ToJsonString().Contains("sourceStart"))
            {
                planning.TrySetResult();
                await releasePlan.Task;
                await Send(stream, Reply(SummarizeCandidates(request.Body)));
            }
            else if ((int?)body["max_output_tokens"] == 16)
            {
                Interlocked.Increment(ref attempts);
                await Send(stream, Reply(null));
            }
            else if ((string?)last["role"] == "developer")
                await releaseTurn.Task;
            else if (Interlocked.Increment(ref ordinary) == 1)
                await Send(stream, Event(CommandReply("fast start --task check", manual ? 100 : 180000)));
            else if (manual && ordinary == 2)
                await Send(stream, Event(CommandReply("session compact")));
            else
            {
                await releaseTurn.Task;
                await Send(stream, Reply(null));
            }
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, background: true);
        var owner = await PrewarmSession(manager);
        timeout.CancelAfter(TimeSpan.FromSeconds(15));
        var turn = Turn(owner);
        try
        {
            await planning.Task.WaitAsync(timeout.Token);
            Assert.False(owner.Entry.FastThread!.Parallel);
            Assert.Equal("off", (string?)owner.BuildDto()["effectiveCompactPrewarm"]);
            if (disableDuringPlanning)
                await owner.UpdateSettingsAsync(new JsonObject { ["compactPrewarm"] = "off" }, false);
            releasePlan.TrySetResult();
            while (!owner.Compactor.HasCompletedJob)
                await Task.Delay(10, timeout.Token);
            releaseTurn.TrySetResult();
            await turn.WaitAsync(timeout.Token);
            await owner.Compactor.DrainAsync().WaitAsync(timeout.Token);
            Assert.Contains(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
            Assert.Equal(disableDuringPlanning ? 0 : 1, attempts);
            Assert.Equal("off", (string?)owner.BuildDto()["effectiveCompactPrewarm"]);
        }
        finally
        {
            releasePlan.TrySetResult();
            releaseTurn.TrySetResult();
        }
    }
}
