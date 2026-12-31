using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class HttpErrorClassificationTests
{
    [Theory]
    [InlineData("openai-responses", "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"context_length_exceeded\",\"message\":\"invalid\"}}}\n\n", true)]
    [InlineData("openai-completions", "data: {\"error\":{\"code\":\"context_length_exceeded\"}}\n\n", true)]
    [InlineData("openai-completions", "data: {\"error\":\"The number of tokens to keep from the initial prompt is greater than the context length.\"}\n\n", true)]
    [InlineData("openai-responses", "data: {\"type\":\"error\",\"error\":\"prompt is too long\"}\n\n", true)]
    [InlineData("anthropic", "event: error\ndata: {\"type\":\"error\",\"error\":\"prompt is too long\"}\n\n", true)]
    [InlineData("anthropic", "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"prompt is too long: 40000 tokens > 32000 maximum\"}}\n\n", true)]
    [InlineData("openai-completions", "data: {\"choices\":[{\"delta\":{\"content\":\"Answer\"}}]}\n\ndata: {\"error\":{\"message\":\"prompt is too long\"}}\n\n", false)]
    [InlineData("openai-completions", "data: {\"error\":{\"message\":\"rate limit: too many tokens per minute\"}}\n\n", false)]
    public async Task Streaming_context_recovery_requires_a_pre_output_rejection(string protocol, string body, bool expected)
    {
        await using var peer = new ScriptedResponsesSequenceServer(1, (_, stream, _) =>
            LoopbackResponsesServer.WriteResponseAsync(stream, 200, "text/event-stream", Encoding.UTF8.GetBytes(body)));
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var owner = TestModelOwners.Create(http, ResponsesWsTests.Options(peer.BaseUri), new());
        var catalog = HostModels.Parse(new JsonObject { ["providers"] = new JsonObject
        {
            ["p"] = new JsonObject { ["providerType"] = protocol, ["baseUrl"] = peer.BaseUri.ToString(), ["models"] = new JsonArray("m") },
        }}, new());
        var attempts = 0;
        var failure = await Assert.ThrowsAsync<ModelRequestException>(() => owner.RequestAsync(
            new("s", owner.Capture(catalog, "p/m", null), "cache", "turn",
                RequestHistory.FromMutable([ResponsesWsTests.Message("user", "question")]),
                (_, _) => Task.FromResult("prompt"), ModelRequestScope.Canonical, "normal-turn") { MaxAttempts = 1 },
            new() { Turn = new() { RecoverContext = _ =>
            {
                attempts++;
                return Task.FromResult<RequestHistory?>(null);
            }}}, CancellationToken.None));
        Assert.True(attempts == (expected ? 1 : 0), failure.Message);
    }

    [Theory]
    [InlineData("The number of tokens to keep from the initial prompt is greater than the context length.", true)]
    [InlineData("Trying to keep the first 111490 tokens when context the overflows. However, the model is loaded with context length of only 32768 tokens", true)]
    [InlineData("The input token count (1100000) exceeds the maximum number of tokens allowed (1048576).", true)]
    [InlineData("This model's maximum prompt length is 131072 but the request contains 136973 tokens.", true)]
    [InlineData("Your request exceeded model token limit: 262144 (requested: 286657)", true)]
    [InlineData("invalid params, context window exceeds limit (2013)", true)]
    [InlineData("Prompt contains 321774 tokens and 0 draft tokens, too large for model with 262144 maximum context length", true)]
    [InlineData("the prompt is longer than the context length currently available to the model", true)]
    [InlineData("prompt is too long: 35100 tokens > 32000 maximum", true)]
    [InlineData("This model's maximum context length is 32000 tokens. However, your prompt contains 34000 input tokens.", true)]
    [InlineData("input (34000 tokens) is larger than the max context size (32000 tokens). skipping", true)]
    [InlineData("request (35000 tokens) exceeds the available context size (32000 tokens), try increasing it", true)]
    [InlineData("Request too large on tokens per min (TPM): Limit 30000, Requested 45000.", false)]
    [InlineData("You exceeded your current quota, please check your plan and billing details.", false)]
    [InlineData("messages.1.content.0.image.source.base64: image exceeds 5 MB maximum", false)]
    [InlineData("max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens for this model", false)]
    public void Input_overflow_is_distinct_from_rate_quota_media_and_output_limits(string message, bool expected) =>
        Assert.Equal(expected, RequestSizeDiagnostics.ContextRejected(message));

    [Theory]
    [InlineData("{\"error\":\"Incorrect API key provided.\"}", true)]
    [InlineData("{\"error\":{\"message\":\"Please pass a valid API key\"}}", true)]
    [InlineData("{\"error\":{\"message\":\"API key not valid. Please pass a valid API key.\"}}", true)]
    [InlineData("{\"error\":{\"code\":\"invalid_api_key\",\"message\":\"No.\"}}", true)]
    [InlineData("{\"error\":{\"details\":[{\"reason\":\"API_KEY_INVALID\"}]}}", true)]
    [InlineData("Your account has a valid API key but no remaining credits.", false)]
    [InlineData("The API key is valid, but this model needs a paid plan.", false)]
    [InlineData("{\"error\":\"Unknown parameter\"}", false)]
    [InlineData("[{\"error\":{\"code\":400,\"message\":\"Please pass a valid API key\",\"status\":\"INVALID_ARGUMENT\"}}]", true)]
    [InlineData("{\"code\":\"invalid-argument\",\"error\":\"Incorrect API key provided.\"}", true)]
    [InlineData("{\"error\":{\"code\":\"invalid_argument\",\"message\":\"Invalid schema for response_format\",\"input\":{\"enum\":[\"authentication_error\",\"rate_limit_error\"]}}}", false)]
    [InlineData("{\"error\":{\"code\":\"bad_request\",\"message\":\"Rejected.\",\"input\":{\"type\":\"authentication_error\",\"text\":\"invalid api key\"}}}", false)]
    [InlineData("{\"error\":{\"code\":\"insufficient_quota\",\"message\":\"Your API key is not valid for the free tier. Add credits.\"}}", false)]
    [InlineData("{\"error\":{\"message\":\"Invalid value: 'incorrect api key'.\",\"param\":\"input\"}}", false)]
    [InlineData("{\"error\":{\"message\":\"Rejected.\",\"input\":\"it says: invalid api key, and then", false)]
    [InlineData("Incorrect API key provided.", true)]
    public void A_bad_request_counts_as_a_refused_key_only_when_it_says_so(string body, bool refused)
    {
        var failure = ModelAttemptFailure.Http(400, body);
        Assert.Equal(refused ? "authentication" : null, failure.Cause);
        // Like a 401, so a failover route moves to its next target.
        Assert.Equal(refused, failure.Retryable);
        Assert.Equal(refused, failure.Countable);
    }

    [Theory]
    [InlineData(400, "{\"error\":{\"message\":\"Please pass a valid API key\"}}", 2)]
    [InlineData(401, "{\"error\":{\"message\":\"Unauthorized\"}}", 2)]
    [InlineData(400, "{\"error\":{\"message\":\"Unknown parameter\"}}", 1)]
    [InlineData(400, "{\"error\":{\"code\":\"invalid_argument\",\"message\":\"Invalid schema\",\"input\":{\"enum\":[\"authentication_error\"]}}}", 1)]
    public async Task A_refused_key_moves_a_failover_route_to_its_next_target(int status, string body, int requests)
    {
        await using var peer = new ScriptedResponsesSequenceServer(requests, (index, stream, _) => index == 0
            ? LoopbackResponsesServer.WriteResponseAsync(stream, status, "application/json", Encoding.UTF8.GetBytes(body))
            : LoopbackResponsesServer.WriteResponseAsync(stream, 200, "text/event-stream", Encoding.UTF8.GetBytes(
                "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"fallback accepted\"}]}]}}\n\n")));
        JsonObject Provider() => new()
        {
            ["providerType"] = "openai-responses", ["baseUrl"] = peer.BaseUri.ToString(), ["apiKey"] = "synthetic-key", ["models"] = new JsonArray("wire"),
        };
        var catalog = HostModels.Parse(new JsonObject { ["providers"] = new JsonObject
        {
            ["a"] = Provider(),
            ["b"] = Provider(),
            ["route"] = new JsonObject { ["providerType"] = "failover", ["targets"] = new JsonArray("a/wire", "b/wire"), ["failureThreshold"] = 1 },
        }}, new());
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var owner = TestModelOwners.Create(http, new ResponsesClientOptions(peer.BaseUri, "wire", "a/wire", "", "", 713),
            new ModelRouting(), (_, _) => Task.CompletedTask);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var request = owner.RequestAsync(new("s", owner.Capture(catalog, "route", null), "cache", "turn",
            RequestHistory.FromMutable([]), (_, _) => Task.FromResult("prompt"), ModelRequestScope.LowLevel, "low-level"),
            new() { Retry = _ => Task.FromResult(false) }, deadline.Token);
        if (requests == 2)
            Assert.Contains("fallback accepted", (await request).AssistantMessage!.ToJsonString());
        else
            await Assert.ThrowsAsync<ModelRequestException>(() => request);
        Assert.Equal(requests, peer.RequestCount);
    }

    [Fact]
    public void Connection_failures_identify_the_transport_without_changing_retry_policy()
    {
        var failure = new ModelAttemptFailure("transport failed", "request-error", true, true);
        foreach (var error in new Exception[]
        {
            new HttpRequestException("failed", new System.Net.Sockets.SocketException(
                (int)System.Net.Sockets.SocketError.ConnectionRefused)),
            new HttpRequestException(HttpRequestError.NameResolutionError),
            new HttpRequestException(HttpRequestError.SecureConnectionError),
        })
            Assert.Equal("connection-failed", failure.RequestCause(error, false));
        Assert.Null(failure.RequestCause(new TimeoutException(), false));
        Assert.Null(failure.RequestCause(new HttpRequestException("connection refused"), false));
        Assert.True(failure.Retryable);
        Assert.Null(failure.Cause);
    }

    [Theory]
    [InlineData(400, "{\"error\":{\"code\":\"context_length_exceeded\"}}")]
    [InlineData(400, "Request too large")]
    [InlineData(413, "")]
    public void Oversize_requests_are_distinct_from_bad_model_configuration(int status, string body)
    {
        var failure = ModelAttemptFailure.Http(status, body);
        Assert.Equal("context-length-exceeded", failure.RequestCause(failure, false));
        Assert.Null(failure.Cause);
        Assert.False(failure.Retryable);
        Assert.False(failure.Countable);
    }

    [Theory]
    [InlineData("openai-responses")]
    [InlineData("openai-completions")]
    [InlineData("anthropic")]
    public async Task Complete_error_body_controls_failover_without_expanding_diagnostics(
        string protocol
    )
    {
        using var temp = new TempDirectory();
        var errorBody = new JsonObject
        {
            ["error"] = new JsonObject
            {
                ["message"] = new string('x', 70000),
                ["code"] = "model_not_found",
            },
        }.ToJsonString();
        await using var peer = new ScriptedResponsesSequenceServer(
            2,
            (index, stream, _) =>
                LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    index == 0 ? 400 : 200,
                    index == 0 ? "application/json" : "text/event-stream",
                    Encoding.UTF8.GetBytes(
                        index == 0
                            ? errorBody
                            : "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"fallback accepted\"}]}]}}\n\n"
                    )
                )
        );
        var first = new JsonObject
        {
            ["providerType"] = protocol,
            ["baseUrl"] = peer.BaseUri.ToString(),
            ["models"] = new JsonArray("wire"),
        };
        if (protocol == "anthropic")
            first["extraFields"] = new JsonObject { ["stream"] = false };
        var catalog = HostModels.Parse(
            new JsonObject
            {
                ["default"] = "route",
                ["providers"] = new JsonObject
                {
                    ["a"] = first,
                    ["b"] = new JsonObject
                    {
                        ["providerType"] = "openai-responses",
                        ["baseUrl"] = peer.BaseUri.ToString(),
                        ["models"] = new JsonArray("wire"),
                    },
                    ["route"] = new JsonObject
                    {
                        ["providerType"] = "failover",
                        ["targets"] = new JsonArray("a/wire", "b/wire"),
                        ["failureThreshold"] = 1,
                    },
                },
            },
            new JsonObject()
        );
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var retries = new List<ModelRetryEvent>();
        var owner = TestModelOwners.Create(
            http,
            new ResponsesClientOptions(peer.BaseUri, "wire", "a/wire", "", "", 713),
            new ModelRouting(),
            (_, _) => Task.CompletedTask,
            diagnostics: new ModelInteractionDiagnostics(temp.Path)
        );
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var result = await owner.RequestAsync(
            new(
                "s",
                owner.Capture(catalog, "route", null),
                "cache",
                "turn",
                RequestHistory.FromMutable([]),
                (_, _) => Task.FromResult("prompt"),
                ModelRequestScope.LowLevel,
                "low-level"
            ),
            new()
            {
                Retry = retry =>
                {
                    retries.Add(retry);
                    return Task.FromResult(false);
                },
            },
            deadline.Token
        );
        Assert.Contains("fallback accepted", result.AssistantMessage!.ToJsonString());
        Assert.Equal("b/wire", result.AssistantMessage["__meta"]!["modelId"]!.GetValue<string>());
        Assert.Equal(2, peer.RequestCount);
        var retry = Assert.Single(retries);
        Assert.False(retry.Final);
        Assert.Equal("400", retry.Status);
        Assert.True(retry.Reason.Length <= 241);
        var response = JsonNode.Parse(
            await File.ReadAllTextAsync(
                Assert.Single(
                    Directory.GetFiles(
                        Path.Combine(temp.Path, "state", "logs"),
                        "*_res.json",
                        SearchOption.AllDirectories
                    )
                )
            )
        )!;
        var failed = Assert.Single(response["attempts"]!.AsArray())!;
        Assert.DoesNotContain("model_not_found", failed["body"]!.ToJsonString());
        Assert.True(Encoding.UTF8.GetByteCount(failed["body"]!.GetValue<string>()) <= 65536);
    }
}
