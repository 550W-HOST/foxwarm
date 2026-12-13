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
