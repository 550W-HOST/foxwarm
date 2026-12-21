using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ResponsesMessageEffortTests
{
    private const string Leaf = "p/model";
    private static readonly ResponsesClientOptions Options = new(
        new Uri("http://localhost"),
        "wire",
        Leaf,
        "",
        "",
        1000
    )
    {
        PerMessageEffort = true,
        Effort = "low",
    };

    private static JsonObject Obj(string json) => JsonNode.Parse(json)!.AsObject();

    [Theory]
    [InlineData("none", 2)]
    [InlineData("low", 1)]
    public void Fast_role_and_effort_follow_the_intact_ordinary_prefix(string effort, int extra)
    {
        JsonObject[] history =
        [
            Obj("""{"role":"user","parts":[{"text":"run"}]}"""),
            new EffortChangeRecord(Leaf, "high", "low").ToRow(),
        ];
        var ordinary = ResponsesRequestPlan.Build(history, Options);
        var fast = ResponsesRequestPlan.Build(history, Options with { FastThreadEffort = effort });
        var input = fast["input"]!.AsArray();
        Assert.Equal("developer", input[^1]!["role"]!.ToString());
        if (extra == 2)
            Assert.Equal("none", input[^2]!["reasoning"]!["effort"]!.ToString());
        for (var i = 0; i < extra; i++)
            input.RemoveAt(input.Count - 1);
        Assert.Equal(ordinary.ToJsonString(), fast.ToJsonString());
        Assert.Equal(ordinary.ToJsonString(), ResponsesRequestPlan.Build(history, Options).ToJsonString());
    }

    [Fact]
    public void Fast_effort_on_a_leaf_without_updates_uses_its_own_top_level()
    {
        JsonObject[] history = [Obj("""{"role":"user","parts":[{"text":"run"}]}""")];
        var options = Options with { PerMessageEffort = false };
        var ordinary = ResponsesRequestPlan.Build(history, options);
        var fast = ResponsesRequestPlan.Build(history, options with { FastThreadEffort = "none" });
        Assert.Equal("low", ordinary["reasoning"]!["effort"]!.ToString());
        Assert.Equal("none", fast["reasoning"]!["effort"]!.ToString());
        Assert.Null(fast["reasoning"]!["summary"]);
        Assert.DoesNotContain(fast["input"]!.AsArray(), item => item?["type"]?.ToString() == "configuration_update");
        Assert.Equal("developer", fast["input"]!.AsArray()[^1]!["role"]!.ToString());
        var same = ResponsesRequestPlan.Build(history, options with { FastThreadEffort = "low" });
        var input = same["input"]!.AsArray();
        input.RemoveAt(input.Count - 1);
        Assert.Equal(ordinary.ToJsonString(), same.ToJsonString());
    }

    [Fact]
    public void Tool_continuation_replays_each_update_at_its_position_in_input()
    {
        var user = Obj("""{"role":"user","parts":[{"text":"run"}]}""");
        var call = Obj(
            """{"role":"model","parts":[{"functionCall":{"id":"c1","name":"read","args":{}}}]}"""
        );
        var result = Obj(
            """{"role":"tool","parts":[{"functionResponse":{"tool_use_id":"c1","name":"read","response":{"output":"ok"}}}]}"""
        );
        var earlier = ResponsesRequestPlan.Build([user], Options with { Effort = "high" });
        var body = ResponsesRequestPlan.Build(
            [
                user,
                new EffortChangeRecord(Leaf, "high", "medium").ToRow(),
                call,
                result,
                new EffortChangeRecord(Leaf, "medium", "low").ToRow(),
            ],
            Options
        );
        Assert.Equal(earlier["reasoning"]!.ToJsonString(), body["reasoning"]!.ToJsonString());
        var input = body["input"]!.AsArray();
        Assert.Equal(
            [
                "message",
                "configuration_update",
                "function_call",
                "function_call_output",
                "configuration_update",
            ],
            input.Select(item => item!["type"]!.ToString())
        );
        Assert.Equal("medium", input[1]!["reasoning"]!["effort"]!.ToString());
        Assert.Equal("low", input[^1]!["reasoning"]!["effort"]!.ToString());
    }
}
