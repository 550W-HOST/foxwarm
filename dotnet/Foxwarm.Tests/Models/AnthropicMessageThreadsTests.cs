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
        public override long GetTimestamp() => 0;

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
                new(
                    "session",
                    captured,
                    CacheKey,
                    "turn",
                    RequestHistory.FromMutable(History),
                    (_, _) => Task.FromResult(Prompt),
                    scope,
                    scope == ModelRequestScope.Canonical ? "normal-turn" : "auxiliary"
                )
                {
                    Definitions = _ =>
                    new JsonArray(
                        Obj(
                            """{"name":"read","description":"Read","parameters":{"type":"object"}}"""
                        )
                    ),
                    MaxAttempts = 1,
                },
                new()
                {
                    Retry = notice =>
                    {
                        Notices.Add(notice);
                        return Task.FromResult(true);
                    },
                    BeginAttempt = () => Attempts++,
                },
                token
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
}
