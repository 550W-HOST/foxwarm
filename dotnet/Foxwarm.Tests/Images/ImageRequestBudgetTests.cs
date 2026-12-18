using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Models;
using SkiaSharp;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class ImageRequestBudgetTests
{
    private static JsonObject Image(int id) => new()
    {
        ["inlineData"] = new JsonObject
        {
            ["mimeType"] = "image/png",
            ["data"] = Convert.ToBase64String(ImageCodecTests.Raster(SKEncodedImageFormat.Png, id + 1)),
        },
        ["imageMeta"] = new JsonObject { ["imageId"] = "pic-" + id },
    };

    private static JsonObject Row(params JsonObject[] parts) =>
        new() { ["role"] = "user", ["parts"] = new JsonArray(parts) };

    private static JsonArray Wire(IReadOnlyList<JsonObject> prepared, string protocol) =>
        protocol == "responses"
            ? ResponsesRequestSerializer.ConvertHistory(prepared, "test")
            : CompletionsRequestSerializer.ConvertHistory(prepared, "test", "reasoning_content");

    private static string Data(JsonNode row, string protocol = "responses")
    {
        var url = row["content"]!.AsArray().OfType<JsonObject>().Single(b => b["image_url"] is not null)["image_url"]!;
        return (protocol == "responses" ? url : url["url"]!).ToString().Split(',')[1];
    }

    [Theory]
    [InlineData("responses")]
    [InlineData("completions")]
    public async Task Historical_crossings_survive_retry_reopen_and_larger_intervening_requests(string protocol)
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var rows = new List<JsonObject>();
        for (var i = 1; i <= 9; i++)
            rows.Add(Row(new JsonObject
            {
                ["inlineDataRef"] = await store.PutAsync(
                    ImageCodecTests.Raster(SKEncodedImageFormat.Png, i), "image/png", "image-" + i
                ),
            }));
        var original = rows.Select(r => r.ToJsonString()).ToArray();
        JsonArray previous = [];
        for (var count = 1; count <= rows.Count; count++)
        {
            var prefix = rows.Take(count).ToArray();
            var budget = new ImageRequestBudget(100000, 4);
            var next = Wire(await store.HydrateAsync(prefix, protocol, imageBudget: budget), protocol);
            var changes = Enumerable.Range(0, previous.Count)
                .Where(index => !JsonNode.DeepEquals(previous[index], next[index])).ToArray();
            int[] expected = count switch { 5 => [0, 1, 2], 8 => [3, 4, 5], _ => [] };
            Assert.Equal(expected, changes);
            Assert.Equal(count - (count >= 8 ? 6 : count >= 5 ? 3 : 0), budget.ImageCount);
            foreach (var index in changes)
            {
                Assert.Contains("omitted=budget", next[index]!.ToJsonString());
                Assert.DoesNotContain("base64", next[index]!.ToJsonString());
            }
            previous = next;
        }
        var larger = Wire(await store.HydrateAsync(rows, protocol, imageBudget: new(100000, 10)), protocol);
        Assert.DoesNotContain("omitted", larger.ToJsonString());
        var retry = Wire(await new ImageBlobStore(temp.Path).HydrateAsync(
            rows, protocol, imageBudget: new(100000, 4)
        ), protocol);
        Assert.True(JsonNode.DeepEquals(previous, retry));
        Assert.Equal(original, rows.Select(r => r.ToJsonString()));
        Assert.Equal(ImageCodecTests.Raster(SKEncodedImageFormat.Png, 1),
            await store.ReadAsync(rows[0]["parts"]![0]!["inlineDataRef"]!.AsObject()));
    }

    [Fact]
    public async Task Bytes_count_each_padded_variant_once_and_a_lone_oversize_does_not_displace_others()
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var rows = new[] { Row(Image(2)), Row(Image(2)), Row(Image(3)) };
        var full = Wire(await store.HydrateAsync(rows, "responses"), "responses");
        var bytes = Data(full[0]!).Length + Data(full[2]!).Length;
        async Task<JsonArray> Project(int max, params JsonObject[] history) =>
            Wire(await store.HydrateAsync(history, "responses", imageBudget: new(max, 6)), "responses");
        Assert.True(JsonNode.DeepEquals(full, await Project(bytes, rows)));
        var fewer = await Project(bytes - 1, rows);
        Assert.Contains("omitted=budget", fewer[0]!.ToJsonString());
        Assert.Contains("omitted=budget", fewer[1]!.ToJsonString());
        Assert.Equal(Data(full[2]!), Data(fewer[2]!));
        var latest = Image(2);
        latest["inlineData"]!["data"] = Convert.ToBase64String(
            ImageCodecTests.Raster(SKEncodedImageFormat.Png, 256, 256)
        );
        var large = await Project(bytes, rows[0], Row(latest));
        Assert.Equal(Data(full[0]!), Data(large[0]!));
        Assert.Contains("omitted=oversize", large[1]!.ToJsonString());
    }

    [Theory]
    [InlineData("responses")]
    [InlineData("completions")]
    public async Task A_later_copy_can_become_the_only_representative_and_a_new_read_restores_a_dropped_image(string protocol)
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var rows = new[] { 1, 2, 3, 4, 1, 5, 2, 1 }.Select(id => Row(Image(id))).ToArray();
        var result = Wire(await store.HydrateAsync(rows, protocol, imageBudget: new(100000, 4)), protocol);
        Assert.All(result.Take(4), row => Assert.Contains("omitted=budget", row!.ToJsonString()));
        foreach (var i in new[] { 4, 5, 6 })
            Assert.Equal(rows[i]["parts"]![0]!["inlineData"]!["data"]!.ToString(), Data(result[i]!, protocol));
        Assert.DoesNotContain("base64", result[7]!.ToJsonString());
        Assert.Contains("same image data", result[7]!.ToJsonString());
    }

    [Theory]
    [InlineData("responses")]
    [InlineData("completions")]
    public async Task Tool_groups_keep_labels_and_take_one_cut_per_message(string protocol)
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var parts = new JsonArray();
        foreach (var id in new[] { "first", "second" })
        {
            parts.Add(new JsonObject
            {
                ["functionResponse"] = new JsonObject
                {
                    ["name"] = "read", ["tool_use_id"] = id,
                    ["response"] = new JsonObject { ["output"] = "reply-" + id },
                },
            });
            for (var i = 0; i < 3; i++)
            {
                var image = Image(parts.Count);
                image["toolUseId"] = id;
                parts.Add(image);
            }
        }
        var budget = new ImageRequestBudget(100000, 4);
        var prepared = await store.HydrateAsync(
            [new JsonObject { ["role"] = "tool", ["parts"] = parts }], protocol, imageBudget: budget
        );
        var result = Wire(prepared, protocol);
        Assert.Equal(2, budget.ImageCount);
        Assert.Equal(4, budget.Omitted);
        Assert.Contains("reply-first", result[0]!.ToJsonString());
        Assert.Contains("omitted=budget", result[0]!.ToJsonString());
        Assert.DoesNotContain("base64", result[0]!.ToJsonString());
        Assert.Contains("reply-second", result[1]!.ToJsonString());
        Assert.Contains("omitted=budget", result[1]!.ToJsonString());
        if (protocol == "completions")
        {
            Assert.Equal("second", (string?)result[1]!["tool_call_id"]);
            Assert.Equal("user", (string?)result[2]!["role"]);
            Assert.DoesNotContain("omitted=budget", result[2]!.ToJsonString());
        }
        Assert.Contains("base64", result[^1]!.ToJsonString());
    }

    [Theory]
    [InlineData("webp")]
    [InlineData("jpeg")]
    public async Task The_cache_and_distinct_sources_with_the_same_final_bytes_share_the_wire_charge(string format)
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var source = ImageCodecTests.Raster(SKEncodedImageFormat.Jpeg, 320, 240);
        Array.Resize(ref source, 65536);
        var a = await store.PutAsync(source, "image/jpeg", "first");
        source[^1] = 1;
        var b = await store.PutAsync(source, "image/jpeg", "second");
        var rows = new[] { Row(new JsonObject { ["inlineDataRef"] = a }), Row(new JsonObject { ["inlineDataRef"] = b }) };
        var data = Convert.ToBase64String(RasterCodec.Optimize(source, "image/jpeg", format).Bytes);
        Assert.True(data.Length < source.Length);
        foreach (var blobs in new[] { store, new ImageBlobStore(temp.Path) })
        {
            var budget = new ImageRequestBudget(data.Length, 1);
            var wire = Wire(await blobs.HydrateAsync(rows, "responses", format, imageBudget: budget), "responses");
            Assert.Equal(data, Data(wire[0]!));
            Assert.Contains("same image data", wire[1]!.ToJsonString());
            Assert.Equal(data.Length, budget.ImageBytes);
        }
    }

    [Fact]
    public async Task Both_budget_forms_verify_originals_but_a_text_only_model_still_needs_no_blob()
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var reference = await store.PutAsync(ImageCodecTests.Raster(SKEncodedImageFormat.Png), "image/png", "pic");
        File.Delete(store.BlobFile(reference["blobId"]!.ToString()));
        var row = Row(new JsonObject { ["inlineDataRef"] = reference });
        foreach (var labels in new[] { false, true })
            await Assert.ThrowsAsync<ImageInputException>(() => store.HydrateAsync(
                [row], "responses", imageBudget: new(1, 1, labels)
            ));
        var result = Wire(await store.HydrateAsync(
            [row], "responses", imageInput: false, imageBudget: new(1, 1)
        ), "responses");
        Assert.Contains(ProviderImageParts.UnsupportedInputText, result.ToJsonString());
    }
}
