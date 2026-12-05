using System.Net;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using SkiaSharp;

namespace Foxwarm.Tests;

public sealed class ImagePipelineTests
{

    private static JsonObject Message(string role, params JsonObject[] parts) =>
        new()
        {
            ["role"] = role,
            ["parts"] = new JsonArray(parts.Select(part => (JsonNode)part.DeepClone()).ToArray()),
        };

    private static JsonObject Tool(string id, JsonObject payload) =>
        new()
        {
            ["functionResponse"] = new JsonObject
            {
                ["tool_use_id"] = id,
                ["name"] = "read",
                ["response"] = payload.DeepClone(),
            },
        };

    [Fact]
    public async Task Original_bytes_are_content_addressed_verified_and_never_replaced_by_provider_variants()
    {
        using var temp = new TempDirectory();
        var blobs = new ImageBlobStore(temp.Path);
        var bytes = ImageCodecTests.Raster(SKEncodedImageFormat.Png);
        var first = await blobs.PutAsync(bytes, "image/png", "one");
        var second = await blobs.PutAsync(bytes, "image/png", "two");
        Assert.Equal(first["blobId"]!.ToString(), second["blobId"]!.ToString());
        Assert.NotEqual(first["imageId"]!.ToString(), second["imageId"]!.ToString());
        Assert.Equal(bytes, await blobs.ReadAsync(first));
        Assert.Equal(Convert.ToHexStringLower(SHA256.HashData(bytes)), first["sha256"]!.ToString());
        Assert.Throws<ImageInputException>(() => blobs.ResolveBlob("../other"));
        await File.WriteAllBytesAsync(
            blobs.ResolveBlob(first["blobId"]!.ToString()),
            "wrong"u8.ToArray()
        );
        await Assert.ThrowsAsync<ImageInputException>(() => blobs.ReadAsync(first));
        await Assert.ThrowsAsync<ImageInputException>(() =>
            blobs.PutAsync(bytes, "image/png", "three")
        );
        await Assert.ThrowsAsync<ImageInputException>(() =>
            blobs.PutAsync(bytes, "image/jpeg", "wrong-mime")
        );
    }

    [Fact]
    public async Task Legacy_file_references_are_state_confined_and_failed_materialization_preserves_old_bytes_and_structure()
    {
        using var temp = new TempDirectory();
        var blobs = new ImageBlobStore(temp.Path);
        var bytes = ImageCodecTests.Raster(SKEncodedImageFormat.Png);
        var stateFile = Path.Combine(
            temp.Path,
            "state",
            "sessions-blob",
            "old.images",
            "image.png"
        );
        Directory.CreateDirectory(Path.GetDirectoryName(stateFile)!);
        await File.WriteAllBytesAsync(stateFile, bytes);
        var legacy = Message(
            "user",
            new JsonObject
            {
                ["inlineDataRef"] = new JsonObject
                {
                    ["path"] = "state/sessions-blob/old.images/image.png",
                    ["mimeType"] = "image/png",
                    ["byteLength"] = bytes.Length,
                },
            }
        );
        await blobs.ExternalizeMessageAsync(legacy);
        Assert.Null(legacy["parts"]![0]!["inlineDataRef"]!["path"]);
        Assert.Equal(
            bytes,
            await blobs.ReadAsync(legacy["parts"]![0]!["inlineDataRef"]!.AsObject())
        );
        Assert.Equal(bytes, await File.ReadAllBytesAsync(stateFile));
        var outside = Path.Combine(temp.Path, "outside.png");
        await File.WriteAllBytesAsync(outside, bytes);
        var invalid = Message(
            "user",
            new JsonObject
            {
                ["inlineDataRef"] = new JsonObject
                {
                    ["path"] = outside,
                    ["mimeType"] = "image/png",
                },
            }
        );
        var prior = invalid.ToJsonString();
        await blobs.ExternalizeMessageAsync(invalid, false);
        Assert.Equal(prior, invalid.ToJsonString());
        await Assert.ThrowsAsync<ImageInputException>(() =>
            blobs.HydrateAsync([invalid], "responses")
        );
        File.CreateSymbolicLink(Path.Combine(temp.Path, "state", "escape.png"), outside);
        await Assert.ThrowsAsync<ImageInputException>(() =>
            blobs.ReadAsync(new JsonObject { ["path"] = "state/escape.png" })
        );
    }

    [Fact]
    public async Task Recognized_tool_reference_carriers_verify_existing_safe_raster_blobs_and_never_trust_posted_path_or_URL()
    {
        using var temp = new TempDirectory();
        var blobs = new ImageBlobStore(temp.Path);
        var reference = await blobs.PutAsync(
            ImageCodecTests.Raster(SKEncodedImageFormat.Png),
            "image/png",
            "old"
        );
        reference["apiPath"] = "https://untrusted.invalid";
        reference["path"] = "untrusted old file";
        var row = Message(
            "tool",
            Tool(
                "call",
                new JsonObject
                {
                    ["imageParts"] = new JsonArray(
                        new JsonObject { ["inlineDataRef"] = reference.DeepClone() }
                    ),
                    ["data"] = "opaque",
                }
            )
        );
        await blobs.ExternalizeMessageAsync(row);
        var parts = row["parts"]!.AsArray();
        Assert.Equal(2, parts.Count);
        Assert.Null(parts[0]!["functionResponse"]!["response"]!["imageParts"]);
        Assert.Equal("opaque", parts[0]!["functionResponse"]!["response"]!["data"]!.ToString());
        Assert.Equal("call#1", parts[1]!["imageMeta"]!["imageId"]!.ToString());
        Assert.Null(parts[1]!["inlineDataRef"]!["path"]);
        Assert.Null(parts[1]!["inlineDataRef"]!["apiPath"]);
        var business = Message(
            "tool",
            Tool(
                "call",
                new JsonObject
                {
                    ["imageParts"] = new JsonArray(new JsonObject { ["data"] = "opaque business" }),
                }
            )
        );
        var exact = business.ToJsonString();
        await blobs.ExternalizeMessageAsync(business);
        Assert.Equal(exact, business.ToJsonString());
    }
}
