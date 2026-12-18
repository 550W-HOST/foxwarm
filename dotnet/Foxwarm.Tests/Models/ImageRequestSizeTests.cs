using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Models;
using Foxwarm.Sessions;
using SkiaSharp;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class ImageRequestSizeTests
{
    private static HostModels Catalog(Uri uri, string protocol, int count = 2) =>
        HostModels.Parse(new JsonObject
        {
            ["providers"] = new JsonObject
            {
                ["p"] = new JsonObject
                {
                    ["providerType"] = protocol,
                    ["baseUrl"] = uri.ToString(),
                    ["contextLimit"] = 1000000,
                    ["maxRequestImages"] = count,
                    ["models"] = new JsonArray("m"),
                },
            },
        }, new());

    private static async Task<JsonObject> Picture(ImageBlobStore store, int i)
    {
        var reference = await store.PutAsync(
            ImageCodecTests.Raster(SKEncodedImageFormat.Png, i), "image/png", "picture-" + i
        );
        return new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject { ["inlineDataRef"] = reference }),
        };
    }

    private static async Task<JsonObject> Generated(ImageBlobStore store)
    {
        var part = await HostedResponsesTools.PutGeneratedImageAsync(
            store, ImageCodecTests.Raster(SKEncodedImageFormat.Png), "image/png", "edited", default
        );
        part["providerMeta"] = JsonNode.Parse("""
            {"openaiResponses":{"sourceModelId":"p/m","outputItem":{"type":"image_generation_call","id":"gen"}}}
            """);
        return new JsonObject { ["role"] = "model", ["parts"] = new JsonArray(part) };
    }

    [Fact]
    public async Task Native_edits_keep_the_verified_original_even_if_it_alone_exceeds_the_budget()
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var edited = await Generated(store);
        var reference = edited["parts"]![0]!["inlineDataRef"]!.AsObject();
        var data = Convert.ToBase64String(await store.ReadAsync(reference));
        var rows = new[] { await Picture(store, 1), edited };
        var budget = new ImageRequestBudget(data.Length - 1, 5);
        var prepared = await store.HydrateAsync(rows, "responses", concreteModelId: "p/m", imageBudget: budget);
        var input = ResponsesRequestSerializer.ConvertHistoryWithImages(prepared, "p/m", store);
        Assert.Equal(data.Length, budget.NativeBytes);
        Assert.Equal(0, budget.ImageCount);
        Assert.Equal(data, (string?)input[1]!["result"]);
        File.Delete(store.BlobFile(reference["blobId"]!.ToString()));
        await Assert.ThrowsAsync<ImageInputException>(() => store.HydrateAsync(
            rows, "responses", concreteModelId: "p/m", imageBudget: new(100000, 2, labelsOnly: true)
        ));
    }

    private const string Generic = """{"error":{"type":"invalid_request_error","message":"Invalid request"}}""";
    private const string Success = "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"ok\"}]}]}}\n\n";

    [Theory]
    [InlineData(413, Generic, true, false)]
    [InlineData(400, "{\"error\":{\"type\":\"request_too_large\"}}", false, true)]
    [InlineData(422, "{\"error\":{\"code\":\"RequestBodyTooLarge\"}}", true, true)]
    [InlineData(200, "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"payload_too_large\"}}}\n\n", false, false)]
    public async Task Only_the_rejected_plan_drops_the_tail_and_native_replay_across_repair_rounds(
        int status, string error, bool background, bool alreadyShort
    )
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        JsonObject[] rows = [
            await Picture(store, 1), await Picture(store, 2), await Picture(store, 3),
            await Generated(store), ResponsesWsTests.Message("user", "tail-text"),
        ];
        var saved = rows.Select(r => r.ToJsonString()).ToArray();
        var plan = new CompactPlannerHistory(new CompactCandidates(rows, 4, [], [], 0, 0, []));
        if (alreadyShort)
            plan.OmitTail();
        plan.PlannerMessages.Add(ResponsesWsTests.Message("user", "plan-instruction"));
        await using var peer = new ScriptedResponsesSequenceServer(4, (index, stream, request) =>
            LoopbackResponsesServer.WriteResponseAsync(
                stream, index == 0 ? status : 200,
                index == 0 && status != 200 ? "application/json" : "text/event-stream",
                Encoding.UTF8.GetBytes(index == 0 ? error : Success)
            ));
        var catalog = Catalog(peer.BaseUri, "openai-responses");
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var owner = TestModelOwners.Create(http, ResponsesWsTests.Options(peer.BaseUri), new(), images: store);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        Task<ChatResult> Send(CompactPlannerHistory? planner) => owner.RequestAsync(
            "s", owner.Capture(catalog, "p/m", null), "cache", "turn",
            planner?.ForRequest() ?? RequestHistory.FromMutable(rows), (_, _) => Task.FromResult("prompt"),
            null, null, null, null, stop.Token,
            planner is null ? ModelRequestScope.Canonical
                : background ? ModelRequestScope.BackgroundCompactPlan : ModelRequestScope.CompactPlan,
            journalPurpose: planner is null ? "normal-turn" : "compact-plan",
            plannerHistory: planner
        );
        await Send(plan);
        plan.PlannerMessages.Add(ResponsesWsTests.Message("user", "repair-feedback"));
        await Send(plan);
        await Send(null);
        Assert.Equal(4, peer.RequestCount);
        var inputs = (await Task.WhenAll(Enumerable.Range(0, 4).Select(peer.RequestAt)))
            .Select(request => JsonNode.Parse(request.Body)!["input"]!.ToJsonString()).ToArray();
        Assert.Equal(!alreadyShort, inputs[0].Contains("tail-text"));
        foreach (var i in new[] { 0, 3 })
        {
            Assert.Contains("image_generation_call", inputs[i]);
            Assert.Contains("omitted=budget", inputs[i]);
            Assert.Equal(2, inputs[i].Split(";base64,").Length);
        }
        foreach (var i in new[] { 1, 2 })
        {
            var input = inputs[i];
            Assert.DoesNotContain("image_generation_call", input);
            Assert.DoesNotContain("base64", input);
            Assert.DoesNotContain("tail-text", input);
            Assert.Contains("edited", input);
            Assert.Contains("picture-3", input);
            Assert.Contains("plan-instruction", input);
        }
        Assert.Contains("repair-feedback", inputs[2]);
        Assert.Equal(saved, rows.Select(r => r.ToJsonString()));
    }

    [Theory]
    [InlineData(400, Generic, 1, false)]
    [InlineData(400, "{\"error\":{\"code\":\"too_many_images\"}}", 1, false)]
    [InlineData(400, "{\"error\":{\"message\":\"request_too_large\"}}", 1, false)]
    [InlineData(400, "{\"error\":{\"code\":\"context_length_exceeded\"}}", 2, false)]
    [InlineData(413, Generic, 2, true)]
    [InlineData(400, "{\"error\":{\"status\":413}}", 2, true)]
    [InlineData(200, "data: {\"error\":{\"type\":\"request_too_large\"}}\n\n", 2, true)]
    public async Task Completions_only_retries_a_smaller_form_and_keeps_context_errors_separate(
        int status, string error, int expectedAttempts, bool dropImages
    )
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        JsonObject[] rows = [await Picture(store, 1), ResponsesWsTests.Message("user", "tail-text")];
        var plan = new CompactPlannerHistory(new CompactCandidates(rows, 1, [], [], 0, 0, []));
        await using var peer = new ScriptedResponsesSequenceServer(3, (_, stream, _) =>
            LoopbackResponsesServer.WriteResponseAsync(stream, status,
                status == 200 ? "text/event-stream" : "application/json", Encoding.UTF8.GetBytes(error)));
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var owner = TestModelOwners.Create(http, ResponsesWsTests.Options(peer.BaseUri), new(), images: store);
        var catalog = Catalog(peer.BaseUri, "openai-completions");
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var failure = await Assert.ThrowsAsync<ModelRequestException>(() => owner.RequestAsync(
            "s", owner.Capture(catalog, "p/m", null), "cache", "turn", plan.ForRequest(),
            (_, _) => Task.FromResult("prompt"), null, null, null, null, stop.Token,
            ModelRequestScope.CompactPlan, journalPurpose: "compact-plan", plannerHistory: plan
        ));
        Assert.Equal(expectedAttempts, peer.RequestCount);
        var last = (await peer.RequestAt(expectedAttempts - 1)).Body;
        Assert.Equal(!dropImages, last.Contains(";base64,"));
        Assert.Equal(expectedAttempts == 1, last.Contains("tail-text"));
        Assert.Contains($"{Encoding.UTF8.GetByteCount(last)} UTF-8 bytes", failure.Final.Reason);
        Assert.DoesNotContain("picture-1", failure.Final.Reason);
    }

    [Theory]
    [InlineData("Canonical", true)]
    [InlineData("Btw", true)]
    [InlineData("Review", true)]
    [InlineData("LowLevel", false)]
    public async Task A_normal_413_ends_the_request_without_compaction_or_retry(string name, bool limited)
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        await using var peer = new ScriptedResponsesSequenceServer(2, (_, stream, _) =>
            LoopbackResponsesServer.WriteResponseAsync(stream, 413, "application/json", Encoding.UTF8.GetBytes(Generic)));
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var owner = TestModelOwners.Create(http, ResponsesWsTests.Options(peer.BaseUri), new(), images: store);
        var catalog = Catalog(peer.BaseUri, "openai-responses", count: 1);
        var rows = new[] { await Picture(store, 1), await Picture(store, 2) };
        var failure = await Assert.ThrowsAsync<ModelRequestException>(() => owner.RequestAsync(
            "s", catalog, "p/m", null, "cache", "turn", rows, (_, _) => Task.FromResult("prompt"),
            null, null, null, null, default, Enum.Parse<ModelRequestScope>(name)
        ));
        Assert.Equal(1, peer.RequestCount);
        var request = (await peer.RequestAt(0)).Body;
        Assert.Equal(limited, request.Contains("omitted=budget"));
        Assert.Equal("413", failure.Final.Status);
        if (limited)
        {
            Assert.Contains("HTTP 413", failure.Final.Reason);
            Assert.Contains("1/1 input images", failure.Final.Reason);
        }
    }

    [Fact]
    public async Task WebSocket_structured_body_rejection_recovers_on_a_fresh_connection()
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        await using var peer = await WsPeer.StartAsync();
        peer.Exchange = (_, index, send) => send(index == 1
            ? JsonNode.Parse("""{"type":"error","status":413,"error":{"type":"invalid_request_error"}}""")!.AsObject()
            : new JsonObject { ["type"] = "response.completed", ["response"] = ResponsesWsTests.Response(index) }
        );
        await using var ws = new ResponsesWsTransport(Foxwarm.Net.EgressPolicy.Unguarded);
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var owner = TestModelOwners.Create(http, ResponsesWsTests.Options(peer.Uri), new(), websockets: ws, images: store);
        var catalog = Catalog(peer.Uri, "openai-ws");
        var plan = new CompactPlannerHistory(new CompactCandidates([await Picture(store, 1)], 1, [], [], 0, 0, []));
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var result = await owner.RequestAsync(
            "s", owner.Capture(catalog, "p/m", null), "cache", "turn", plan.ForRequest(),
            (_, _) => Task.FromResult("prompt"), null, null, null, null, stop.Token,
            ModelRequestScope.CompactPlan, journalPurpose: "compact-plan", plannerHistory: plan
        );
        result.FinalizeHistory(null);
        Assert.Equal(2, peer.Connections);
        Assert.Contains(";base64,", peer.Requests[0]["input"]!.ToJsonString());
        Assert.Contains("omitted=budget", peer.Requests[1]["input"]!.ToJsonString());
        Assert.DoesNotContain(";base64,", peer.Requests[1]["input"]!.ToJsonString());
    }

    [Fact]
    public async Task WebSocket_sends_a_new_full_request_only_when_the_budget_crossing_changes_old_items()
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        await using var peer = await WsPeer.StartAsync();
        await using var ws = new ResponsesWsTransport(Foxwarm.Net.EgressPolicy.Unguarded);
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var owner = TestModelOwners.Create(http, ResponsesWsTests.Options(peer.Uri), new(), websockets: ws, images: store);
        var catalog = Catalog(peer.Uri, "openai-ws");
        List<JsonObject> history = [];
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        for (var i = 1; i <= 4; i++)
        {
            history.Add(await Picture(store, i));
            var result = await owner.RequestAsync(
                "s", catalog, "p/m", null, "cache", "turn", history, (_, _) => Task.FromResult("prompt"),
                null, null, null, null, stop.Token, ModelRequestScope.Canonical
            );
            var reply = Assert.IsType<JsonObject>(result.AssistantMessage);
            history.Add(reply);
            result.FinalizeHistory([reply]);
        }
        Assert.Null(peer.Requests[0]["previous_response_id"]);
        Assert.Equal("response-1", (string?)peer.Requests[1]["previous_response_id"]);
        Assert.Null(peer.Requests[2]["previous_response_id"]);
        Assert.Contains("omitted=budget", peer.Requests[2]["input"]!.ToJsonString());
        Assert.Equal("response-3", (string?)peer.Requests[3]["previous_response_id"]);
        Assert.Single(peer.Requests[3]["input"]!.AsArray());
    }
}
