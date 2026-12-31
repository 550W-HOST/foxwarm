using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed partial class RequestPrefixTests
{
    [Theory]
    [InlineData(false, false, false, false, true)]
    [InlineData(true, true, false, false, true)]
    [InlineData(false, false, true, false, false)]
    [InlineData(true, false, true, true, true)]
    [InlineData(true, true, true, false, false)]
    public async Task Ordinary_and_committed_compaction_share_instructions_tools_and_full_history_prefix(
        bool websocket,
        bool background,
        bool hostedTools,
        bool overrideChoice,
        bool changeAfterSplit
    )
    {
        using var temp = new TempDirectory();
        var captures = new List<JsonObject>();
        JsonObject Response(string body, int index)
        {
            captures.Add(JsonNode.Parse(body)!.AsObject());
            return ResponseBody(index == 1 ? SummarizeCandidates(body) : null);
        }
        await using var peer = websocket
            ? null
            : new ScriptedResponsesSequenceServer(
                2,
                async (index, stream, captured) =>
                {
                    var response = Response(captured.Body, index);
                    await LoopbackResponsesServer.WriteResponseAsync(
                        stream,
                        200,
                        "text/event-stream",
                        Encoding.UTF8.GetBytes(Event(response))
                    );
                }
            );
        await using var wsPeer = websocket
            ? await WsPeer.StartAsync((wire, number) => Response(wire.ToJsonString(), number - 1))
            : null;
        await using var manager = await CreateManager(
            temp.Path,
            wsPeer?.Uri ?? peer!.BaseUri,
            websocket: websocket,
            background: background,
            hostedTools: hostedTools,
            overrideChoice: overrideChoice,
            messageEffort: true,
            routedSeparateImages: !hostedTools
        );
        var owner = await manager.CreateNamedAsync("main", "prefix", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await Append(owner, Text("older-a " + new string('a', 2500)));
        var change = new EffortChangeRecord("synthetic/wire", "high", "low").ToRow();
        if (!changeAfterSplit)
            await Append(owner, change);
        await owner.UpdateSettingsAsync(new JsonObject { ["effort"] = "low" }, false);
        await Append(owner, Text("older-b " + new string('b', 2500), "model"));
        await Append(
            owner,
            new JsonObject
            {
                ["role"] = "model",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["functionCall"] = new JsonObject
                        {
                            ["id"] = "historical-read",
                            ["name"] = "read",
                            ["args"] = new JsonObject { ["filePath"] = "synthetic.txt" },
                        },
                    }
                ),
            }
        );
        await Append(
            owner,
            new JsonObject
            {
                ["role"] = "tool",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["functionResponse"] = new JsonObject
                        {
                            ["tool_use_id"] = "historical-read",
                            ["name"] = "read",
                            ["response"] = new JsonObject
                            {
                                ["output"] = "Synthetic historical result.",
                            },
                        },
                    }
                ),
            }
        );
        await Append(owner, Text("older-c " + new string('c', 2500)));
        await Append(owner, Text("older-d " + new string('d', 2500)));
        await Append(owner, Text("older-e " + new string('e', 2500), "model"));
        await Append(owner, Text("recent-f"));
        await Append(owner, Text("recent-g", "model"));
        if (changeAfterSplit)
            await Append(owner, change);
        await Turn(owner);
        Assert.False(owner.Processing);
        var before = owner.Entry.Snapshot();
        var memoryPath = Path.Combine(temp.Path, "work", "memory", "prefix.md");
        await File.WriteAllTextAsync(memoryPath, "Refreshed memory after compact commit.");
        owner.Registry.TriggerOverride = _ => owner.StartProcessing();
        var admission = await owner.Compactor.StartManualAsync(keepPercent: .5);
        Assert.True(admission.Started);
        Assert.Equal(background, admission.Background);
        await owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(25));

        Assert.Equal(2, captures.Count);
        // Awaited planning can extend the ordinary connection; the background planner cannot.
        var chained = captures[1]["previous_response_id"] is not null;
        if (chained)
        {
            Assert.True(websocket && !background);
            Assert.Equal("synthetic-reply", captures[1]["previous_response_id"]!.ToString());
        }
        else
            Assert.Equal(Instructions(captures[0]), Instructions(captures[1]));
        Assert.Equal(captures[0]["tools"]!.ToJsonString(), captures[1]["tools"]!.ToJsonString());
        Assert.True(JsonNode.DeepEquals(captures[0]["tool_choice"], captures[1]["tool_choice"]));
        var tools = captures[1]["tools"]!.AsArray();
        var child = tools.Single(tool => (string?)tool!["name"] == "create_child_session");
        Assert.Equal("object", (string?)child!["parameters"]!["properties"]!["newAgent"]!["type"]);
        Assert.Equal(
            hostedTools ? "image_generation" : "function",
            tools[^1]!["type"]!.GetValue<string>()
        );
        if (hostedTools)
        {
            Assert.Equal("web_search", tools[^2]!["type"]!.GetValue<string>());
            Assert.Equal("high", tools[^2]!["search_context_size"]!.GetValue<string>());
            Assert.Equal(
                "example.test",
                tools[^2]!["filters"]!["allowed_domains"]![0]!.GetValue<string>()
            );
            Assert.Equal("US", tools[^2]!["user_location"]!["country"]!.GetValue<string>());
            Assert.Equal("image-model", tools[^1]!["model"]!.GetValue<string>());
            Assert.Equal("edit", tools[^1]!["action"]!.GetValue<string>());
            Assert.Equal("1024x1024", tools[^1]!["size"]!.GetValue<string>());
            Assert.Equal("high", tools[^1]!["quality"]!.GetValue<string>());
            Assert.Equal("opaque", tools[^1]!["background"]!.GetValue<string>());
            Assert.Equal("webp", tools[^1]!["output_format"]!.GetValue<string>());
            Assert.Equal(80, tools[^1]!["output_compression"]!.GetValue<int>());
            Assert.Equal(0, tools[^1]!["partial_images"]!.GetValue<int>());
            if (overrideChoice)
                Assert.Equal(
                    "image_generation",
                    captures[1]["tool_choice"]!["type"]!.GetValue<string>()
                );
            else
                Assert.Equal(
                    background ? "auto" : "required",
                    captures[1]["tool_choice"]!.GetValue<string>()
                );
        }
        else
        {
            Assert.All(tools, tool => Assert.Equal("function", tool!["type"]!.GetValue<string>()));
            Assert.Contains(tools, tool => tool?["name"]?.ToString() == "generate_image");
        }
        Assert.Equal(
            captures[0]["prompt_cache_key"]!.ToJsonString(),
            captures[1]["prompt_cache_key"]!.ToJsonString()
        );
        if (websocket && background)
            Assert.Equal(2, wsPeer!.Connections);

        var normal = captures[0]["input"]!.AsArray();
        var compact = captures[1]["input"]!.AsArray();
        Assert.Equal("high", captures[0]["reasoning"]!["effort"]!.ToString());
        Assert.Equal(
            captures[0]["reasoning"]!.ToJsonString(),
            captures[1]["reasoning"]!.ToJsonString()
        );
        static bool Update(JsonNode? item) => item?["type"]?.ToString() == "configuration_update";
        Assert.Equal("low", Assert.Single(normal, Update)!["reasoning"]!["effort"]!.ToString());
        if (chained)
            Assert.Single(compact);
        else
        {
            Assert.Equal(normal.Count + 2, compact.Count);
            for (var i = 0; i < normal.Count; i++)
                Assert.Equal(normal[i]!.ToJsonString(), compact[i]!.ToJsonString());
            Assert.Contains("Synthetic completed reply.", compact[^2]!.ToJsonString());
        }
        Assert.Contains("sourceStart", compact[^1]!.ToJsonString());
        Assert.Contains(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
        Assert.Contains(
            "Refreshed memory after compact commit.",
            owner.Entry.Snapshot().AuthorityEnvelope["persistentMemorySnapshot"]!.GetValue<string>()
        );
        Assert.Equal(
            before.AuthorityEnvelope["promptCacheKey"]!.GetValue<string>(),
            owner.Entry.Snapshot().AuthorityEnvelope["promptCacheKey"]!.GetValue<string>()
        );
    }

    [Fact]
    public async Task Switching_endpoints_within_a_provider_keeps_WebSocket_continuations_on_their_own_leaf()
    {
        using var temp = new TempDirectory();
        await using var first = await WsPeer.StartAsync();
        await using var second = await WsPeer.StartAsync();
        await using var manager = await CreateManager(temp.Path, first.Uri, websocket: true);
        await manager.Models.ConfigurationOwner!.SaveAsync(new JsonObject
        {
            ["yaml"] = $$"""
                default: synthetic/wire
                providers:
                  synthetic:
                    providerType: openai-ws
                    baseUrl: '{{first.Uri}}'
                    apiKey: first-key
                    models:
                      - wire
                      - id: second
                        upstreamModelId: wire
                        baseUrl: '{{second.Uri}}'
                        apiKey: second-key
                """,
        });
        var owner = await manager.CreateNamedAsync("main", "switch", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await Turn(owner);
        await Turn(owner);
        await owner.UpdateSettingsAsync(new JsonObject { ["model"] = "synthetic/second" }, false);
        await Turn(owner);
        await Turn(owner);

        Assert.Equal("Bearer first-key", Assert.Single(first.Headers)["Authorization"]);
        Assert.Equal("Bearer second-key", Assert.Single(second.Headers)["Authorization"]);
        foreach (var peer in new[] { first, second })
        {
            Assert.Equal(2, peer.Requests.Count);
            Assert.Equal("wire", (string?)peer.Requests[0]["model"]);
            Assert.Null(peer.Requests[0]["previous_response_id"]);
            Assert.Equal("response-1", (string?)peer.Requests[1]["previous_response_id"]);
        }
        Assert.Equal((string?)first.Requests[0]["prompt_cache_key"], (string?)second.Requests[0]["prompt_cache_key"]);
        Assert.True(second.Requests[0]["input"]!.AsArray().Count > first.Requests[0]["input"]!.AsArray().Count);
    }

    private static async Task<SessionManager> CreateManager(
        string root,
        Uri uri,
        bool providerNode = false,
        int providerTimeout = 3,
        bool websocket = false,
        bool background = false,
        bool hostedTools = false,
        bool overrideChoice = false,
        bool messageEffort = false,
        bool routedSeparateImages = false,
        bool steering = false,
        TimeProvider? clock = null,
        JsonObject? redaction = null,
        RuntimeCapabilities? capabilities = null,
        string? prewarm = null,
        int contextLimit = 200000
    )
    {
        var data = Path.Combine(root, "data");
        var work = Path.Combine(root, "work");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        Directory.CreateDirectory(Path.Combine(work, "memory"));
        await File.WriteAllTextAsync(
            Path.Combine(work, "memory", "prefix.md"),
            "Stable synthetic memory."
        );
        var app = new JsonObject { ["vector"] = false };
        if (providerNode)
            app["nodeProviders"] = new JsonObject
            {
                ["fixture"] = ExecutableNodeProviderTests.Configuration(
                    Path.Combine(root, "provider"),
                    "lifecycle",
                    providerTimeout
                ),
            };
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "config.yaml"),
            app.ToJsonString()
        );
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "models.yaml"),
            new JsonObject
            {
                ["default"] = routedSeparateImages ? "route" : "synthetic/wire",
                ["defaults"] = redaction is null
                    ? new JsonObject()
                    : new JsonObject { ["textRedaction"] = redaction },
                ["providers"] = new JsonObject
                {
                    ["route"] = new JsonObject
                    {
                        ["providerType"] = "session-hash",
                        ["targets"] = new JsonArray("synthetic/wire"),
                    },
                    ["synthetic"] = new JsonObject
                    {
                        ["providerType"] = websocket ? "openai-ws" : "openai-responses",
                        ["baseUrl"] = uri.ToString(),
                        ["models"] = steering
                            ? new JsonArray(
                                new JsonObject { ["id"] = "wire", ["wsSteering"] = true }
                            )
                            : new JsonArray("wire"),
                        ["contextLimit"] = contextLimit,
                        ["asyncCompact"] = background,
                        ["compactPrewarm"] = prewarm ?? "off",
                        ["perMessageEffort"] = messageEffort,
                        ["webSearch"] = new JsonObject
                        {
                            ["enabled"] = hostedTools,
                            ["toolChoice"] = background ? "auto" : "required",
                            ["searchContextSize"] = "high",
                            ["allowedDomains"] = new JsonArray("example.test"),
                            ["userLocation"] = new JsonObject { ["country"] = "US" },
                        },
                        ["imageGeneration"] = new JsonObject
                        {
                            ["enabled"] = hostedTools || routedSeparateImages,
                            ["mode"] = routedSeparateImages ? "separate" : "hosted",
                            ["model"] = "image-model",
                            ["action"] = "edit",
                            ["size"] = "1024x1024",
                            ["quality"] = "high",
                            ["background"] = "opaque",
                            ["outputFormat"] = "webp",
                            ["outputCompression"] = 80,
                        },
                        ["extraFields"] = overrideChoice
                            ? new JsonObject
                            {
                                ["tool_choice"] = new JsonObject { ["type"] = "image_generation" },
                            }
                            : null,
                    },
                },
            }.ToJsonString()
        );
        var models = new HostModels(
            new ModelConfiguration(HostPaths.ForDataRoot(data, root, environment: _ => null))
        );
        var options = new ResponsesClientOptions(
            uri,
            "wire",
            "synthetic/wire",
            "",
            "Stable base instructions.",
            1000
        )
        {
            Clock = clock,
        };
        var manager = new SessionManager(data, work, options, models, Path.Combine(root, "skills"), capabilities: capabilities);
        await manager.LoadMainHostAsync();
        return manager;
    }

    private static JsonObject Text(string text, string role = "user") =>
        new() { ["role"] = role, ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };

    private static async Task Append(SessionOwner owner, JsonObject row)
    {
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.Prebuilt(row));
        await owner
            .Registry.HostFor(owner.Id)
            .AppendQueuedInputsAsync(owner.Entry.State.Queue.ToArray());
    }

    private static async Task Turn(SessionOwner owner)
    {
        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            QueueItem.UserText("Synthetic normal request.")
        );
        await owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(20));
    }

    private static string Instructions(JsonObject request) =>
        ResponsesRequestShape.SystemPrompt(request);

    private static string Event(JsonObject response) =>
        "data: "
        + new JsonObject { ["type"] = "response.completed", ["response"] = response }.ToJsonString()
        + "\n\n";

    private static string Reply(JsonObject? plan) => Event(ResponseBody(plan));

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_planner_can_commit_after_a_body_limit_without_losing_the_image_or_tail(bool background)
    {
        using var temp = new TempDirectory();
        const int limit = 160 * 1024;
        await using var peer = new ScriptedResponsesSequenceServer(2, async (_, stream, request) =>
        {
            var tooLarge = Encoding.UTF8.GetByteCount(request.Body) > limit;
            await LoopbackResponsesServer.WriteResponseAsync(
                stream,
                tooLarge ? 413 : 200,
                tooLarge ? "application/json" : "text/event-stream",
                Encoding.UTF8.GetBytes(tooLarge ? "{}" : Reply(SummarizeCandidates(request.Body)))
            );
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri, background: background);
        var owner = await manager.CreateNamedAsync("main", "pictures", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var random = new Random(13);
        using var bitmap = new SkiaSharp.SKBitmap(640, 480);
        bitmap.Pixels = Enumerable.Range(0, bitmap.Width * bitmap.Height)
            .Select(_ => new SkiaSharp.SKColor((uint)random.Next(1 << 24) | 0xff000000)).ToArray();
        using var image = SkiaSharp.SKImage.FromBitmap(bitmap);
        using var png = image.Encode(SkiaSharp.SKEncodedImageFormat.Png, 100);
        var original = await manager.Images.PutAsync(png.ToArray(), "image/png", "source-picture");
        var first = Text("older material");
        first["parts"]!.AsArray().Add(new JsonObject { ["inlineDataRef"] = original });
        await Append(owner, first);
        for (var i = 0; i < 6; i++)
            await Append(owner, Text(new string((char)('a' + i), 2500)));
        await Append(owner, Text("latest-kept-text"));
        owner.Registry.TriggerOverride = _ => owner.StartProcessing();
        Assert.True((await owner.Compactor.StartManualAsync(keepPercent: .5)).Started);
        await owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(25));
        Assert.Equal(2, peer.RequestCount);
        var full = (await peer.RequestAt(0)).Body;
        var recovered = (await peer.RequestAt(1)).Body;
        Assert.Contains(";base64,", full);
        Assert.Contains("latest-kept-text", full);
        Assert.DoesNotContain(";base64,", recovered);
        Assert.DoesNotContain("latest-kept-text", recovered);
        Assert.Contains("omitted=budget", recovered);
        Assert.Contains(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
        Assert.Contains(owner.History(), row => row.ToJsonString().Contains("latest-kept-text"));
        Assert.Equal(png.ToArray(), await manager.Images.ReadAsync(original));
    }

    private static JsonObject SummarizeCandidates(string body)
    {
        var candidates = Regex.Matches(
            body.Replace("\\n", "\n"),
            "^- M#(\\d+)(?:-#(\\d+))?\\s",
            RegexOptions.Multiline
        );
        Assert.NotEmpty(candidates);
        var last = candidates[^1];
        return new JsonObject
        {
            ["replaceAsBlocks"] = new JsonArray(
                new JsonObject
                {
                    ["level"] = 1,
                    ["sourceKind"] = "message",
                    ["sourceStart"] = long.Parse(candidates[0].Groups[1].Value),
                    ["sourceEnd"] = long.Parse(
                        last.Groups[2].Success ? last.Groups[2].Value : last.Groups[1].Value
                    ),
                    ["summary"] = "Completed synthetic source work.",
                }
            ),
        };
    }

    private static JsonObject ResponseBody(JsonObject? plan)
    {
        const string text = "Synthetic completed reply.";
        var output = plan is null
            ? new JsonObject
            {
                ["type"] = "message",
                ["role"] = "assistant",
                ["content"] = new JsonArray(
                    new JsonObject { ["type"] = "output_text", ["text"] = text }
                ),
            }
            : new JsonObject
            {
                ["type"] = "function_call",
                ["call_id"] = "compact-call",
                ["name"] = "submit_compact_plan",
                ["arguments"] = plan.ToJsonString(),
            };
        return new JsonObject { ["id"] = "synthetic-reply", ["output"] = new JsonArray(output) };
    }
}
