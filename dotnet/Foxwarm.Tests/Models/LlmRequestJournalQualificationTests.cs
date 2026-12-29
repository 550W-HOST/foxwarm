using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Tools;

namespace Foxwarm.Tests.Models;

public sealed class LlmRequestJournalQualificationTests
{
    [Fact]
    public async Task Attempt_start_is_committed_and_reconstructable_by_an_independent_reader_before_send()
    {
        using var temp = new TempDirectory();
        using var journal = new LlmRequestJournalStore(temp.Path);
        var sends = 0;
        using var client = new HttpClient(
            new CountingHandler(
                () =>
                {
                    // A separate store/connection observes durable state at the actual transport boundary.
                    using var reader = new LlmRequestJournalStore(temp.Path);
                    var requests = reader
                        .ListAsync("session", null, null, null, 10)
                        .GetAwaiter()
                        .GetResult();
                    var id = Assert.Single(requests)!["requestId"]!.GetValue<string>();
                    var restored = reader.ReconstructAsync(id).GetAwaiter().GetResult();
                    Assert.Equal("complete", restored["completeness"]!.GetValue<string>());
                    var attempt = Assert.Single(restored["attempts"]!.AsArray());
                    Assert.Equal(1, attempt!["start"]!["attempt"]!.GetValue<int>());
                    Assert.Null(attempt!["result"]);
                    sends++;
                },
                "{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}"
            )
        );
        var owner = TestModelOwners.Create(
            client,
            new ResponsesClientOptions(
                new Uri("http://localhost"),
                "model",
                "model",
                "token",
                "",
                50
            ),
            new ModelRouting(),
            journal: journal
        );
        await owner.RequestAsync(
            new(
                "session",
                owner.Capture(Catalog("anthropic"), "model", null),
                "cache",
                "turn",
                RequestHistory.FromMutable(History()),
                (_, _) => Task.FromResult("prompt"),
                ModelRequestScope.LowLevel,
                "low-level"
            ),
            new(),
            CancellationToken.None
        );
        Assert.Equal(1, sends);
    }

    [Fact]
    public async Task Post_success_journal_failure_does_not_reissue_provider_request()
    {
        var root = Path.Combine(
            Path.GetTempPath(),
            "foxwarm-journal-post-success-" + Guid.NewGuid().ToString("N")
        );
        var calls = 0;
        try
        {
            using var journal = new LlmRequestJournalStore(root);
            using var client = new HttpClient(
                new DisposeJournalHandler(() => calls++, journal.Dispose)
            );
            var owner = TestModelOwners.Create(
                client,
                new ResponsesClientOptions(
                    new Uri("http://localhost"),
                    "model",
                    "model",
                    "token",
                    "",
                    50
                ),
                new ModelRouting(),
                journal: journal
            );
            var result = await owner.RequestAsync(
                new(
                    "session",
                    owner.Capture(Catalog("anthropic"), "model", null),
                    "cache",
                    "turn",
                    RequestHistory.FromMutable(History()),
                    (_, _) => Task.FromResult("prompt"),
                    ModelRequestScope.LowLevel,
                    "low-level"
                ),
                new(),
                CancellationToken.None
            );
            Assert.Equal(1, calls);
            Assert.NotNull(result.AssistantMessage);
        }
        finally
        {
            if (Directory.Exists(root))
                Directory.Delete(root, true);
        }
    }

    private static HostModels Catalog(string providerType = "openai-responses") =>
        HostModels.Parse(
            JsonNode
                .Parse(
                    $"{{\"default\":\"model\",\"providers\":{{\"model\":{{\"providerType\":\"{providerType}\",{(providerType == "anthropic" ? "\"extraFields\":{\"stream\":false}," : "")}\"baseUrl\":\"http://localhost\",\"apiKey\":\"token\",\"models\":[\"model\"]}}}}}}"
                )!
                .AsObject(),
            new JsonObject()
        );

    private static IReadOnlyList<JsonObject> History() =>
        [
            new JsonObject
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(new JsonObject { ["text"] = "hello" }),
            },
        ];

    private static IReadOnlyList<JsonObject> History(string text) =>
        [
            new JsonObject
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(new JsonObject { ["text"] = text }),
            },
        ];

    private sealed class CountingHandler(Action beforeSend, string response = "")
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken
        )
        {
            beforeSend();
            return Task.FromResult(
                new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(response) }
            );
        }
    }

    private sealed class DisposeJournalHandler(Action beforeSend, Action afterRead)
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken
        )
        {
            beforeSend();
            return Task.FromResult(
                new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new DisposeAfterReadContent(
                        "{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}",
                        afterRead
                    ),
                }
            );
        }
    }

    private sealed class DisposeAfterReadContent(string value, Action afterRead) : HttpContent
    {
        protected override async Task SerializeToStreamAsync(
            Stream stream,
            TransportContext? context
        )
        {
            await stream.WriteAsync(System.Text.Encoding.UTF8.GetBytes(value));
            afterRead();
        }

        protected override bool TryComputeLength(out long length)
        {
            length = System.Text.Encoding.UTF8.GetByteCount(value);
            return true;
        }
    }
}
