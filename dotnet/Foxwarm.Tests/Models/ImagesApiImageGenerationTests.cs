using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

public sealed class ImagesApiImageGenerationTests
{
    private const string Png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    private const string OtherPng =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Tool_turn_sends_generation_or_multipart_edit_over_http(bool edit)
    {
        using var temp = new TempDirectory();
        var imageCalls = 0;
        var arguments = edit
            ? "{\"prompt\":\"Combine them\",\"imageIds\":[\"first\",\"second\"]}"
            : "{\"prompt\":\"Combine them\"}";
        await using var peer = await StreamingModelPeer.StartAsync(
            edit,
            async (request, number) =>
            {
                if (number == 1)
                {
                    var tools = request.Request["tools"]!.AsArray();
                    Assert.Contains(tools, tool => (string?)tool?["name"] == "generate_image");
                    Assert.DoesNotContain(tools, tool => (string?)tool?["type"] == "image_generation");
                    await request.Send(
                        ResponsesPrefixCommitTests.Completed(
                            new JsonObject
                            {
                                ["type"] = "function_call",
                                ["id"] = "fc_image",
                                ["call_id"] = "call_image",
                                ["name"] = "generate_image",
                                ["arguments"] = arguments,
                            }
                        )
                    );
                }
                else
                {
                    Assert.Equal(2, number);
                    Assert.Contains("call_image", request.Request.ToJsonString());
                    await request.Send(
                        new JsonObject
                        {
                            ["type"] = "response.completed",
                            ["response"] = ResponsesWsTests.Response(2),
                        }
                    );
                }
            },
            async context =>
            {
                Interlocked.Increment(ref imageCalls);
                Assert.Equal("Bearer test-provider-key", context.Request.Headers.Authorization.ToString());
                Assert.Equal("relay-header", context.Request.Headers["X-Extra"].ToString());
                if (edit)
                {
                    Assert.Equal("/images/edits", context.Request.Path.Value);
                    var form = await context.Request.ReadFormAsync();
                    Assert.Equal("gpt-image-2", form["model"].ToString());
                    Assert.Equal("Combine them", form["prompt"].ToString());
                    Assert.Equal("80", form["output_compression"].ToString());
                    Assert.False(form.ContainsKey("action"));
                    Assert.Equal(2, form.Files.Count);
                    Assert.All(form.Files, file =>
                    {
                        Assert.Equal("image[]", file.Name);
                        Assert.Equal("image/png", file.ContentType);
                        Assert.True(file.Length > 0);
                    });
                }
                else
                {
                    Assert.Equal("/images/generations", context.Request.Path.Value);
                    var json = (await JsonNode.ParseAsync(context.Request.Body))!.AsObject();
                    Assert.Equal("gpt-image-2", (string?)json["model"]);
                    Assert.Equal("Combine them", (string?)json["prompt"]);
                    Assert.Equal(80, (int?)json["output_compression"]);
                    Assert.False(json.ContainsKey("action"));
                }
                await context.Response.WriteAsJsonAsync(new
                {
                    data = new[] { new { b64_json = Png } },
                    output_format = "png",
                });
            }
        );
        var catalog = HostModels.Parse(
            new JsonObject
            {
                ["providers"] = new JsonObject
                {
                    ["p"] = new JsonObject
                    {
                        ["providerType"] = edit ? "openai-ws" : "openai-responses",
                        ["baseUrl"] = peer.Uri.ToString(),
                        ["apiKey"] = "test-provider-key",
                        ["extraHeaders"] = new JsonObject { ["X-Extra"] = "relay-header" },
                        ["models"] = new JsonArray("m"),
                        ["imageGeneration"] = new JsonObject
                        {
                            ["enabled"] = true,
                            ["mode"] = "separate",
                            ["api"] = "images",
                            ["model"] = "gpt-image-2",
                            ["outputFormat"] = "png",
                            ["outputCompression"] = 80,
                            ["action"] = "generate",
                        },
                    },
                },
            },
            new JsonObject()
        );
        await using var manager = new SessionManager(
            Path.Combine(temp.Path, "data"),
            Path.Combine(temp.Path, "work"),
            new(peer.Uri, "m", "p/m", "", "", 1000),
            catalog
        );
        await manager.LoadMainHostAsync();
        var owner = await manager.CreateNamedAsync("main", "images-api", null, null);
        if (edit)
        {
            var parts = new JsonArray(new JsonObject { ["text"] = "two references" });
            foreach (var (id, data) in new[] { ("first", Png), ("second", OtherPng) })
            {
                var reference = await manager.Images.PutAsync(
                    Convert.FromBase64String(data), "image/png", id
                );
                parts.Add(new JsonObject
                {
                    ["inlineDataRef"] = reference,
                    ["imageMeta"] = new JsonObject { ["imageId"] = id },
                });
            }
            await ForkClearLifecycleTests.AppendAsync(owner, new JsonObject
            {
                ["role"] = "user",
                ["parts"] = parts,
            });
        }
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("Make an image"));
        await owner.DrainForegroundAsync();
        Assert.Equal(2, peer.Requests.Count);
        Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        var toolResponse = Assert.Single(owner.History()
            .SelectMany(row => row["parts"]!.AsArray())
            .Select(part => part?["functionResponse"])
            .OfType<JsonObject>());
        Assert.True(toolResponse["response"]!["error"] is null, toolResponse.ToJsonString());
        Assert.Equal(1, imageCalls);
        Assert.Contains("Generated one image.", toolResponse.ToJsonString());
    }
}
