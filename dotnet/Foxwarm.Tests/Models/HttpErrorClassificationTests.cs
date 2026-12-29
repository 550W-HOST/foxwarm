using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class HttpErrorClassificationTests
{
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
