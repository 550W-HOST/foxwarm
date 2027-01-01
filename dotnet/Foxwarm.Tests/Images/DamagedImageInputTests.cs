using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Models;
using Foxwarm.Sessions;
using SkiaSharp;

namespace Foxwarm.Tests;

public sealed class DamagedImageInputTests
{
    private const string Note = "Image content was not sent because its data is damaged or incomplete and can't be decoded.";
    private static readonly string[] Protocols = ["responses", "completions", "anthropic"];

    // Cut short like a screenshot read while it is written. The header stays valid.
    private static byte[] Damaged(SKEncodedImageFormat format, int width, int height)
    {
        var bytes = ImageThumbnailTests.Noise(width, height, format);
        return bytes[..(bytes.Length / 10 * 9)];
    }

    private static JsonObject Row(string role, params JsonObject[] parts) =>
        new() { ["role"] = role, ["parts"] = new JsonArray([.. parts]) };

    private static JsonObject Result(string id) =>
        new()
        {
            ["functionResponse"] = new JsonObject
            {
                ["name"] = "read",
                ["tool_use_id"] = id,
                ["response"] = new JsonObject { ["output"] = "[Image loaded: " + id + ".png]" },
            },
        };

    private static async Task<JsonObject> Image(ImageBlobStore store, byte[] bytes, string mime, string id) =>
        new() { ["inlineDataRef"] = await store.PutAsync(bytes, mime, id + "#1"), ["toolUseId"] = id };

    private static async Task<string[]> Wire(ImageBlobStore store, IReadOnlyList<JsonObject> history, string protocol)
    {
        var prepared = await store.HydrateAsync(history, protocol);
        var rows =
            protocol == "responses" ? ResponsesRequestSerializer.ConvertHistory(prepared, "model")
            : protocol == "completions" ? CompletionsRequestSerializer.ConvertHistory(prepared, "model", "reasoning_content")
            : AnthropicRequestSerializer.ConvertHistory(prepared, new Uri("http://localhost"));
        return [.. rows.Select(row => row!.ToJsonText())];
    }

    [Theory]
    [InlineData("image/png", 800, 500)]
    [InlineData("image/png", 120, 80)]
    [InlineData("image/webp", 200, 100)]
    [InlineData("image/webp", 900, 600)]
    [InlineData("image/jpeg", 900, 600)]
    public async Task A_damaged_image_is_named_instead_of_sent_and_every_later_request_says_the_same(string mime, int width, int height)
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var format = mime == "image/png" ? SKEncodedImageFormat.Png : mime == "image/webp" ? SKEncodedImageFormat.Webp : SKEncodedImageFormat.Jpeg;
        var bytes = Damaged(format, width, height);
        var history = new List<JsonObject>
        {
            Row("user", new JsonObject { ["text"] = "Look" }),
            Row("tool", Result("bad"), await Image(store, bytes, mime, "bad"), Result("good"), await Image(store, ImageThumbnailTests.Noise(60, 40), "image/png", "good")),
        };
        var canonical = history[1].ToJsonText();
        foreach (var protocol in Protocols)
        {
            var first = await Wire(store, history, protocol);
            var text = string.Concat(first);
            Assert.Equal(2, text.Split(Note).Length);
            Assert.Contains("[Image loaded: bad.png]", text);
            Assert.Contains(Note + " If the file was still being written, read it again. The original is retained", text);
            Assert.Equal(2, text.Split("base64").Length);

            // A new runtime, without the derived cache, and a longer history extend the same prefix.
            Directory.Delete(Path.Combine(temp.Path, "state", "provider-image-cache"), true);
            var later = await Wire(
                new ImageBlobStore(temp.Path),
                [.. history, Row("model", new JsonObject { ["text"] = "Seen" }), Row("user", new JsonObject { ["text"] = "Next" })],
                protocol
            );
            // Anthropic marks its last rows for caching; the content before them is what counts.
            Assert.Equal(Content(first), Content(later[..first.Length]));
        }
        Assert.Equal(canonical, history[1].ToJsonText());
        Assert.Equal(bytes, await store.ReadAsync(history[1]["parts"]![1]!["inlineDataRef"]!.AsObject()));

        var prepared = await store.HydrateAsync([Row("tool", Result("bad"), (JsonObject)history[1]["parts"]![1]!.DeepClone())], "anthropic");
        Assert.Contains(Note, RuntimeMcpService.ToolResult(prepared[0])["content"]![0]!["text"]!.ToString());

        static string[] Content(string[] rows) => [.. rows.Select(row => row.Replace(",\"cache_control\":{\"type\":\"ephemeral\"}", ""))];
    }

    [Fact]
    public async Task An_attached_file_keeps_its_descriptor_and_gains_the_reason()
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var reference = await store.PutAsync(Damaged(SKEncodedImageFormat.Png, 800, 500), "image/png", "shot");
        const string Descriptor = "<foxwarm-image name=\"shot.png\" node=\"master\" path=\"/files/shot.png\" />";
        foreach (var row in new[]
        {
            Row("user", new JsonObject { ["text"] = Descriptor }, new JsonObject { ["inlineDataRef"] = reference.DeepClone() }),
            Row("user", new JsonObject { ["text"] = Descriptor, ["inlineDataRef"] = reference.DeepClone() }),
        })
        {
            var part = Assert.Single((await store.HydrateAsync([row], "responses"))[0]["parts"]!.AsArray())!;
            var text = part["text"]!.ToString();
            Assert.StartsWith("<foxwarm-file name=\"shot.png\"", text);
            Assert.EndsWith("\n" + Note, text);
            Assert.Null(part["inlineData"]);
        }
    }

    // Needs the optional HEIC libraries, like the other HEIC tests.
    [Theory]
    [InlineData(200)]
    [InlineData(430)]
    public async Task A_cut_short_HEIC_is_left_out_too_but_a_limit_is_no_damage(int length)
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var whole = await File.ReadAllBytesAsync(ImageCodecTests.HeifPath("synthetic-3x2.heic"));
        var row = Row("user", await Image(store, whole[..length], "image/heic", "photo"));
        foreach (var protocol in Protocols)
        {
            var text = string.Concat(await Wire(store, [row], protocol));
            Assert.Contains(Note + " The original is retained", text);
            Assert.DoesNotContain("base64", text);
        }
        Assert.False(Assert.Throws<ImageInputException>(() => HeifDecoder.DecodeImage(whole, 4)).Damaged);
    }

    [Fact]
    public async Task A_small_cut_short_JPEG_is_still_sent_and_a_lost_original_still_fails()
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var bytes = Damaged(SKEncodedImageFormat.Jpeg, 120, 80);
        var row = Row("user", await Image(store, bytes, "image/jpeg", "photo"));
        var part = (await store.HydrateAsync([row], "responses"))[0]["parts"]![0]!;
        Assert.Equal(Convert.ToBase64String(bytes), part["inlineData"]!["data"]!.ToString());

        var file = store.BlobFile(row["parts"]![0]!["inlineDataRef"]!["blobId"]!.ToString());
        await File.WriteAllBytesAsync(file, bytes[..^1]);
        Assert.False((await Assert.ThrowsAsync<ImageInputException>(() => store.HydrateAsync([row], "responses"))).Damaged);
        File.Delete(file);
        Assert.False((await Assert.ThrowsAsync<ImageInputException>(() => store.HydrateAsync([row], "responses"))).Damaged);
    }
}
