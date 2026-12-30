using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class HttpErrorClassificationTests
{
    [Theory]
    [InlineData("openai-responses", "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"context_length_exceeded\",\"message\":\"invalid\"}}}\n\n", true)]
    [InlineData("openai-completions", "data: {\"error\":{\"code\":\"context_length_exceeded\"}}\n\n", true)]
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
            new() { Turn = new() { RecoverContext = (_, _) =>
            {
                attempts++;
                return Task.FromResult<RequestHistory?>(null);
            }}}, CancellationToken.None));
        Assert.True(attempts == (expected ? 1 : 0), failure.Message);
    }

    [Theory]
    [InlineData("the prompt is longer than the context length currently available to the model", null)]
    [InlineData("prompt is too long: 35100 tokens > 32000 maximum", 32000)]
    [InlineData("This model's maximum context length is 32000 tokens. However, your prompt contains 34000 input tokens.", 32000)]
    [InlineData("input (34000 tokens) is larger than the max context size (32000 tokens). skipping", 32000)]
    public void Local_context_rejections_preserve_the_reported_limit(string message, int? limit)
    {
        Assert.True(RequestSizeDiagnostics.ContextRejected(message));
        Assert.Equal(limit, RequestSizeDiagnostics.ReportedLimit(message));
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
