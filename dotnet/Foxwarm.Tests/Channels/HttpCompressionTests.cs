using System.IO.Compression;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class HttpCompressionTests
{

    [Fact]
    public async Task Download_GET_HEAD_preserves_bytes_and_length_while_signing_JSON_remains_eligible()
    {
        await using var f = await WebUiDownloadTests.Fixture.Create();
        var bytes = Encoding.UTF8.GetBytes(
            string.Concat(Enumerable.Repeat("compressible original file\n", 1024))
        );
        var path = Path.Combine(f.Work, "original.txt");
        await File.WriteAllBytesAsync(path, bytes);
        using var signRequest = new HttpRequestMessage(HttpMethod.Post, "api/download/sign");
        signRequest.Headers.Add("Accept-Encoding", "br");
        signRequest.Content = JsonContent.Create(new { path });
        using var sign = await f.Admin.SendAsync(
            signRequest,
            HttpCompletionOption.ResponseHeadersRead
        );
        Assert.Equal(HttpStatusCode.OK, sign.StatusCode);
        Assert.Equal("no-store", sign.Headers.CacheControl!.ToString());
        var grant = JsonNode.Parse(await DecodeCompressed(sign, "br"))!;
        var url = grant["url"]!.GetValue<string>();
        await RawGetHead(f.Native, url, bytes);
        using var invalid = await EncodedGet(
            f.Native,
            url + "&signature=bad",
            "gzip"
        );
        Assert.Equal(HttpStatusCode.Unauthorized, invalid.StatusCode);
        using var unrelated = await EncodedGet(
            f.Native,
            "api/sessions?" + url.Split('?')[1],
            "gzip"
        );
        Assert.Equal(HttpStatusCode.Unauthorized, unrelated.StatusCode);
        using var code = await EncodedGet(
            f.Admin,
            "api/vscode-web/fs/read-file?path=" + Uri.EscapeDataString(path),
            "gzip, br"
        );
        Assert.Equal(HttpStatusCode.OK, code.StatusCode);
        Assert.Equal("application/octet-stream", code.Content.Headers.ContentType!.MediaType);
        Assert.Empty(code.Content.Headers.ContentEncoding);
        Assert.Equal(bytes, await code.Content.ReadAsByteArrayAsync());

        var image = ImageCodecTests.Raster(SkiaSharp.SKEncodedImageFormat.Png);
        var blob = await f.Manager.Images.PutAsync(image, "image/png", "original");
        var blobId = blob["blobId"]!.GetValue<string>();
        foreach (
            var resource in new[] { "api/blobs/" + blobId, "api/sessions/chat/blobs/" + blobId }
        )
        foreach (var preview in new[] { "1", "0" })
            await RawGetHead(f.Admin, resource + "?preview=" + preview, image);
    }

    private static async Task RawGetHead(HttpClient client, string route, byte[] bytes)
    {
        foreach (var method in new[] { HttpMethod.Get, HttpMethod.Head })
        {
            using var request = new HttpRequestMessage(method, route);
            request.Headers.Add("Accept-Encoding", "gzip, br");
            using var response = await client.SendAsync(
                request,
                HttpCompletionOption.ResponseHeadersRead
            );
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Empty(response.Content.Headers.ContentEncoding);
            Assert.Equal(bytes.LongLength, response.Content.Headers.ContentLength);
            Assert.Equal(
                method == HttpMethod.Get ? bytes : [],
                await response.Content.ReadAsByteArrayAsync()
            );
        }
    }

    private static async Task<byte[]> DecodeCompressed(
        HttpResponseMessage response,
        string encoding
    )
    {
        Assert.Equal(new[] { encoding }, response.Content.Headers.ContentEncoding);
        Assert.Contains("Accept-Encoding", response.Headers.Vary);
        Assert.Null(response.Content.Headers.ContentLength);
        var raw = await response.Content.ReadAsByteArrayAsync();
        await using var input = new MemoryStream(raw);
        await using Stream decoder =
            encoding == "br"
                ? new BrotliStream(input, CompressionMode.Decompress)
                : new GZipStream(input, CompressionMode.Decompress);
        await using var decoded = new MemoryStream();
        await decoder.CopyToAsync(decoded);
        return decoded.ToArray();
    }

    private static Task<HttpResponseMessage> EncodedGet(
        HttpClient client,
        string route,
        string encoding
    )
    {
        var request = new HttpRequestMessage(HttpMethod.Get, route);
        request.Headers.Add("Accept-Encoding", encoding);
        return client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
    }
}
