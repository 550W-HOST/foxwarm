using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class RequestLifecycleTests
{
    private const string Done =
        "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"done\"}]}]}}\n\n";

    private static HostModels Route(Uri uri, JsonObject? redaction = null)
    {
        JsonObject Provider(string model) => new()
        {
            ["providerType"] = "openai-responses",
            ["baseUrl"] = uri.ToString(),
            ["models"] = new JsonArray(model),
            ["textRedaction"] = redaction?.DeepClone() ?? JsonValue.Create(false),
        };
        return HostModels.Parse(new JsonObject
        {
            ["providers"] = new JsonObject
            {
                ["a"] = Provider("first"),
                ["b"] = Provider("second"),
                ["route"] = new JsonObject
                {
                    ["providerType"] = "failover",
                    ["targets"] = new JsonArray("a/first", "b/second"),
                    ["failureThreshold"] = 1,
                },
            },
        }, new());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_fresh_manifest_only_restarts_timing_when_retry_consumes_input(bool consumed)
    {
        using var temp = new TempDirectory();
        using var journal = new LlmRequestJournalStore(temp.Path);
        await using var peer = new ScriptedResponsesSequenceServer(2, (n, stream, _) =>
            LoopbackResponsesServer.WriteResponseAsync(stream, n == 0 ? 503 : 200,
                n == 0 ? "application/json" : "text/event-stream",
                Encoding.UTF8.GetBytes(n == 0 ? "unavailable" : Done)));
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var events = new List<string>();
        long waitStarted = 0, waitEnded = 0;
        var owner = TestModelOwners.Create(http, ResponsesWsTests.Options(peer.BaseUri), new(),
            async (_, token) =>
            {
                events.Add("wait");
                waitStarted = Stopwatch.GetTimestamp();
                // Measure the actual wait; no assumption about timer or scheduler precision.
                await Task.Delay(50, token);
            }, journal: journal);
        var manifests = new List<string>();
        RequestHistory Input(string text) => RequestHistory.FromMutable([ResponsesWsTests.Message("user", text)]);
        var answer = await owner.RequestAsync(
            new(
                "s",
                owner.Capture(Route(peer.BaseUri), "route", null),
                "cache",
                "turn",
                Input("initial"),
                (_, _) => Task.FromResult("prompt"),
                ModelRequestScope.Canonical,
                "normal-turn"
            )
            {
                MaxAttempts = 2,
            },
            new()
            {
                Retry = retry =>
                {
                    events.Add($"retry:{retry.Attempt}/{retry.MaxRetries}");
                    return Task.FromResult(false);
                },
                BeginAttempt = () => events.Add("prepared"),
                JournalRequestStarted = manifests.Add,
                Turn = new()
                {
                    PrepareRetry = _ =>
                    {
                        waitEnded = Stopwatch.GetTimestamp();
                        events.Add("safe point");
                        return Task.FromResult<RequestHistory?>(consumed ? Input("consumed") : null);
                    },
                    AdoptSelection = (leaf, _, failover, _) =>
                    {
                        events.Add($"{leaf.Key}:{failover}");
                        return Task.FromResult<RequestHistory?>(failover && !consumed ? Input("adopted") : null);
                    },
                },
            },
            default
        );
        Assert.Equal(["a/first:False", "prepared", "retry:1/2", "wait", "safe point", "b/second:True", "prepared"], events);
        Assert.Equal(2, manifests.Distinct().Count());
        Assert.Equal(manifests[1], answer.JournalRequestId);
        Assert.Equal(1, answer.JournalAttempt);
        Assert.Contains(consumed ? "consumed" : "adopted", (await peer.RequestAt(1)).Body);
        var elapsed = (double)answer.AssistantMessage!["__meta"]!["llmRequestTiming"]!["durationMs"]!;
        if (consumed)
            Assert.True(elapsed <= Stopwatch.GetElapsedTime(waitEnded).TotalMilliseconds);
        else
            Assert.True(elapsed >= Stopwatch.GetElapsedTime(waitStarted, waitEnded).TotalMilliseconds);
    }

    [Fact]
    public async Task A_detector_outage_consumes_an_attempt_without_sending_or_cooling_the_leaf()
    {
        const string secret = "private-value";
        using var keys = new TextRedactionKeys();
        using var journal = new LlmRequestJournalStore(keys.DataRoot);
        await using var detector = await TextDetectionPeer.StartAsync(secret);
        var checks = 0;
        detector.Intercept = (context, _) =>
        {
            if (Interlocked.Increment(ref checks) > 1)
                return Task.FromResult(false);
            context.Response.StatusCode = 503;
            return Task.FromResult(true);
        };
        await using var peer = new ScriptedResponsesSequenceServer(1, (_, stream, _) =>
            LoopbackResponsesServer.WriteResponseAsync(stream, 200, "text/event-stream", Encoding.UTF8.GetBytes(Done)));
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var owner = TestModelOwners.Create(http, ResponsesWsTests.Options(peer.BaseUri), new(),
            (_, _) => Task.CompletedTask, journal: journal, secrets: keys.Secrets);
        var catalog = Route(peer.BaseUri, TextRedactionTests.Settings(detector.Endpoint));
        var retries = new List<ModelRetryEvent>();
        var starts = 0;
        var ids = new List<string>();
        var result = await owner.RequestAsync(
            new(
                "s",
                owner.Capture(catalog, "route", null),
                "cache",
                "turn",
                RequestHistory.FromMutable([ResponsesWsTests.Message("user", secret)]),
                (_, _) => Task.FromResult(""),
                ModelRequestScope.LowLevel,
                "low-level"
            )
            {
                Definitions = _ => [],
                MaxAttempts = 2,
            },
            new()
            {
                Retry = retry => { retries.Add(retry); return Task.FromResult(false); },
                BeginAttempt = () => starts++,
                JournalRequestStarted = ids.Add,
            },
            default
        );
        Assert.Equal("text-redaction", Assert.Single(retries).Kind);
        Assert.True(checks >= 2);
        Assert.Equal(1, starts);
        Assert.Equal(1, peer.RequestCount);
        var body = (await peer.RequestAt(0)).Body;
        Assert.DoesNotContain(secret, body);
        Assert.Contains(TextRedactor.Prefix, body);
        Assert.Equal("first", (string?)JsonNode.Parse(body)!["model"]);
        Assert.Equal(2, ids.Count);
        Assert.Equal(ids[0], ids[1]);
        Assert.Equal(2, result.JournalAttempt);
        var attempt = Assert.Single((await journal.ReconstructAsync(ids[0]))["attempts"]!.AsArray());
        Assert.Equal(2, (int)attempt!["start"]!["attempt"]!);
    }
}
