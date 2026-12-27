using System.IO.Compression;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class ProviderTransportParityTests
{
    private const string Completed =
        "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"decoded answer\"}]}]}}\n\n";

    private static ResponsesClientOptions Options(Uri uri) =>
        new(uri, "wire", "a/wire", "", "", 713);

    [Fact]
    public async Task Distinct_configured_keys_on_one_origin_do_not_inherit_response_cookies_but_keep_explicit_headers()
    {
        await using var peer = new ScriptedResponsesSequenceServer(
            3,
            (index, stream, _) =>
                Reply(
                    stream,
                    Completed,
                    null,
                    cookie: index == 0 ? "provider-session=first; Path=/" : null
                )
        );
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var owner = TestModelOwners.Create(http, Options(peer.BaseUri), new ModelRouting());
        var catalog = Catalog(peer.BaseUri);
        await Request(owner, catalog, "a/wire");
        await Request(owner, catalog, "b/wire");
        var explicitCatalog = Catalog(peer.BaseUri, cookie: "intentional=third");
        await Request(owner, explicitCatalog, "b/wire");
        Assert.False((await peer.RequestAt(1)).Headers.ContainsKey("Cookie"));
        Assert.Equal("intentional=third", (await peer.RequestAt(2)).Headers["Cookie"]);
    }

    private static Task<Foxwarm.Sessions.ChatResult> Request(
        ModelRequestOwner owner,
        HostModels models,
        string key
    ) =>
        owner.RequestAsync(
            new(
                "s",
                owner.Capture(models, key, null),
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

    private static HostModels Catalog(Uri uri, string? encoding = null, string? cookie = null)
    {
        JsonObject Provider() =>
            new()
            {
                ["providerType"] = "openai-responses",
                ["baseUrl"] = uri.ToString(),
                ["models"] = new JsonArray("wire"),
                ["extraHeaders"] = new JsonObject
                {
                    ["Accept-Encoding"] =
                        encoding == "deflate-raw" ? "deflate" : encoding ?? "identity",
                    ["Cookie"] = cookie ?? "",
                },
            };
        var a = Provider();
        var b = Provider();
        if (cookie is null)
        {
            a["extraHeaders"]!.AsObject().Remove("Cookie");
            b["extraHeaders"]!.AsObject().Remove("Cookie");
        }
        return HostModels.Parse(
            new JsonObject
            {
                ["default"] = "a/wire",
                ["providers"] = new JsonObject { ["a"] = a, ["b"] = b },
            },
            new JsonObject()
        );
    }

    private static async Task Reply(
        System.Net.Sockets.NetworkStream stream,
        string text,
        string? encoding,
        int status = 200,
        string? cookie = null
    )
    {
        var body = Encoding.UTF8.GetBytes(text);
        if (encoding is not null)
        {
            using var buffer = new MemoryStream();
            using (
                Stream compressor = encoding switch
                {
                    "gzip" => new GZipStream(buffer, CompressionLevel.Fastest, true),
                    "br" => new BrotliStream(buffer, CompressionLevel.Fastest, true),
                    "deflate-raw" => new DeflateStream(buffer, CompressionLevel.Fastest, true),
                    _ => new ZLibStream(buffer, CompressionLevel.Fastest, true),
                }
            )
                compressor.Write(body);
            body = buffer.ToArray();
        }
        var headers =
            $"HTTP/1.1 {status} Result\r\nContent-Type: text/event-stream\r\nContent-Length: {body.Length}\r\nConnection: close\r\n";
        if (encoding is not null)
            headers +=
                "Content-Encoding: " + (encoding == "deflate-raw" ? "deflate" : encoding) + "\r\n";
        if (cookie is not null)
            headers += "Set-Cookie: " + cookie + "\r\n";
        await stream.WriteAsync(Encoding.ASCII.GetBytes(headers + "\r\n"));
        await stream.WriteAsync(body);
    }
}
