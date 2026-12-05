using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

// Restart persistence of per-slot results and known originals (`TextRedactionStore`).
public sealed class TextRedactionPersistenceTests
{
    private const string Early = "I am Alice; Bob joins later.";

    private static JsonObject User(string text) =>
        new() { ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };

    private static Task AnswerAsync(System.Net.Sockets.NetworkStream connection) =>
        LoopbackResponsesServer.WriteResponseAsync(
            connection,
            200,
            "application/json",
            Encoding.UTF8.GetBytes(
                """{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn"}"""
            )
        );

    // Alice and Bob are names, but in context the detector misses Bob in texts that say he
    // joins "later" and finds nothing in texts that say "again".
    private static async Task<TextDetectionPeer> DetectorAsync()
    {
        var detector = await TextDetectionPeer.StartAsync("Alice", "Bob");
        detector.Intercept = async (context, text) =>
        {
            if (!text.Contains("later", StringComparison.Ordinal) && !text.Contains("again"))
                return false;
            var entities = new JsonArray();
            var index = text.IndexOf("Alice", StringComparison.Ordinal);
            if (index >= 0 && !text.Contains("again", StringComparison.Ordinal))
            {
                var start = Encoding.UTF8.GetByteCount(text[..index]);
                entities.Add(
                    new JsonObject
                    {
                        ["start"] = start,
                        ["end"] = start + 5,
                        ["score"] = 0.9,
                        ["label"] = "private_person",
                    }
                );
            }
            await context.Response.WriteAsJsonAsync(
                new JsonObject
                {
                    ["entities"] = entities,
                    ["offset_unit"] = "utf8_bytes",
                    ["input_bytes"] = Encoding.UTF8.GetByteCount(text),
                    ["input_tokens"] = text.Length,
                }
            );
            return true;
        };
        return detector;
    }

    private static HostModels Catalog(
        Uri provider,
        Uri detector,
        int batchBytes,
        double threshold
    ) =>
        HostModels.Parse(
            new JsonObject
            {
                ["defaults"] = new JsonObject
                {
                    ["textRedaction"] = new JsonObject { ["knownLabels"] = "all" },
                },
                ["providers"] = new JsonObject
                {
                    ["p"] = new JsonObject
                    {
                        ["providerType"] = "anthropic",
                        ["baseUrl"] = provider.ToString(),
                        ["extraFields"] = new JsonObject { ["stream"] = false },
                        ["models"] = new JsonArray("m"),
                        ["textRedaction"] = new JsonObject
                        {
                            ["enabled"] = true,
                            ["endpoint"] = detector.ToString(),
                            ["batchBytes"] = batchBytes,
                            ["threshold"] = threshold,
                        },
                    },
                },
            },
            new()
        );

    private static Task<ChatResult> RequestAsync(
        HttpClient http,
        Uri provider,
        HostModels catalog,
        InstanceSecrets secrets,
        params JsonObject[] history
    ) =>
        new ModelRequestOwner(
            http,
            new(provider, "m", "p/m", "", "", 100),
            new(),
            (_, _) => Task.CompletedTask,
            secrets: secrets
        ).RequestAsync(
            "s",
            catalog,
            "p/m",
            null,
            "cache",
            "turn",
            history,
            (_, _) => Task.FromResult("Instructions for Alice"),
            null,
            null,
            null,
            null,
            default
        );

    private static string LastText(string body)
    {
        var content = JsonNode.Parse(body)!["messages"]!.AsArray()[^1]!["content"]!;
        return content is JsonValue value
            ? value.GetValue<string>()
            : string.Concat(content.AsArray().Select(block => (string?)block?["text"]));
    }

