using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class AnthropicThinkingBindingTests
{
    private const string DefaultBetas = "interleaved-thinking-2025-05-14";
    private const string Beta = "thinking-binding-controls-2026-08-01";
    private const string DropBlock = """{"prefix_mismatch_behavior":"drop_block"}""";

    private sealed class Capture : HttpMessageHandler
    {
        internal JsonObject? Body;
        internal string? Betas;

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken
        )
        {
            Body = JsonNode
                .Parse(await request.Content!.ReadAsStringAsync(cancellationToken))!
                .AsObject();
            Betas = string.Join(",", request.Headers.GetValues("anthropic-beta"));
            return new(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn"}""",
                    Encoding.UTF8,
                    "application/json"
                ),
            };
        }
    }

    private static ConcreteHostModel Leaf(
        string id,
        string? baseUrl = null,
        string? thinking = null,
        string? betas = null
    )
    {
        var provider = new JsonObject
        {
            ["service"] = "anthropic",
            ["apiKey"] = "test-key",
            ["models"] = new JsonArray(id),
        };
        var extra = new JsonObject { ["stream"] = false };
        if (thinking is not null)
            extra["thinking"] = JsonNode.Parse(thinking);
        provider["extraFields"] = extra;
        if (betas is not null)
            provider["extraHeaders"] = new JsonObject { ["anthropic-beta"] = betas };
        if (baseUrl is not null)
        {
            provider.Remove("service");
            provider["providerType"] = "anthropic";
            provider["baseUrl"] = baseUrl;
        }
        return HostModels
            .Parse(
                new JsonObject
                {
                    ["default"] = "a/" + id,
                    ["providers"] = new JsonObject { ["a"] = provider },
                },
                new JsonObject()
            )
            .Resolve("a/" + id);
    }

    private static async Task<Capture> Send(ConcreteHostModel model, string effort = "medium")
    {
        var capture = new Capture();
        using var http = new HttpClient(capture);
        var options = ConfiguredModelRequests.Plan(
            model,
            new(model.BaseUrl is { } url ? new Uri(url) : new Uri("https://api.anthropic.com"), "", "", "", "", 1000),
            effort,
            "instructions",
            "cache",
            "turn"
        );
        await new AnthropicMessagesService(http, options).ChatAsync("s", [], default);
        return capture;
    }

    [Theory]
    [InlineData("claude-opus-5-6")]
    [InlineData("claude-sonnet-5.6")]
    [InlineData("claude-haiku-5-5")]
    public async Task Official_endpoint_drops_mismatched_thinking_on_documented_models(string id)
    {
        var sent = await Send(Leaf(id));
        Assert.Equal("adaptive", sent.Body!["thinking"]!["type"]!.ToString());
        Assert.Equal(DropBlock, sent.Body["thinking"]!["block_binding"]!.ToJsonString());
        Assert.Equal(DefaultBetas + "," + Beta, sent.Betas);
    }

    [Theory]
    [InlineData("claude-sonnet-5-6", "https://relay.example/")]
    [InlineData("claude-opus-5", null)]
    [InlineData("claude-opus-6", null)]
    public async Task Other_endpoints_and_models_send_neither_field_nor_beta(string id, string? baseUrl)
    {
        var sent = await Send(Leaf(id, baseUrl));
        Assert.False(sent.Body!.ContainsKey("thinking"));
        Assert.Equal(DefaultBetas, sent.Betas);
    }

    [Fact]
    public async Task Configured_thinking_wins_and_betas_are_merged()
    {
        var added = await Send(
            Leaf("claude-sonnet-5-6", thinking: """{"type":"adaptive","display":"summarized"}""", betas: "mine-1")
        );
        Assert.Equal("summarized", added.Body!["thinking"]!["display"]!.ToString());
        Assert.Equal(DropBlock, added.Body["thinking"]!["block_binding"]!.ToJsonString());
        Assert.Equal("mine-1," + Beta, added.Betas);

        var own = await Send(
            Leaf(
                "claude-sonnet-5-6",
                thinking: """{"type":"adaptive","block_binding":{"prefix_mismatch_behavior":"error"}}""",
                betas: Beta
            )
        );
        Assert.Equal("error", own.Body!["thinking"]!["block_binding"]!["prefix_mismatch_behavior"]!.ToString());
        Assert.Equal(Beta, own.Betas);

        // Thinking types that reject the field are left alone.
        var fixedType = await Send(Leaf("claude-sonnet-5-5", thinking: """{"type":"between_tools"}"""));
        Assert.Equal("""{"type":"between_tools"}""", fixedType.Body!["thinking"]!.ToJsonString());
        Assert.Equal(DefaultBetas, fixedType.Betas);
        var disabled = await Send(Leaf("claude-haiku-5-5"), "none");
        Assert.Equal("""{"type":"disabled"}""", disabled.Body!["thinking"]!.ToJsonString());
        Assert.Equal(DefaultBetas, disabled.Betas);
    }
}
