using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ConversationTailTests
{
    private static JsonObject Row(string json) => JsonNode.Parse(json)!.AsObject();

    [Fact]
    public void Measured_context_scales_the_latest_completion_and_never_counts_reasoning_twice()
    {
        var measured = Row("""{"role":"model","__meta":{"usage":{"inputTokens":80,"cachedTokens":15,"outputTokens":5,"reasoningTokens":4}},"parts":[{"text":"ok","thinking":"short"}]}""");
        var extra = Row("""{"role":"user","parts":[{"text":"abcdef"}]}""");
        var completion = Row("""{"role":"user","parts":[{"text":"xyz"}],"compaction":{"estimatedTokens":{"before":200,"after":100}}}""");
        var context = ConversationContext.Project([measured, extra, completion, extra], "", default);
        Assert.Equal(54d, context["usedTokens"]!.GetValue<double>());
        Assert.True(context["estimated"]!.GetValue<bool>());
        Assert.Equal(4d, context["legendStats"]!.AsArray().Single(item => item!["category"]!.GetValue<string>() == "reasoning")!["estimatedTokens"]!.GetValue<double>());
        completion["compaction"] = new JsonObject();
        Assert.Null(ConversationContext.Project([measured, completion], "", default)["usedTokens"]);
        Assert.Equal(100d, ConversationContext.Project([measured, completion, measured], "", default)["usedTokens"]!.GetValue<double>());
    }

    [Fact]
    public void Pruning_includes_its_boundary_until_the_next_measurement()
    {
        var measured = Row("""{"role":"model","__meta":{"seq":7,"usage":{"contextTokens":8000}},"parts":[{"text":"done"}]}""");
        var extra = Row("""{"role":"user","__meta":{"seq":8},"parts":[{"text":"abcdef"}]}""");
        var estimate = Row("""{"seq":7,"before":6000,"after":1500}""");
        JsonObject Usage(params JsonObject[] rows) => ConversationContext.Project(rows, "", default, estimate);
        Assert.Equal(2000d, Usage(measured)["usedTokens"]!.GetValue<double>());
        Assert.True(Usage(measured)["estimated"]!.GetValue<bool>());
        Assert.Equal(2002d, Usage(measured, extra)["usedTokens"]!.GetValue<double>());
        estimate["seq"] = 8;
        Assert.Equal(2000.5d, Usage(measured, extra)["usedTokens"]!.GetValue<double>());
        var newer = Row("""{"role":"model","__meta":{"seq":9,"usage":{"contextTokens":3100}},"parts":[]}""");
        Assert.Equal(3100d, Usage(measured, extra, newer)["usedTokens"]!.GetValue<double>());
        Assert.False(Usage(measured, extra, newer)["estimated"]!.GetValue<bool>());
    }

    [Fact]
    public void Controls_read_the_active_tail_without_echoing_tools_or_unrelated_prompts()
    {
        var user = Row("""{"role":"user","parts":[{"text":"private words"}],"__meta":{"timestamp":123,"seq":1,"clientMessageId":"entry"}}""");
        var result = Row("""{"role":"tool","parts":[{"functionResponse":{"response":"Node disconnected: private output"}}],"__meta":{"seq":2}}""");
        var error = Row("""{"role":"model","modelVisible":false,"parts":[{"text":"explanation"}],"__meta":{"seq":3,"noticeType":"llm-retry","retry":{"final":true}}}""");
        var facts = ConversationControls.Project(SessionHistory.FromJson([user, result, error]));
        Assert.Equal(123d, facts["latestUserInputAt"]!.GetValue<double>());
        Assert.Equal(2L, facts["nodeUnavailableSeq"]!.GetValue<long>());
        Assert.Equal("explanation", facts["lastFailure"]!["parts"]![0]!["text"]!.GetValue<string>());
        Assert.DoesNotContain("private", facts.ToJsonString());
        var newer = ConversationControls.Project(SessionHistory.FromJson([result, error, user, user, user, user, user]));
        Assert.Null(newer["nodeUnavailableSeq"]);
        Assert.Null(newer["lastFailure"]);
    }
}
