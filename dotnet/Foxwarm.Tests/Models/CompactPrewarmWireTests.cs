using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class CompactPrewarmWireTests
{
    [Theory]
    [InlineData("anthropic")]
    [InlineData("openai-completions")]
    public async Task Warm_request_uses_normal_options_and_settles_only_usage(string protocol)
    {
        var anthropic = protocol == "anthropic";
        var output = anthropic
            ? "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":27,\"cache_read_input_tokens\":2048,\"output_tokens\":1}}}\n\n"
            : "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"discard\"},\"finish_reason\":\"length\"}],\"usage\":{\"prompt_tokens\":2075,\"prompt_tokens_details\":{\"cached_tokens\":2048},\"completion_tokens\":1}}\n\ndata: [DONE]\n\n";
        await using var peer = new ScriptedResponsesSequenceServer(1, (_, stream, _) =>
            LoopbackResponsesServer.WriteResponseAsync(stream, 200, "text/event-stream", Encoding.UTF8.GetBytes(output)));
        var provider = new JsonObject
        {
            ["providerType"] = protocol,
            ["baseUrl"] = peer.BaseUri.AbsoluteUri,
            ["models"] = new JsonArray("wire"),
            ["disallowEmptyResponse"] = true,
            ["extraFields"] = anthropic
                ? JsonNode.Parse("""{"thinking":{"type":"enabled","budget_tokens":4096},"max_tokens":5000}""")
                : JsonNode.Parse("""{"max_tokens":5000}"""),
        };
        var leaf = HostModels.Parse(new JsonObject { ["providers"] = new JsonObject { ["p"] = provider } }, new JsonObject()).Resolve("p");
        var defaults = new ResponsesClientOptions(peer.BaseUri, "wire", "p/wire", "", "", 5000);
        ResponsesClientOptions Plan(string purpose) =>
            ConfiguredModelRequests.Plan(leaf, defaults, "high", "instructions", "cache", "turn", purpose);
        JsonObject[] history = [JsonNode.Parse("""{"role":"user","parts":[{"text":"prompt"}]}""")!.AsObject()];
        using var client = new HttpClient();
        var warm = ConfiguredModelRequests.CreatePreparedService(client, leaf, Plan("compact-prewarm"),
            "cache", Foxwarm.Net.EgressPolicy.Unguarded, scope: ModelRequestScope.CompactPrewarm);
        var result = await warm.ChatAsync("s", history, CancellationToken.None);
        Assert.Null(result.AssistantMessage);
        Assert.Equal(2048, SessionWait.Number(result.Usage!["cachedTokens"]));
        Assert.Equal(27, SessionWait.Number(result.Usage["inputTokens"]));
        var body = JsonNode.Parse((await peer.RequestAt(0)).Body)!.AsObject();
        var normal = Plan("normal-turn");
        var expected = anthropic
            ? AnthropicRequestSerializer.BuildRequest(history, normal)
            : CompletionsRequestSerializer.BuildRequest(history, normal, "reasoning_content", "cache");
        if (!anthropic)
            expected["max_tokens"] = 1;
        Assert.Equal(expected.ToJsonString(), body.ToJsonString());
    }
}
