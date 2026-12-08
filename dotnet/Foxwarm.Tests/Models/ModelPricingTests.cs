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
        var leaf = new JsonObject { ["pricing"] = prices.DeepClone() };
        if (prices["imageGeneration"] is JsonObject tariff)
            leaf["imageGeneration"] = new JsonObject { ["model"] = tariff["model"]?.DeepClone() };
        var catalog = HostModels.Parse(new() { ["providers"] = new JsonObject { ["p"] = leaf } }, new());
        return (double)ModelUsageCost.Complete(catalog.Resolve("p"), new ChatResult(null, usage))!["cost"]!;
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void ReportedToolUsageAddsSearchAndImageCostsOutsideBothTextBands(bool cachedDetails)
    {
        var response = JsonNode.Parse("""
            {"usage":{"input_tokens":8745,"input_tokens_details":{"cache_write_tokens":4453,
             "cache_write_tokens_details":{"ttl_30m_tokens":4453,"ttl_12h_tokens":0},"cached_tokens":0},"output_tokens":63},
             "tool_usage":{"web_search":{"num_requests":1},"image_gen":{"input_tokens":75,
             "input_tokens_details":{"text_tokens":75,"image_tokens":0},"output_tokens":824,
             "output_tokens_details":{"image_tokens":824,"text_tokens":0},"total_tokens":899}}}
            """)!.AsObject();
        var prices = Prices.DeepClone().AsObject();
        prices["webSearchPerCall"] = .01;
        prices["imageGeneration"] = JsonNode.Parse("""
            {"model":"image","textInput":5,"cachedTextInput":1.25,"imageInput":8,"cachedImageInput":2,"imageOutput":30}
            """);
        var image = response["tool_usage"]!["image_gen"]!;
        if (cachedDetails)
        {
            image["input_tokens_details"]!["text_tokens"] = 65;
            image["input_tokens_details"]!["image_tokens"] = 10;
            image["cached_tokens"] = 9;
            image["cached_tokens_details"] = new JsonObject { ["cached_text_tokens"] = 3, ["cached_image_tokens"] = 6 };
        }
        else image["cached_tokens"] = 9; // Without the breakdown there is no basis for a modality discount.
        var imageCost = (824 * 30 + (cachedDetails ? 62 * 5 + 3 * 1.25 + 4 * 8 + 6 * 2 : 75 * 5)) / 1e6;
        var usage = ResponsesCanonicalConverter.ResponseUsage(response)!;
        Assert.Equal(1, (long)usage["webSearchRequests"]!);
        Assert.Equal(824, (long)usage["imageGenerationTokens"]!["imageOutput"]!);
        Assert.Equal(((8745 - 4453) * 4 + 4453 * 5 + 63 * 6) / 1e6 + .01 + imageCost, Cost(usage, prices), 12);
        response.Remove("usage");
        Assert.Equal(.01 + imageCost, Cost(ResponsesCanonicalConverter.ResponseUsage(response)!, prices), 12);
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
