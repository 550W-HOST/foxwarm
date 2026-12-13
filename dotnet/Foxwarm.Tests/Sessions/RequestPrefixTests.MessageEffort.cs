using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task Effort_change_extends_the_normal_request_and_BTW_replays_the_same_record(
        bool websocket,
        bool duringTool
    )
    {
        JsonObject Reply(int number)
        {
            var reply = ResponsesWsTests.Response(number);
            if (number == 1 && duringTool)
                reply["output"] = new JsonArray(
                    new JsonObject
                    {
                        ["type"] = "function_call",
                        ["call_id"] = "effort-setting",
                        ["name"] = "ctl",
                        ["arguments"] = """{"command":"session model --effort low"}""",
                    }
                );
            return reply;
        }
        using var temp = new TempDirectory();
        await using var http = websocket
            ? null
            : new ScriptedResponsesSequenceServer(
                4,
                (index, stream, _) =>
                    LoopbackResponsesServer.WriteResponseAsync(
                        stream,
                        200,
                        "text/event-stream",
                        Encoding.UTF8.GetBytes(Event(Reply(index + 1)))
                    )
            );
        await using var ws = websocket
            ? await WsPeer.StartAsync((_, number) => Reply(number))
            : null;
        await using var manager = await CreateManager(
            temp.Path,
            ws?.Uri ?? http!.BaseUri,
            websocket: websocket,
            messageEffort: true
        );
        var owner = await manager.CreateNamedAsync("main", "effort", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await owner.UpdateSettingsAsync(new JsonObject { ["effort"] = "high" }, false);
        await Turn(owner);
        if (!duringTool)
        {
            await owner.UpdateSettingsAsync(new JsonObject { ["effort"] = "low" }, false);
            await Turn(owner);
        }
        await Turn(owner);
        await manager.RunBtwAsync(owner, "side question");

        var record = Assert.Single(owner.History(), EffortChangeRecord.Is);
        Assert.Equal(
            new EffortChangeRecord("synthetic/wire", "high", "low"),
            EffortChangeRecord.Read(record)
        );
        var persisted = await File.ReadAllTextAsync(
            Path.Combine(temp.Path, "data/state/sessions/effort.json")
        );
        Assert.Equal(1, persisted.Split("\"effortChange\"").Length - 1);
        // Each response records the effort in force where it was produced, not the cache-stable
        // top level (`high` on every request below); the BTW notice is not a response.
        Assert.Equal(["high", "low", "low"], ResponseEfforts(owner));

        async Task<JsonObject> Request(int index) =>
            ws is null
                ? JsonNode.Parse((await http!.RequestAt(index)).Body)!.AsObject()
                : ws.Requests[index];
        var first = await Request(0);
        var changed = await Request(1);
        var continued = await Request(2);
        var btw = await Request(3);
        Assert.Equal("high", first["reasoning"]!["effort"]!.ToString());
        Assert.Equal(first["reasoning"]!.ToJsonString(), btw["reasoning"]!.ToJsonString());
        const string update = """{"type":"configuration_update","reasoning":{"effort":"low"}}""";
        var changedInput = changed["input"]!.AsArray();
        if (duringTool)
        {
            Assert.Equal("function_call_output", changedInput[^2]!["type"]!.ToString());
            Assert.Equal("effort-setting", changedInput[^2]!["call_id"]!.ToString());
        }
        else
            Assert.Equal("user", changedInput[^2]!["role"]!.ToString());
        Assert.Equal(update, changedInput[^1]!.ToJsonString());
        var btwInput = btw["input"]!.AsArray();
        Assert.Single(btwInput, item => item!.ToJsonString() == update);
        Assert.Contains("side question", btwInput[^1]!.ToJsonString());
        if (websocket)
        {
            // The update first travels in the suffix, then belongs to the stored prefix.
            Assert.Equal("response-1", changed["previous_response_id"]!.ToString());
            Assert.Equal(2, changedInput.Count);
            Assert.Equal("response-2", continued["previous_response_id"]!.ToString());
            var next = Assert.Single(continued["input"]!.AsArray());
            Assert.Equal("user", next!["role"]!.ToString());
        }
        else
        {
            var requests = new[] { first, changed, continued, btw };
            for (var i = 1; i < requests.Length; i++)
            {
                var earlier = requests[i - 1]["input"]!.AsArray();
                var later = requests[i]["input"]!.AsArray();
                Assert.Equal(
                    earlier.Select(item => item!.ToJsonString()),
                    later.Take(earlier.Count).Select(item => item!.ToJsonString())
                );
                Assert.Equal(
                    first["reasoning"]!.ToJsonString(),
                    requests[i]["reasoning"]!.ToJsonString()
                );
            }
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Response_records_the_top_level_effort_and_nothing_for_none(bool messageEffort)
    {
        using var temp = new TempDirectory();
        await using var http = new ScriptedResponsesSequenceServer(
            3,
            (index, stream, _) =>
                LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes(Event(ResponsesWsTests.Response(index + 1)))
                )
        );
        await using var manager = await CreateManager(
            temp.Path,
            http.BaseUri,
            messageEffort: messageEffort
        );
        var owner = await manager.CreateNamedAsync("main", "effort-meta", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await owner.UpdateSettingsAsync(new JsonObject { ["effort"] = "medium" }, false);
        await Turn(owner);
        await owner.UpdateSettingsAsync(new JsonObject { ["effort"] = "xhigh" }, false);
        await Turn(owner);
        await owner.UpdateSettingsAsync(new JsonObject { ["effort"] = "none" }, false);
        await Turn(owner);

        Assert.Equal(["medium", "xhigh", null], ResponseEfforts(owner));
        Assert.Equal(messageEffort ? 1 : 0, owner.History().Count(EffortChangeRecord.Is));
        var none = owner.History().Last(row => row["role"]?.ToString() == "model");
        Assert.False(none["__meta"]!.AsObject().ContainsKey("effort"));
        var third = JsonNode.Parse((await http.RequestAt(2)).Body)!.AsObject();
        Assert.Equal("none", third["reasoning"]!["effort"]!.ToString());
    }

    private static List<string?> ResponseEfforts(SessionOwner owner) =>
        owner
            .History()
            .Where(row =>
                row["role"]?.ToString() == "model"
                && row["__meta"]?["llmRequestId"] is not null
                && row["__meta"]?["noticeType"] is null
            )
            .GroupBy(row => row["__meta"]!["llmRequestId"]!.ToString())
            .Select(group => group.Last()["__meta"]?["effort"]?.ToString())
            .ToList();
}
