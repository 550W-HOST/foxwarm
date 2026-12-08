using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests.Models;

public sealed class ModelPricingTests
{
    private static readonly JsonObject Prices = JsonNode.Parse("""
        {"cached":1,"input":2,"output":4,"cacheWrite":3,"cacheWrite12h":6,
         "longContext":{"aboveInputTokens":100,"cached":2,"input":4,"output":6,"cacheWrite":5,"cacheWrite12h":8}}
        """)!.AsObject();

    [Theory]
    [InlineData(100, 20 + 40 * 2 + 30 * 3 + 10 * 6 + 8 * 4)]
    [InlineData(101, 20 * 2 + 41 * 4 + 30 * 5 + 10 * 8 + 8 * 6)]
    public void ResponsesUsesReportedInputForWholeRequestBandAndPricesEachTokenOnce(int totalInput, int millionths)
    {
        var wire = JsonNode.Parse("""
            {"input_tokens_details":{"cached_tokens":20,"cache_write_tokens":40,
                "cache_write_tokens_details":{"ttl_30m_tokens":30,"ttl_12h_tokens":10}},"output_tokens":8}
            """)!.AsObject();
        wire["input_tokens"] = totalInput;
        var usage = ResponsesCanonicalConverter.BuildUsage(wire)!;
        Assert.Equal(totalInput - 20, (long)usage["inputTokens"]!);
        Assert.Equal(40, (long)usage["cacheWriteTokens"]!);
        var prices = Prices.DeepClone().AsObject();
        Assert.Equal(millionths / 1e6, Cost(usage, prices), 12);
        var active = totalInput == 100 ? prices : prices["longContext"]!.AsObject();
        active.Remove("cacheWrite12h");
        Assert.Equal((millionths - 40) / 1e6, Cost(usage, prices), 12);
        prices.Remove("longContext");
        prices.Remove("cacheWrite");
        prices.Remove("cacheWrite12h");
        Assert.Equal((20 + (totalInput - 20) * 2 + 8 * 4) / 1e6, Cost(usage, prices), 12);
    }

    private static double Cost(JsonObject usage, JsonObject prices)
    {
        var catalog = HostModels.Parse(new() { ["providers"] = new JsonObject { ["p"] = new JsonObject { ["pricing"] = prices.DeepClone() } } }, new());
        return (double)ModelUsageCost.Complete(catalog.Resolve("p"), new ChatResult(null, usage))!["cost"]!;
    }

    [Theory]
    [InlineData("{\"aboveInputTokens\":1,\"cached\":1,\"output\":1}")]
    [InlineData("{\"aboveInputTokens\":1.5,\"cached\":1,\"input\":1,\"output\":1}")]
    [InlineData("{\"aboveInputTokens\":1,\"cached\":1,\"input\":1,\"output\":1,\"cacheWrite12h\":-1}")]
    public void MalformedLongBandIsRefusedEvenWhenBaseRatesAreValid(string longBand)
    {
        var prices = Prices.DeepClone().AsObject();
        prices["longContext"] = JsonNode.Parse(longBand);
        Assert.Throws<InvalidDataException>(() => ModelUsageCost.ValidatePrices(prices));
    }
}
