using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class OutboundMcpResultsTests
{

    [Fact]
    public async Task Official_peer_source_normalization_retains_metadata_mixed_content_audio_resources_and_image_references_in_real_native_calls()
    {
        using var temp = new TempDirectory();
        await using var peer = await OutboundSdkPeer.StartAsync(temp.Path);
        await using var f = await OutboundMcpFixture.CreateAsync();
        await f.ConfigureAsync(peer.Url + "/mcp");
        var script = await f.ScriptAsync(
            "kinds = ['object', 'array', 'text', 'primitive-text', 'structured', 'duplicate', 'mixed', 'annotated', 'meta', 'error', 'audio', 'resource', 'image']\nvalues = {}\nfor kind in kinds:\n    values[kind] = call_tool('mcp:peer/result', {'kind': kind})\nreturn values"
        );
        Assert.Equal("completed", script!["status"]!.GetValue<string>());
        var values = script["result"]!.AsObject();
        Assert.Equal("business", values["object"]!["output"]!.GetValue<string>());
        Assert.IsType<JsonArray>(values["array"]);
        Assert.Equal("hello", values["text"]!.GetValue<string>());
        Assert.Equal("false", values["primitive-text"]!.GetValue<string>());
        Assert.Equal(1, values["structured"]!["a"]!.GetValue<int>());
        Assert.True(JsonNode.DeepEquals(values["structured"], values["duplicate"]));
        Assert.Equal("explanation", values["mixed"]!["content"]![0]!["text"]!.GetValue<string>());
        Assert.Equal(
            "assistant",
            values["annotated"]!["content"]![0]!["annotations"]!["audience"]![0]!.GetValue<string>()
        );
        Assert.True(values["meta"]!["_meta"]!["retained"]!.GetValue<bool>());
        Assert.Empty(values["meta"]!["content"]!.AsArray());
        Assert.True(values["error"]!["isError"]!.GetValue<bool>());
        Assert.Empty(values["error"]!["content"]!.AsArray());
        // Audio blocks leave the text content; bytes that aren't a supported clip become a note.
        Assert.Equal(
            "audio remains data",
            values["audio"]!["content"]![0]!["text"]!.GetValue<string>()
        );
        Assert.Contains(
            "Audio content was not kept",
            values["audio"]!["output"]!.GetValue<string>()
        );
        Assert.Equal(
            "AA==",
            values["resource"]!["content"]![0]!["resource"]!["blob"]!.GetValue<string>()
        );
        var image = values["image"]!.AsObject();
        Assert.Equal("mixed", image["_meta"]!["note"]!.GetValue<string>());
        Assert.Equal("pixels and explanation", image["content"]![0]!["text"]!.GetValue<string>());
        var occurrence = Assert.Single(image["parts"]!.AsArray().OfType<JsonObject>());
        Assert.NotNull(occurrence["inlineDataRef"]);
        Assert.Equal("assistant", occurrence["annotations"]!["audience"]![0]!.GetValue<string>());
        Assert.Equal("retained", occurrence["_meta"]!["imageNote"]!.GetValue<string>());
        var reference = occurrence["inlineDataRef"]!.AsObject();
        Assert.NotEmpty(await f.Manager.Images.ReadAsync(reference));
        Assert.False(image.ContainsKey("inlineDataItems"));
        Assert.DoesNotContain("iVBOR", image.ToJsonString());
        var direct = await f.CallAsync(f.First, "result", new JsonObject { ["kind"] = "image" });
        Assert.Equal(
            "assistant",
            direct!["inlineDataItems"]![0]!["annotations"]!["audience"]![0]!.GetValue<string>()
        );
        await TurnAsync(
            f,
            [
                ("result", "array"),
                ("result", "text"),
                ("result", "meta"),
                ("result", "error"),
                ("result", "audio"),
                ("result", "resource"),
                ("result", "image"),
                ("result", "wav"),
            ]
        );
        var responses = ToolResponses(f.First);
        Assert.IsType<JsonArray>(responses[0]["response"]);
        Assert.Equal("hello", responses[1]["response"]!["output"]!.GetValue<string>());
        Assert.True(responses[2]["response"]!["_meta"]!["retained"]!.GetValue<bool>());
        Assert.True(responses[3]["response"]!["isError"]!.GetValue<bool>());
        Assert.Equal(
            "audio remains data",
            responses[4]["response"]!["content"]![0]!["text"]!.GetValue<string>()
        );
        Assert.DoesNotContain("inlineData", responses[4].ToJsonString());
        Assert.Equal(
            "AA==",
            responses[5]["response"]!["content"]![0]!["resource"]!["blob"]!.GetValue<string>()
        );
        var persisted = f.First.History().Single(row => row["role"]?.GetValue<string>() == "tool");
        Assert.Single(
            persisted["parts"]!.AsArray().OfType<JsonObject>(),
            part => part["inlineDataRef"] is not null
        );
        // The valid clip is an audio part of its call; its base64 is in neither history nor Archive.
        var clip = Assert.Single(
            persisted["parts"]!.AsArray().OfType<JsonObject>(),
            part => part["audioRef"] is not null
        );
        Assert.Equal(responses[7]["tool_use_id"]!.GetValue<string>(), clip["toolUseId"]!.GetValue<string>());
        Assert.Equal("audio/wav", clip["audioRef"]!["mimeType"]!.GetValue<string>());
        Assert.Equal(100, clip["audioRef"]!["durationMs"]!.GetValue<long>());
        Assert.Equal("a short clip", responses[7]["response"]!["content"]![0]!["text"]!.GetValue<string>());
        Assert.DoesNotContain("UklGR", persisted.ToJsonString());
        Assert.DoesNotContain("iVBOR", persisted.ToJsonString());
        Assert.DoesNotContain(
            "iVBOR",
            f.First.Archive.ReadMessages()
                .Single(row =>
                    row.MessageJson.Contains("\"role\":\"tool\"", StringComparison.Ordinal)
                )
                .MessageJson
        );
        var hydrated = await f.Manager.Images.HydrateAsync(
            f.First.History(),
            "responses",
            audioInput: true
        );
        var outputs = ResponsesRequestSerializer
            .ConvertHistory(hydrated, "synthetic")
            .OfType<JsonObject>()
            .Where(row => row["type"]?.GetValue<string>() == "function_call_output")
            .ToArray();
        Assert.Contains(
            outputs[^2]["output"]!.AsArray(),
            block => block?["type"]?.GetValue<string>() == "input_image"
        );
        var heard = outputs[^1]["output"]!.AsArray();
        Assert.Equal("input_audio", heard[^1]!["type"]!.GetValue<string>());
        Assert.StartsWith(
            "data:audio/wav;base64,UklGR",
            heard[^1]!["audio_url"]!.GetValue<string>()
        );
        Assert.StartsWith("[AUDIO: id=", heard[^2]!["text"]!.GetValue<string>());
        Assert.Single(
            await peer.EventsAsync(),
            row => row["kind"]!.GetValue<string>() == "initialize"
        );
    }

    private static JsonObject[] ToolResponses(SessionOwner owner) =>
        owner
            .History()
            .Where(row => row["role"]?.GetValue<string>() == "tool")
            .SelectMany(row => row["parts"]!.AsArray())
            .OfType<JsonObject>()
            .Where(part => part["functionResponse"] is not null)
            .Select(part => part["functionResponse"]!.AsObject())
            .ToArray();

    // The actual turn executor, strict JSON/Archive save lane, and owner-backed tools;
    // only the provider's requested calls are synthetic, with no paid model effect.
    private static async Task TurnAsync(OutboundMcpFixture f, (string Tool, string Kind)[] requests)
    {
        var parts = new JsonArray();
        foreach (var (tool, kind) in requests)
            parts.Add(
                new JsonObject
                {
                    ["functionCall"] = OutboundMcpFixture.Call(
                        tool,
                        new JsonObject { ["kind"] = kind }
                    ),
                }
            );
        var chat = new PlannedChat(new JsonObject { ["role"] = "model", ["parts"] = parts });
        var host = new LocalSessionTurnHost(
            f.First.Entry,
            f.First.AuthorityStore,
            chat,
            f.Tools(f.First)
        );
        Assert.True(await host.TryClaimBusyAsync());
        try
        {
            await host.ChatAsync("outbound-qualification");
        }
        finally
        {
            await host.ReleaseBusyAsync();
        }
    }

    private sealed class PlannedChat(JsonObject calls) : IChatService
    {
        private int turns;

        public Task<ChatResult> ChatAsync(
            string sessionId,
            IReadOnlyList<JsonObject> history,
            CancellationToken token
        ) =>
            Task.FromResult(
                new ChatResult(
                    Interlocked.Increment(ref turns) == 1
                        ? calls
                        : new JsonObject
                        {
                            ["role"] = "model",
                            ["parts"] = new JsonArray(new JsonObject { ["text"] = "done" }),
                        }
                )
            );
    }
}
