using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// One input, two paths: its queued preview and the history row it becomes, through the real HTTP host.
[Trait("Backend", "neutral")]
public sealed class WebUiQueuedPreviewParityTests
{
    private const string Png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpMIQAAAABJRU5ErkJggg==";

    [Fact]
    public async Task Queued_rows_match_the_history_rows_they_become_for_every_viewer()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        var app = ConfigurationYaml.Parse(
            "access:\n  identities: {alice: {token: synthetic-alice, surfaces: {webui: {sessions: [chat]}}}}\n",
            "app config"
        );
        app["vector"] = false;
        app["dbWorkers"] = false;
        await File.WriteAllTextAsync(Path.Combine(data, "state", "config.yaml"), app.ToJsonString());
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "models.yaml"),
            """
            {"default":"local","providers":{"local":{"providerType":"openai-responses","baseUrl":"http://127.0.0.1:1","models":["wire"]}}}
            """
        );
        var config = new ModelConfiguration(data);
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(data, Path.Combine(temp.Path, "work"), options, config.Models);
        await manager.LoadMainHostAsync();
        var chat = await manager.CreateNamedAsync("main", "chat", null, null);
        chat.Registry.TriggerOverride = _ => Task.CompletedTask;
        await using var terminals = new Foxwarm.Terminal.TerminalRegistry(data, default);
        var server = new HttpServer([], 0, "synthetic-admin", null, manager, terminals, webUiEnabled: true);
        var runtime = new SessionRuntime(manager);
        new WebUIChannel(manager, runtime, new MessageRouter(runtime), terminals, server.Downloads)
            .Register(server.App);
        await server.App.StartAsync();
        using var admin = new HttpClient { BaseAddress = new Uri(server.App.Urls.Single()) };
        admin.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-admin");
        using var alice = new HttpClient { BaseAddress = new Uri(server.App.Urls.Single()) };
        alice.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-alice");

        async Task<JsonObject> Read(HttpClient client) =>
            (await client.GetFromJsonAsync<JsonObject>("/api/sessions/chat/history"))!;
        // Run queued appends the waiting inputs; Stop then ends the unreachable model's retries.
        async Task Commit()
        {
            async Task Command(string command, Func<SessionSnapshot, bool> done)
            {
                using var response = await admin.PostAsJsonAsync("/api/sessions/chat/message", new JsonObject { ["text"] = command });
                Assert.True(response.IsSuccessStatusCode);
                var deadline = DateTime.UtcNow.AddSeconds(30);
                while (!done(chat.Entry.Snapshot()))
                {
                    Assert.True(DateTime.UtcNow < deadline, command + " did not settle.");
                    await Task.Delay(20);
                }
            }
            chat.Registry.TriggerOverride = null;
            await Command("/dequeue", snapshot => snapshot.Queue.Count == 0);
            await Command("/stop", snapshot => !snapshot.Busy);
            chat.Registry.TriggerOverride = _ => Task.CompletedTask;
        }
        try
        {
            // The first committed input also opens the Session with its tag.
            await runtime.SubmitAndRunAsync("chat", new QueueItem(QueueItemType.User, [new JsonObject { ["text"] = "first" }]));
            await Commit();
            var before = (await Read(admin))["messages"]!.AsArray().Count;

            var sender = InputSender.Identity("alice");
            var author = new JsonObject { ["displayName"] = "Alice" };
            var inputs = new[]
            {
                new QueueItem(
                    QueueItemType.User,
                    [
                        new JsonObject { ["text"] = "look <pasted-text>pasted</pasted-text> <quote msg=\"1\">quoted</quote>" },
                        new JsonObject { ["inlineData"] = new JsonObject { ["mimeType"] = "image/png", ["data"] = Png } },
                    ],
                    ClientMessageId: "c-image",
                    OpenFields: InputSender.With(new JsonObject { ["userInput"] = true }, sender, author)
                ),
                new QueueItem(
                    QueueItemType.User,
                    [new JsonObject { ["text"] = "Yes" }],
                    OpenFields: InputSender.With(
                        new JsonObject
                        {
                            ["userInput"] = true,
                            ["questionAnswer"] = new JsonObject
                            {
                                ["questionIds"] = new JsonArray("q1"),
                                ["status"] = "answered",
                                ["questions"] = new JsonArray("Continue?"),
                            },
                        },
                        InputSender.Administrator(),
                        null
                    )
                ),
                new QueueItem(
                    QueueItemType.Intersession,
                    [new JsonObject { ["system"] = "<foxwarm-message type=\"inter-agent\" sourceSessionId=\"other\">\nreport\n</foxwarm-message>" }],
                    SourceSessionId: "other"
                ),
                new QueueItem(
                    QueueItemType.Background,
                    [new JsonObject { ["system"] = "<foxwarm-system kind=\"event\" type=\"timer\">\nfired\n</foxwarm-system>" }],
                    OpenFields: new JsonObject
                    {
                        ["sessionMessages"] = new JsonArray(new JsonObject { ["direction"] = "sent", ["message"] = "later" }),
                    }
                ),
                new QueueItem(QueueItemType.Trigger, [new JsonObject { ["text"] = "bare event text" }]) { Purpose = "Count\n the invoices" },
            };
            foreach (var input in inputs)
                await runtime.SubmitAndRunAsync("chat", input);

            var queued = await Read(admin);
            var scopedQueued = await Read(alice);
            Assert.DoesNotContain(Png, queued.ToJsonString());
            Assert.Equal(inputs.Length, queued["queuedMessages"]!.AsArray().Count);

            // What a completion was for can come from inside a script, so only an administrator gets it.
            Assert.Equal("Count the invoices", SessionWait.Text(queued["queuedMessages"]!.AsArray()[^1]!["__meta"]!["queuedPurpose"]));
            Assert.DoesNotContain("queuedPurpose", scopedQueued.ToJsonString());

            // A queued image already opens, for the scoped identity too.
            var path = SessionWait.Text(scopedQueued["queuedMessages"]![0]!["parts"]![1]!["inlineDataRef"]!["apiPath"]);
            using (var blob = await alice.GetAsync("/api" + path))
                Assert.Equal(HttpStatusCode.OK, blob.StatusCode);

            await Commit();
            AssertSame(queued, await Read(admin), before);
            var scoped = await Read(alice);
            AssertSame(scopedQueued, scoped, before);
            Assert.DoesNotContain("\"sender\"", scopedQueued.ToJsonString());
            Assert.Equal("Alice", SessionWait.Text(scopedQueued["queuedMessages"]![0]!["__meta"]!["author"]!["displayName"]));
            Assert.True(scopedQueued["queuedMessages"]![0]!["__meta"]!["author"]!["mine"]!.GetValue<bool>());
        }
        finally
        {
            await server.App.StopAsync();
            await server.App.DisposeAsync();
            await manager.ShutdownAsync();
        }
    }

    [Fact]
    public void A_realtime_event_whose_only_audit_field_is_the_purpose_loses_it_for_other_viewers()
    {
        var append = new JsonObject
        {
            ["type"] = "history-append",
            ["queuedMessages"] = new JsonArray(
                new JsonObject { ["__meta"] = new JsonObject { ["queuedAt"] = 1, ["queuedPurpose"] = "Count the invoices" } }
            ),
        };
        var seen = InputSender.Without(append, _ => false)!;
        Assert.DoesNotContain("queuedPurpose", seen.ToJsonString());
        Assert.Equal(1, seen["queuedMessages"]![0]!["__meta"]!["queuedAt"]!.GetValue<int>());
        Assert.Contains("queuedPurpose", append.ToJsonString());
    }

    [Fact]
    public void Truncated_previews_close_the_blocks_they_cut()
    {
        var parts = WebUiContract.SanitizeQueuedPreviewParts([
            new JsonObject { ["text"] = "<pasted-text>" + new string('a', 5000) + "</pasted-text>" },
            new JsonObject { ["system"] = "<foxwarm-message type=\"inter-agent\">\n" + new string('b', 5000) + "\n</foxwarm-message>" },
        ]);
        Assert.EndsWith("</pasted-text>\n… [preview truncated]", SessionWait.Text(parts[0]!["text"]));
        Assert.EndsWith("\n… [preview truncated]\n</foxwarm-message>", SessionWait.Text(parts[1]!["system"]));
    }

    [Fact]
    public void Truncated_previews_keep_attachment_references_and_no_tag_fragments()
    {
        const string first = "<attachment-ref ref=\"attachment1\"/>";
        const string second = "<attachment-ref ref=\"attachment2\" />";
        static string Cut(string text) =>
            SessionWait.Text(WebUiContract.SanitizeQueuedPreviewParts([new JsonObject { ["text"] = text }])[0]!["text"])!;

        var pasted = Cut("<pasted-text>" + new string('a', 5000) + "<attachment-ref ref=\"attachment9\"/></pasted-text> " + first + second);
        Assert.EndsWith("</pasted-text>\n… [preview truncated]\n" + first + second, pasted);
        // The cut falls inside a tag.
        var split = Cut(new string('a', 3990) + first + " tail");
        Assert.Equal(new string('a', 3990) + "\n… [preview truncated]\n" + first, split);
        var closing = Cut("<pasted-text>" + new string('a', 3980) + "</pasted-text> tail " + new string('b', 100));
        Assert.DoesNotContain("</paste</pasted-text>", closing);
        Assert.Equal(1, closing.Split("</pasted-text>").Length - 1);
    }

    // Commit adds only its sequence, time and model-facing wrapper attributes.
    private static void AssertSame(JsonObject queued, JsonObject committed, int before)
    {
        var expected = queued["queuedMessages"]!.AsArray().Select(row => Comparable(row!)).ToArray();
        var actual = committed["messages"]!.AsArray().Skip(before)
            .Where(row => SessionWait.Text(row!["role"]) == "user").Take(expected.Length).Select(row => Comparable(row!)).ToArray();
        Assert.True(expected.SequenceEqual(actual), string.Join("\n", expected) + "\n=== committed\n" + string.Join("\n", actual));
    }

    private static string Comparable(JsonNode row)
    {
        var copy = row.DeepClone().AsObject();
        if (copy["__meta"] is JsonObject meta)
        {
            foreach (var key in new[] { "seq", "timestamp", "synthetic", "temporary", "queuedPreview", "queueIndex", "queueType", "queuedAt", "queuedPurpose", "sentToModel" })
                meta.Remove(key);
            var sorted = new JsonObject(meta.OrderBy(pair => pair.Key, StringComparer.Ordinal)
                .Select(pair => KeyValuePair.Create(pair.Key, pair.Value?.DeepClone())));
            if (sorted.Count == 0)
                copy.Remove("__meta");
            else
                copy["__meta"] = sorted;
        }
        var parts = copy["parts"]!.ToJsonString();
        parts = Regex.Replace(parts, @" (?:queueInputHint|seq)=(?:\\u0022|\\"").*?(?:\\u0022|\\"")", "");
        return parts + (copy["__meta"]?.ToJsonString() ?? "");
    }
}
