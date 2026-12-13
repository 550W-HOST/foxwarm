using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class WebhookHttpTests
{
    private const string Identities = """
        hook:
          token: synthetic-bearer
          surfaces:
            webhook: {session: main, verify: bearer}
        cf:
          token: synthetic-header
          surfaces:
            webhook: {session: main, verify: {header: Cf-Webhook-Auth}}
        gh:
          token: synthetic-github
          surfaces:
            webhook: {session: main, verify: github, events: [workflow_run]}
        external:
          token: synthetic-mcp
          surfaces:
            mcp: {}
        """;

    internal static async Task<string> WriteDataAsync(
        TempDirectory temp,
        Uri provider,
        string bot,
        string identities = Identities
    )
    {
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "config.yaml"),
            bot
                + "\naccess:\n  identities:\n"
                + string.Join('\n', identities.Split('\n').Select(line => "    " + line))
                + "\n"
        );
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "models.yaml"),
            $"""
            default: local/wire
            providers:
              local:
                providerType: openai-responses
                baseUrl: '{provider}'
                models: [wire]
            """
        );
        return data;
    }

    internal static async Task SeedMainAsync(string data, ModelConfiguration config, Uri provider)
    {
        await using var seed = new SessionManager(
            data,
            config.Paths.AgentsRoot,
            new ResponsesClientOptions(provider, "wire", "local/wire", "", "", 713),
            config.Models,
            hostPaths: config.Paths
        );
        await seed.LoadMainHostAsync();
        await seed.CreateNamedAsync("main", "main", null, null);
    }

    internal static HttpServerSettings Ephemeral(HttpServerSettings captured) =>
        captured with
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            Address = new("http://127.0.0.1", "", "/", false),
        };

    internal static HttpClient Client(MainHost host) =>
        new(new HttpClientHandler { UseCookies = false })
        {
            BaseAddress = new Uri(host.App.Urls.Single()),
            Timeout = TimeSpan.FromSeconds(15),
        };

    internal static Task<HttpResponseMessage> Post(
        HttpClient client,
        string path,
        byte[] body,
        string? contentType = "application/json",
        params (string Name, string Value)[] headers
    )
    {
        var request = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = new ByteArrayContent(body),
        };
        if (contentType is not null)
            request.Content.Headers.ContentType = MediaTypeHeaderValue.Parse(contentType);
        foreach (var (name, value) in headers)
            request.Headers.TryAddWithoutValidation(name, value);
        return client.SendAsync(request);
    }

    internal static Task<HttpResponseMessage> GitHub(
        HttpClient client,
        string id,
        string secret,
        string eventName,
        byte[] body,
        string? delivery = null,
        byte[]? signed = null
    ) =>
        Post(
            client,
            "/webhooks/" + id,
            body,
            "application/json",
            [
                (
                    "X-Hub-Signature-256",
                    "sha256="
                        + Convert.ToHexStringLower(
                            HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), signed ?? body)
                        )
                ),
                ("X-GitHub-Event", eventName),
                .. delivery is null ? [] : new[] { ("X-GitHub-Delivery", delivery) },
            ]
        );

    internal static async Task<JsonObject> Json(HttpResponseMessage response) =>
        (await response.Content.ReadFromJsonAsync<JsonObject>())!;

    [Fact]
    public async Task Verified_deliveries_reach_the_fixed_Session_as_framed_trigger_input()
    {
        using var temp = new TempDirectory();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var provider = new ScriptedResponsesSequenceServer(
            1,
            async (_, stream, _) =>
            {
                await release.Task.WaitAsync(TimeSpan.FromSeconds(30));
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes(
                        "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[]}}\n\n"
                    )
                );
            }
        );
        var data = await WriteDataAsync(
            temp,
            provider.BaseUri,
            "bot: {enableWebUI: false, enableTrigger: true}"
        );
        var config = new ModelConfiguration(HostPaths.ForDataRoot(data));
        await SeedMainAsync(data, config, provider.BaseUri);
        var settings = Ephemeral(await HttpServerSettings.CaptureAsync(config, data));
        await using var host = await MainHost.CreateAsync([], config, settings);
        await host.StartAsync();
        using var client = Client(host);
        var authority = Path.Combine(data, "state", "sessions", "main.json");
        try
        {
            var payload = "{\"marker\":\"BEARER-DELIVERY\"}"u8.ToArray();
            foreach (var credential in new[] { null, settings.Token, "synthetic-mcp", "synthetic-header" })
            {
                using var response = await Post(
                    client,
                    "/webhooks/hook",
                    payload,
                    headers: credential is null ? [] : [("Authorization", "Bearer " + credential)]
                );
                Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
            }

            var bearer = ("Authorization", "Bearer synthetic-bearer");
            using var accepted = await Post(client, "/webhooks/hook", payload, headers: [bearer]);
            Assert.Equal(HttpStatusCode.Accepted, accepted.StatusCode);
            var request = await provider.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(10));
            var texts = JsonNode.Parse(request.Body)!["input"]!
                .AsArray()
                .SelectMany(item => item?["content"] as JsonArray ?? [])
                .Select(part => part?["text"]?.GetValue<string>())
                .ToList();
            var frame = texts.FindIndex(text =>
                text?.StartsWith("<foxwarm-system kind=\"external-input\" webhook=\"hook\"") == true
            );
            Assert.True(frame >= 0);
            Assert.Equal(Encoding.UTF8.GetString(payload), texts[frame + 1]);
            Assert.Equal("</foxwarm-system>", texts[frame + 2]);

            using var header = await Post(
                client, "/webhooks/cf", "plain alert text"u8.ToArray(), "text/plain",
                ("cf-webhook-auth", "synthetic-header")
            );
            Assert.Equal(HttpStatusCode.Accepted, header.StatusCode);

            var run = "{\"action\":\"completed\"}"u8.ToArray();
            Task<HttpResponseMessage> Push(string name, byte[] body, byte[]? signed = null) =>
                GitHub(client, "gh", "synthetic-github", name, body, "d-1", signed);
            using var tampered = await Push("workflow_run", "{}"u8.ToArray(), signed: run);
            Assert.Equal(HttpStatusCode.Unauthorized, tampered.StatusCode);
            using var ignored = await Push("push", run);
            Assert.Equal(HttpStatusCode.OK, ignored.StatusCode);
            using var first = await Push("workflow_run", run);
            Assert.Equal(HttpStatusCode.Accepted, first.StatusCode);
            using var repeat = await Push("workflow_run", run);
            Assert.Equal(HttpStatusCode.OK, repeat.StatusCode);
            Assert.True((await Json(repeat))["duplicate"]!.GetValue<bool>());

            using var chunked = new HttpRequestMessage(HttpMethod.Post, "/webhooks/hook")
            {
                Content = new StreamContent(new MemoryStream(new byte[WebhookHttp.BodyLimit + 1])),
            };
            chunked.Headers.TransferEncodingChunked = true;
            chunked.Content.Headers.ContentType = new("text/plain");
            chunked.Headers.Authorization = new("Bearer", "synthetic-bearer");
            using var oversized = await client.SendAsync(chunked);
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, oversized.StatusCode);

            using var admin = Client(host);
            admin.DefaultRequestHeaders.Authorization = new("Bearer", settings.Token);
            using var legacy = await admin.PostAsJsonAsync("/trigger", new { text = "obsolete" });
            Assert.Equal(HttpStatusCode.NotFound, legacy.StatusCode);

            host.Lifetime.StopApplication();
            using var late = await Post(client, "/webhooks/hook", payload, headers: [bearer]);
            Assert.Equal(HttpStatusCode.ServiceUnavailable, late.StatusCode);
            release.TrySetResult();
            await host.DisposeAsync();
        }
        finally
        {
            release.TrySetResult();
        }
        Assert.Equal(1, provider.RequestCount);
        var saved = JsonNode.Parse(await File.ReadAllTextAsync(authority))!;
        var queue = saved["queue"]!.AsArray();
        var queued = string.Join(
            "\n",
            queue
                .SelectMany(row => row?["parts"] as JsonArray ?? [])
                .Select(part =>
                    part?["text"]?.GetValue<string>() ?? part?["system"]?.GetValue<string>()
                )
        );
        Assert.Contains("plain alert text", queued);
        Assert.Contains(
            "webhook=\"gh\" event=\"workflow_run\" action=\"completed\" deliveryId=\"d-1\"",
            queued
        );
        Assert.All(
            queue.OfType<JsonObject>(),
            row => Assert.Equal("trigger", row["type"]!.GetValue<string>())
        );
        // Exactly one copy of the repeated GitHub delivery, with a durable receipt.
        Assert.Single(queue, row => row!.ToJsonString().Contains("workflow_run"));
        Assert.Equal(
            ["gh/d-1"],
            SessionWait.Strings(saved["meta"]![SessionSaveLane.WebhookReceiptKey])
        );
        Assert.Null(saved["meta"]!["acceptedExternalEventIds"]);
    }
}