    // Several turns, then a new redactor over the same data root and instance key: the same
    // history is sent byte for byte without detection, although combined detection would see
    // other context and a later known value (Bob) would now mask the first message. New
    // slots keep being masked with the persisted known values; changed settings re-detect.
    [Theory]
    [InlineData(0)]
    [InlineData(65536)]
    public async Task Restart_sends_the_same_history_without_detection(int batchBytes)
    {
        await using var detector = await DetectorAsync();
        await using var provider = new ScriptedResponsesSequenceServer(
            5,
            async (_, connection, _) => await AnswerAsync(connection)
        );
        using var http = ProviderHttpRequest.CreateClient();
        using var temp = new TempDirectory();
        var catalog = Catalog(provider.BaseUri, detector.Endpoint, batchBytes, 0.5);
        var first = User(Early);
        var bob = User("Bob is here.");
        string sent;
        JsonObject reply;
        using (var secrets = TextRedactionKeys.AllLabels(temp.Path))
        {
            reply = (
                await RequestAsync(http, provider.BaseUri, catalog, secrets, first)
            ).AssistantMessage!;
            await RequestAsync(http, provider.BaseUri, catalog, secrets, first, reply, bob);
            sent = (await provider.RequestAt(1)).Body;
            // The early message keeps the form it was first sent in; Bob is masked elsewhere.
            Assert.Contains("Bob joins later", sent);
            Assert.DoesNotContain("Bob", LastText(sent));
        }
        var calls = detector.Texts.Count;

        using (var restarted = TextRedactionKeys.AllLabels(temp.Path))
        {
            // The sent-version view reads the store after the restart, without the detector.
            var candidates = TextRedactionView.Candidates(catalog, "p/m");
            var view = TextRedactionView.Describe(first, candidates, restarted);
            Assert.Equal("available", view["state"]!.GetValue<string>());
            Assert.Equal(calls, detector.Texts.Count);

            var again = await RequestAsync(
                http,
                provider.BaseUri,
                catalog,
                restarted,
                first,
                reply,
                bob
            );
            Assert.Equal(sent, (await provider.RequestAt(2)).Body);
            Assert.Equal(calls, detector.Texts.Count);
            var meta = again.AssistantMessage!["__meta"]!["textRedaction"]!;
            Assert.Equal(0, meta["detectorCalls"]!.GetValue<int>());
            Assert.Equal(meta["slots"]!.GetValue<int>(), meta["cachedSlots"]!.GetValue<int>());

            // A new slot the detector misses is still masked with the known values from
            // before the restart.
            await RequestAsync(
                http,
                provider.BaseUri,
                catalog,
                restarted,
                first,
                reply,
                bob,
                again.AssistantMessage!,
                User("Ask Bob again")
            );
            var masked = LastText((await provider.RequestAt(3)).Body);
            Assert.Equal("Ask " + restarted.TextRedactor().Placeholder("Bob"u8) + " again", masked);

            // Changed settings are a new cache identity: everything is detected again.
            var changed = Catalog(provider.BaseUri, detector.Endpoint, batchBytes, 0.6);
            Assert.Equal(
                "unavailable",
                TextRedactionView.Describe(
                    first,
                    TextRedactionView.Candidates(changed, "p/m"),
                    restarted
                )["state"]!.GetValue<string>()
            );
            calls = detector.Texts.Count;
            await RequestAsync(http, provider.BaseUri, changed, restarted, first, reply, bob);
            Assert.True(detector.Texts.Count > calls);
        }
    }

    // The store holds neither originals nor placeholders in readable form, and a copy without
    // the instance key yields nothing; with the key it is readable.
    [Fact]
    public async Task A_store_copied_without_the_key_cannot_be_read()
    {
        await using var detector = await DetectorAsync();
        using var http = ProviderHttpRequest.CreateClient();
        using var temp = new TempDirectory();
        var options = new TextRedactionOptions(detector.Endpoint, null, 0.5, 30000)
        {
            KnownLabels = TextRedactionKnownLabels.All,
        };
        string placeholder;
        using (var secrets = TextRedactionKeys.AllLabels(temp.Path))
        {
            var scope = secrets.TextRedactor().Begin(http, options, default);
            var result = scope.MaskKnown(await scope.DetectAsync("Alice and Bob"));
            placeholder = secrets.TextRedactor().Placeholder("Alice"u8);
            Assert.Contains(placeholder, result);
        }
        var file = Path.Combine(temp.Path, "state", TextRedactionStore.FileName);
        var bytes = File.ReadAllBytes(file);
        foreach (var value in new[] { "Alice", "Bob", placeholder, TextRedactor.Prefix })
        {
            Assert.Equal(-1, bytes.AsSpan().IndexOf(Encoding.UTF8.GetBytes(value)));
            Assert.Equal(-1, bytes.AsSpan().IndexOf(Encoding.Unicode.GetBytes(value)));
        }

        using var copy = new TempDirectory();
        Directory.CreateDirectory(Path.Combine(copy.Path, "state"));
        File.Copy(file, Path.Combine(copy.Path, "state", TextRedactionStore.FileName));
        using (var foreign = TextRedactionKeys.AllLabels(copy.Path))
        {
            var redactor = foreign.TextRedactor();
            Assert.Equal(0, redactor.KnownCount);
            Assert.Null(redactor.Peek(options, "Alice and Bob"));
        }

        using var keyed = new TempDirectory();
        Directory.CreateDirectory(Path.Combine(keyed.Path, "state"));
        Directory.CreateDirectory(Path.Combine(keyed.Path, "keys"));
        File.Copy(file, Path.Combine(keyed.Path, "state", TextRedactionStore.FileName));
        File.Copy(InstanceKeys.DefaultPath(temp.Path), InstanceKeys.DefaultPath(keyed.Path));
        using (var owner = TextRedactionKeys.AllLabels(keyed.Path))
        {
            var redactor = owner.TextRedactor();
            Assert.Equal(2, redactor.KnownCount);
            Assert.NotNull(redactor.Peek(options, "Alice and Bob"));
        }
    }
}
