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
    [InlineData("openai")]
    [InlineData("openai-responses")]
    [InlineData("openai-ws")]
    public void Responses_leaves_inherit_the_option_and_ignore_Anthropic_thinking_modes(
        string provider
    )
    {
        var config = Obj(
            """{"providers":{"p":{"perMessageEffort":true,"models":["model",{"id":"off","perMessageEffort":false}],"extraFields":{"thinking":{"type":"disabled"}}}}}"""
        );
        config["providers"]!["p"]!["providerType"] = provider;
        var catalog = HostModels.Parse(config, new JsonObject());
        Assert.True(MessageEffort.Records(catalog.Resolve(Leaf)));
        Assert.False(MessageEffort.Records(catalog.Resolve("p/off")));
        config["providers"]!["p"]!["perMessageEffort"] = "true";
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(config, new JsonObject()));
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

    [Fact]
    public void Replacing_input_leaves_the_selected_effort_at_the_top_level()
    {
        var options = Options with { ExtraFields = Obj("""{"input":"custom prompt"}""") };
        var body = ResponsesRequestPlan.Build(
            [new EffortChangeRecord(Leaf, "high", "low").ToRow()],
            options
        );
        Assert.Equal("custom prompt", body["input"]!.ToString());
        Assert.Equal("low", body["reasoning"]!["effort"]!.ToString());
    }

    [Theory]
    [InlineData(false, Leaf, "low")]
    [InlineData(true, "p/other", "low")]
    [InlineData(true, Leaf, "none")]
    public void Off_foreign_leaf_and_none_preserve_the_entire_unmarked_body(
        bool enabled,
        string model,
        string effort
    )
    {
        var user = Obj("""{"role":"user","parts":[{"text":"plan"}]}""");
        var original = ResponsesRequestPlan.Build(
            [user],
            Options with
            {
                Effort = effort,
                PerMessageEffort = false,
            }
        );
        var body = ResponsesRequestPlan.Build(
            [user, new EffortChangeRecord(model, "high", "low").ToRow()],
            Options with
            {
                Effort = effort,
                PerMessageEffort = enabled,
            }
        );
        Assert.Equal(original.ToJsonString(), body.ToJsonString());
    }
}
