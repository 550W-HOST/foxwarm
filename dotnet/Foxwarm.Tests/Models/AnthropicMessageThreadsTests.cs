using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AnthropicMessageThreadsTests
{
    private const string Leaf = "a/wire";

    private static JsonObject Obj(string json) => JsonNode.Parse(json)!.AsObject();

    private static JsonObject User(string text) =>
        new() { ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };

    private static JsonObject Reply(int index) =>
        Obj(
            $$$$"""{"id":"reply-{{{{index}}}}","content":[{"type":"text","text":"answer {{{{index}}}}"}],"stop_reason":"end_turn"}"""
        );

    private static JsonObject Provider() =>
        Obj(
            """{"providerType":"anthropic","messageThreads":true,"extraFields":{"stream":false},"extraHeaders":{"Anthropic-Beta":"custom-beta"},"models":["wire","other"]}"""
        );

    private static HostModels Catalog(JsonObject provider) =>
        HostModels.Parse(
            new JsonObject
            {
                ["default"] = Leaf,
                ["providers"] = new JsonObject { ["a"] = provider.DeepClone() },
            },
            new JsonObject()
        );

    private sealed class Clock : TimeProvider
    {
        internal long Now;

        public override long GetTimestamp() => Now;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;
    }

    private sealed class Peer : HttpMessageHandler
    {
        internal readonly List<(string Wire, JsonObject Body, string Betas)> Sends = [];
        internal Func<int, HttpResponseMessage> Respond = i => Json(200, Reply(i));

        internal static HttpResponseMessage Json(int status, JsonObject body) =>
            new((HttpStatusCode)status)
            {
                Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json"),
            };

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken token
        )
        {
            var wire = await request.Content!.ReadAsStringAsync(token);
            Sends.Add((wire, Obj(wire), request.Headers.GetValues("anthropic-beta").Single()));
            return Respond(Sends.Count - 1);
        }
    }

    private sealed class Conversation : IDisposable
    {
        internal readonly Peer Peer = new();
        internal readonly Clock Clock = new();
        internal readonly JsonObject ProviderSettings = Provider();
        internal readonly List<JsonObject> History = [User("one")];
        internal readonly List<ModelRetryEvent> Notices = [];
        internal string Effort = "high";
        internal string Prompt = "system";
        internal string CacheKey = "lineage";
        internal string Destination = Leaf;
        internal int Attempts;
        private readonly HttpClient http;
        private readonly ModelRequestOwner owner;

        internal Conversation()
        {
            http = new(Peer);
            owner = new(
                http,
                new ResponsesClientOptions(new Uri("http://localhost/"), "wire", Leaf, "", "", 1024)
                {
                    Clock = Clock,
                },
                new(),
                Foxwarm.Net.EgressPolicy.Unguarded
            );
        }

        internal async Task<ChatResult> Send(
            bool commit = true,
            ModelRequestScope scope = ModelRequestScope.Canonical,
            CancellationToken token = default
        )
        {
            var captured = owner.Capture(Catalog(ProviderSettings), Destination, Effort);
            var result = await owner.RequestAsync(
                "session",
                captured,
                CacheKey,
                "turn",
                History,
                (_, _) => Task.FromResult(Prompt),
                notice =>
                {
                    Notices.Add(notice);
                    return Task.FromResult(true);
                },
                () => Attempts++,
                null,
                null,
                token,
                scope,
                () =>
                    new JsonArray(
                        Obj(
                            """{"name":"read","description":"Read","parameters":{"type":"object"}}"""
                        )
                    ),
                journalPurpose: scope == ModelRequestScope.Canonical ? "normal-turn" : "auxiliary",
                maxAttempts: 1
            );
            if (
                scope == ModelRequestScope.Canonical
                && result.AssistantMessage is { } assistant
                && commit
            )
            {
                History.Add(assistant);
                result.FinalizeHistory([assistant]);
            }
            else
                result.FinalizeHistory(null);
            return result;
        }

        internal IReadOnlyList<string?> Modes() =>
            Peer.Sends.Select(send => SessionWait.Text(send.Body["thread"]?["type"])).ToArray();

        public void Dispose() => http.Dispose();
    }

    [Theory]
    [InlineData("thread_not_found", 404)]
    [InlineData("thread_already_continued", 400)]
    [InlineData("thread_continue_in_flight", 400)]
    [InlineData("thread_fingerprint_mismatch", 400)]
    public async Task Rejected_continue_replays_the_full_semantic_request_in_the_same_attempt(
        string code,
        int status
    )
    {
        using var c = new Conversation();
        c.Peer.Respond = i => i == 1 ? Error(status, code) : Peer.Json(200, Reply(i));
        await c.Send();
        c.History.Add(User("two"));
        await c.Send();
        c.History.Add(User("three"));
        await c.Send();
        Assert.Equal(["create", "continue", "create", "continue"], c.Modes());
        Assert.Equal(3, c.Attempts);
        Assert.Empty(c.Notices);
        var suffix = c.Peer.Sends[1].Body;
        Assert.Equal("two", Assert.Single(suffix["messages"]!.AsArray())!["content"]!.ToString());
        Assert.False(suffix.ContainsKey("tools"));
        Assert.False(suffix.ContainsKey("system"));
        Assert.Equal("reply-0", suffix["thread"]!["previous_message_id"]!.ToString());
        var replay = c.Peer.Sends[2].Body;
        Assert.Equal(3, replay["messages"]!.AsArray().Count);
        foreach (var key in new[] { "model", "tools", "system", "output_config", "cache_control" })
            Assert.True(JsonNode.DeepEquals(c.Peer.Sends[0].Body[key], replay[key]));
        Assert.Equal("reply-2", c.Peer.Sends[3].Body["thread"]!["previous_message_id"]!.ToString());
        Assert.All(
            c.Peer.Sends,
            send => Assert.Equal("custom-beta," + AnthropicMessageThreads.Beta, send.Betas)
        );
    }

    private static HttpResponseMessage Error(int status, string code) =>
        Peer.Json(
            status,
            new JsonObject
            {
                ["error"] = new JsonObject
                {
                    ["details"] = new JsonObject { ["error_code"] = code },
                },
            }
        );

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Unsupported_or_missing_immediately_after_replay_disables_only_that_leaf_configuration(
        bool unsupported
    )
    {
        using var c = new Conversation();
        c.Peer.Respond = i =>
            unsupported && i == 0 ? Error(400, "thread_unsupported_request")
            : !unsupported && i is 1 or 3 ? Error(404, "thread_not_found")
            : Peer.Json(200, Reply(i));
        for (var turn = 0; turn < (unsupported ? 2 : 4); turn++)
        {
            await c.Send();
            c.History.Add(User("next"));
        }
        Assert.Equal(
            unsupported
                ? ["create", null, null]
                : new string?[] { "create", "continue", "create", "continue", null, null },
            c.Modes()
        );
        Assert.Equal("custom-beta", c.Peer.Sends[^1].Betas);
        Assert.Equal(c.History.Count - 2, c.Peer.Sends[^1].Body["messages"]!.AsArray().Count);
        Assert.Empty(c.Notices);
        c.Destination = "a/other";
        await c.Send();
        Assert.Equal("create", c.Modes()[^1]);
        c.Destination = Leaf;
        c.ProviderSettings["extraFields"]!["max_tokens"] = 4096;
        c.History.Add(User("changed"));
        await c.Send();
        Assert.Equal("create", c.Modes()[^1]);
    }

    [Fact]
    public async Task Unknown_model_404_remains_an_ordinary_failure()
    {
        using var c = new Conversation();
        c.Peer.Respond = i =>
            i == 1
                ? Peer.Json(
                    404,
                    Obj("""{"error":{"type":"not_found_error","message":"model: wire"}}""")
                )
                : Peer.Json(200, Reply(i));
        await c.Send();
        c.History.Add(User("two"));
        await Assert.ThrowsAsync<ModelRequestException>(() => c.Send());
        Assert.Equal("model-not-found", Assert.Single(c.Notices).Cause);
        await c.Send();
        Assert.Equal(["create", "continue", "create"], c.Modes());
    }

    [Theory]
    [InlineData("expiry")]
    [InlineData("history edit")]
    [InlineData("system")]
    [InlineData("tools")]
    [InlineData("effort")]
    [InlineData("beta")]
    [InlineData("model")]
    [InlineData("lineage")]
    public async Task Changed_prefix_fixed_fields_model_or_expiry_starts_a_new_thread(string change)
    {
        using var c = new Conversation();
        await c.Send();
        c.History.Add(User("two"));
        switch (change)
        {
            case "expiry":
                c.Clock.Now += TimeSpan.FromMinutes(5).Ticks;
                break;
            case "history edit":
                c.History[0] = User("edited");
                break;
            case "system":
                c.Prompt += " changed";
                break;
            case "tools":
                c.ProviderSettings["extraFields"]!["tools"] = new JsonArray();
                break;
            case "effort":
                c.Effort = "low";
                break;
            case "beta":
                c.ProviderSettings["extraHeaders"]!["Anthropic-Beta"] = "another";
                break;
            case "model":
                c.Destination = "a/other";
                break;
            case "lineage":
                c.CacheKey = "fork";
                break;
        }
        await c.Send();
        Assert.Equal(["create", "create"], c.Modes());
        Assert.Equal(3, c.Peer.Sends[1].Body["messages"]!.AsArray().Count);
    }

    [Fact]
    public async Task Continue_keeps_fixed_fields_allows_free_fields_and_updated_MCP_credentials()
    {
        using var c = new Conversation();
        var extra = Obj(
            """
            {"stream":false,"tool_choice":{"type":"auto"},"thinking":{"type":"adaptive"},
             "mcp_servers":[{"type":"url","url":"https://example.invalid","name":"tools","authorization_token":"first"}],
             "context_management":{"edits":[]},"container":{"id":"one","skills":[{"skill_id":"abc"}]},
             "output_config":{"effort":"high"},"cache_control":{"type":"ephemeral","ttl":"1h"},
             "fallbacks":[{"model":"backup"}]}
            """
        );
        c.ProviderSettings["extraFields"] = extra;
        await c.Send();
        extra["max_tokens"] = 256;
        extra["mcp_servers"]![0]!["authorization_token"] = "renewed";
        extra["container"]!["id"] = "two";
        extra["fallbacks"]![0]!["model"] = "other-backup";
        c.History.Add(User("next"));
        await c.Send();
        Assert.Equal("continue", c.Modes()[1]);
        foreach (
            var key in new[]
            {
                "model",
                "tool_choice",
                "thinking",
                "context_management",
                "output_config",
                "cache_control",
            }
        )
            Assert.True(JsonNode.DeepEquals(c.Peer.Sends[0].Body[key], c.Peer.Sends[1].Body[key]));
        Assert.Equal(
            "renewed",
            c.Peer.Sends[1].Body["mcp_servers"]![0]!["authorization_token"]!.ToString()
        );
        Assert.Equal("two", c.Peer.Sends[1].Body["container"]!["id"]!.ToString());
        Assert.Equal(256, c.Peer.Sends[1].Body["max_tokens"]!.GetValue<int>());
        extra.Remove("fallbacks");
        c.History.Add(User("without fallback"));
        await c.Send();
        Assert.Equal("create", c.Modes()[2]);
    }

    private static HttpResponseMessage Stream(
        int index,
        string reason,
        bool fallback,
        bool complete
    )
    {
        var events = new List<string>
        {
            $$$$"""{"type":"message_start","message":{"id":"reply-{{{{index}}}}"}}""",
            """{"type":"content_block_start","index":0,"content_block":{"type":"text","text":"answer"}}""",
            """{"type":"content_block_stop","index":0}""",
            new JsonObject
            {
                ["type"] = "message_delta",
                ["delta"] = new JsonObject { ["stop_reason"] = reason },
                ["usage"] = new JsonObject
                {
                    ["iterations"] = new JsonArray(
                        new JsonObject { ["type"] = fallback ? "fallback_message" : "message" }
                    ),
                },
            }.ToJsonString(),
        };
        if (complete)
            events.Add("""{"type":"message_stop"}""");
        return new(HttpStatusCode.OK)
        {
            Content = new StringContent(
                string.Concat(events.Select(e => "data: " + e + "\n\n")),
                Encoding.UTF8,
                "text/event-stream"
            ),
        };
    }

    [Theory]
    [InlineData("refusal")]
    [InlineData("fallback")]
    [InlineData("partial stream")]
    [InlineData("aborted commit")]
    [InlineData("stop")]
    public async Task Interrupted_uncommitted_refused_and_fallback_streams_do_not_publish_an_id(
        string cause
    )
    {
        using var c = new Conversation();
        using var stop = new CancellationTokenSource();
        c.ProviderSettings["extraFields"]!["stream"] = true;
        c.Peer.Respond = i =>
        {
            if (i == 1 && cause == "stop")
                stop.Cancel();
            return Stream(
                i,
                i == 1 && cause == "refusal" ? "refusal" : "end_turn",
                i == 1 && cause == "fallback",
                i != 1 || cause != "partial stream"
            );
        };
        await c.Send();
        c.History.Add(User("two"));
        if (cause == "stop")
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                c.Send(token: stop.Token)
            );
        else if (cause is "refusal" or "partial stream")
            await Assert.ThrowsAsync<ModelRequestException>(() => c.Send());
        else
            await c.Send(commit: cause != "aborted commit");
        c.History.Add(User("three"));
        await c.Send();
        Assert.Equal(["create", "continue", "create"], c.Modes());
    }

    [Fact]
    public async Task Detached_scopes_never_consume_the_ordinary_thread()
    {
        using var c = new Conversation();
        await c.Send();
        c.History.Add(User("two"));
        foreach (
            var scope in new[]
            {
                ModelRequestScope.Btw,
                ModelRequestScope.CompactPlan,
                ModelRequestScope.BackgroundCompactPlan,
                ModelRequestScope.LowLevel,
            }
        )
            await c.Send(scope: scope);
        await c.Send();
        Assert.Equal(["create", null, null, null, null, "continue"], c.Modes());
        Assert.All(c.Peer.Sends.Skip(1).Take(4), s => Assert.Equal("custom-beta", s.Betas));
        Assert.Equal(
            "reply-0",
            c.Peer.Sends[^1].Body["thread"]!["previous_message_id"]!.ToString()
        );
    }

    [Fact]
    public async Task Disabled_wire_is_byte_identical_to_full_serializer_and_keeps_original_beta_headers()
    {
        using var c = new Conversation();
        c.ProviderSettings["messageThreads"] = false;
        c.ProviderSettings["extraFields"]!["tools"] = new JsonArray();
        var leaf = Catalog(c.ProviderSettings).Resolve(Leaf);
        var opts = ConfiguredModelRequests.Plan(
            leaf,
            new(leaf.BaseUri, "wire", Leaf, "", "", 1024),
            "high",
            "system",
            "lineage",
            "turn"
        );
        var expected = AnthropicRequestSerializer.BuildRequest(c.History, opts).ToJsonText();
        await c.Send();
        Assert.Equal(expected, c.Peer.Sends[0].Wire);
        Assert.Equal("custom-beta", c.Peer.Sends[0].Betas);
    }

    [Fact]
    public async Task Cache_budget_includes_tool_result_content_when_full_messages_are_overridden()
    {
        using var c = new Conversation();
        var result = Obj("""{"type":"tool_result","tool_use_id":"call"}""");
        result["content"] = new JsonArray(
            Enumerable
                .Range(0, 4)
                .Select(_ =>
                    Obj("""{"type":"text","text":"cached","cache_control":{"type":"ephemeral"}}""")
                )
                .ToArray()
        );
        c.ProviderSettings["extraFields"]!["messages"] = new JsonArray(
            new JsonObject { ["role"] = "user", ["content"] = new JsonArray(result) }
        );
        await c.Send();
        Assert.Null(c.Modes()[0]);
        Assert.Equal("custom-beta", c.Peer.Sends[0].Betas);
    }

    [Theory]
    [InlineData(3, "create")]
    [InlineData(4, null)]
    public async Task Top_level_and_extra_field_block_breakpoints_share_the_four_point_budget(
        int toolCount,
        string? mode
    )
    {
        using var c = new Conversation();
        c.ProviderSettings["extraFields"]!["tools"] = new JsonArray(
            Enumerable
                .Range(0, toolCount)
                .Select(i =>
                    Obj(
                        $$$$"""{"name":"tool{{{{i}}}}","input_schema":{"properties":{"cache_control":{"type":"boolean"}}},"cache_control":{"type":"ephemeral"}}"""
                    )
                )
                .ToArray()
        );
        await c.Send();
        Assert.Equal(mode, c.Modes()[0]);
        Assert.Equal(toolCount, c.Peer.Sends[0].Body["tools"]!.AsArray().Count);
    }
}
