using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ModelInteractionDiagnosticsTests
{
    private const string OldToken = "synthetic-provider-key-old";
    private const string HeaderSecret = "synthetic-header-credential-old";
    private const string ImageBytes = "c3ludGhldGljLWltYWdlLWJ5dGVz";

    private static JsonObject Catalog(
        Uri uri,
        string type = "openai-responses",
        string token = OldToken
    ) =>
        new()
        {
            ["default"] = "a/m",
            ["providers"] = new JsonObject
            {
                ["a"] = new JsonObject
                {
                    ["providerType"] = type,
                    ["baseUrl"] = uri.ToString(),
                    ["models"] = new JsonArray("m"),
                    ["apiKey"] = token,
                    ["extraHeaders"] = new JsonObject { ["X-Credential"] = HeaderSecret },
                    ["extraFields"] = new JsonObject
                    {
                        ["audit_token"] = token,
                        ["audit_image"] = new JsonObject
                        {
                            ["type"] = "base64",
                            ["media_type"] = "image/png",
                            ["data"] = ImageBytes,
                        },
                        ["business"] = new JsonObject { ["result"] = "ordinary-result" },
                    },
                },
            },
        };

    private static ResponsesClientOptions Options(Uri uri) => new(uri, "m", "a/m", "", "", 713);

    private static JsonObject Answer(string text = "answer") =>
        new()
        {
            ["type"] = "message",
            ["role"] = "assistant",
            ["phase"] = "final_answer",
            ["content"] = new JsonArray(
                new JsonObject { ["type"] = "output_text", ["text"] = text }
            ),
        };

    private static string Sse(JsonObject frame) => "data: " + frame.ToJsonString() + "\n\n";

    private static string Recent(string root) => Path.Combine(root, "state", "logs", "recent");

    [Fact]
    public async Task Ordinary_manager_producer_keeps_wire_payload_headers_and_raw_stream_using_captured_credentials_after_live_config_change()
    {
        using var temp = new TempDirectory();
        ModelConfiguration? configuration = null;
        Uri? target = null;
        await using var peer = new LoopbackResponsesServer(
            async (stream, request) =>
            {
                Assert.Contains(OldToken, request.Body);
                Assert.Equal(HeaderSecret, request.Headers["X-Credential"]);
                await configuration!.SaveAsync(
                    new JsonObject
                    {
                        ["yaml"] = Catalog(target!, token: "synthetic-new-key").ToJsonString(),
                    }
                );
                var response = ResponsesPrefixCommitTests.Completed(
                    Answer("echo " + OldToken + " " + HeaderSecret)
                );
                response["response"]!["wireOnly"] = new JsonObject
                {
                    ["result"] = "business-response",
                };
                var body = Encoding.UTF8.GetBytes(": raw provider prelude\n\n" + Sse(response));
                await stream.WriteAsync(
                    Encoding.ASCII.GetBytes(
                        $"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-Diagnostic: {HeaderSecret}\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n"
                    )
                );
                await stream.WriteAsync(body);
            }
        );
        target = peer.BaseUri;
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        File.WriteAllText(Path.Combine(temp.Path, "state", "config.yaml"), "{}");
        File.WriteAllText(
            Path.Combine(temp.Path, "state", "models.yaml"),
            Catalog(peer.BaseUri).ToJsonString()
        );
        configuration = new ModelConfiguration(temp.Path);
        await using var manager = new SessionManager(
            temp.Path,
            Path.Combine(temp.Path, "work"),
            Options(peer.BaseUri),
            configuration.Models
        );
        await manager.LoadMainHostAsync();
        var hosted = await manager.CreateNamedAsync("main", "diagnostics", null, null);
        hosted.Registry.TriggerOverride = _ => Task.CompletedTask;
        await hosted.Registry.Ingress.EnqueueAsync(
            hosted.Id,
            QueueItem.UserText("actual normal request")
        );
        await hosted.Registry.Runner.ProcessQueueAsync(hosted.Id);
        Assert.Null(hosted.Entry.LastBackgroundProcessorFailure);
        Assert.Equal(1, peer.RequestCount);
        var requestLog = JsonNode.Parse(
            await File.ReadAllTextAsync(
                Assert.Single(Directory.GetFiles(Recent(temp.Path), "*_req.json"))
            )
        )!;
        Assert.Contains("actual normal request", requestLog.ToJsonString());
        Assert.Equal("ordinary-result", requestLog["business"]!["result"]!.GetValue<string>());
        var responseLog = JsonNode.Parse(
            await File.ReadAllTextAsync(
                Assert.Single(Directory.GetFiles(Recent(temp.Path), "*_res.json"))
            )
        )!;
        Assert.Equal("200 OK", responseLog["status"]!.GetValue<string>());
        Assert.NotNull(responseLog["headers"]!["X-Diagnostic"]);
        Assert.Equal(
            "business-response",
            responseLog["body"]!["wireOnly"]!["result"]!.GetValue<string>()
        );
        Assert.Contains(
            "raw provider prelude",
            responseLog["rawStream"]!["body"]!.GetValue<string>()
        );
        Assert.NotEmpty(responseLog["rawStream"]!["sseBlocks"]!.AsArray());
        var persisted = requestLog.ToJsonString() + responseLog.ToJsonString();
        Assert.DoesNotContain(OldToken, persisted);
        Assert.DoesNotContain(HeaderSecret, persisted);
        Assert.DoesNotContain(ImageBytes, persisted);
    }

    [Theory]
    [InlineData("\n\n", false)]
    [InlineData("", false)]
    [InlineData("\\u00", false)]
    [InlineData("\\u00", true)]
    public async Task Malformed_escaped_credentials_are_redacted_at_a_block_or_interruption_boundary(
        string ending,
        bool partial
    )
    {
        using var temp = new TempDirectory();
        var encoded = "\\u0073" + (partial ? OldToken[1..^1] : OldToken[1..]);
        var raw =
            "data: {\"type\":\"response.vendor\",\"business\":{\"result\":\"keep-evidence\"},\"message\":\""
            + encoded
            + ending;
        using var handler = new DiagnosticHandler((_, _) => (HttpStatusCode.OK, raw));
        using var http = new HttpClient(handler);
        var uri = new Uri("http://unused.invalid");
        await Assert.ThrowsAsync<ModelRequestException>(() =>
            Request(
                TestModelOwners.Create(
                    http,
                    Options(uri),
                    new ModelRouting(),
                    (_, _) => Task.CompletedTask,
                    diagnostics: new(temp.Path)
                ),
                HostModels.Parse(Catalog(uri), new JsonObject())
            )
        );
        Assert.Equal(6, handler.Bodies.Count);
        var log = await ReadResponse(temp.Path);
        foreach (var attempt in log["attempts"]!.AsArray())
        {
            var captured = attempt!["rawStream"]!["body"]!.GetValue<string>();
            Assert.Contains("keep-evidence", captured);
            Assert.DoesNotContain(encoded, captured);
            Assert.DoesNotContain(OldToken, captured);
        }
    }

    private static async Task<JsonObject> ReadResponse(string root) =>
        JsonNode
            .Parse(
                await File.ReadAllTextAsync(
                    Assert.Single(
                        Directory.GetFiles(
                            Path.Combine(root, "state", "logs"),
                            "*_res.json",
                            SearchOption.AllDirectories
                        )
                    )
                )
            )!
            .AsObject();

    private sealed class DiagnosticHandler(
        Func<int, string, (HttpStatusCode Status, string Body)> reply
    ) : HttpMessageHandler
    {
        internal readonly List<string> Bodies = [];

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken token
        )
        {
            var body = await request.Content!.ReadAsStringAsync(token);
            Bodies.Add(body);
            var result = reply(Bodies.Count, body);
            return new HttpResponseMessage(result.Status)
            {
                Content = new StringContent(result.Body, Encoding.UTF8, "text/event-stream"),
            };
        }
    }

    private static Task<ChatResult> Request(ModelRequestOwner owner, HostModels catalog) =>
        owner.RequestAsync(
            new(
                "s",
                owner.Capture(catalog, "a/m", null),
                "cache",
                "turn",
                RequestHistory.FromMutable([]),
                (_, _) => Task.FromResult("prompt"),
                ModelRequestScope.LowLevel,
                "low-level"
            ),
            new(),
            default
        );
}
