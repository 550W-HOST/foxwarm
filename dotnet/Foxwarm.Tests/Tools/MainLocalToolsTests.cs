using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using SkiaSharp;

namespace Foxwarm.Tests;

public sealed partial class MainLocalToolsTests
{
    private static string? Error(JsonObject result) => result.FailureIdentity();

    private sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal SessionManager Manager = null!;
        internal SessionOwner Owner = null!;
        internal SessionToolExecutor Tools = null!;
        internal ToolRegistry Registry = null!;
        private Foxwarm.McpClient mcp = null!;

        internal static async Task<Fixture> Create()
        {
            var f = new Fixture();
            var options = new ResponsesClientOptions(
                new Uri("http://127.0.0.1:1"),
                "wire",
                "a",
                "",
                "",
                713
            );
            f.Manager = new(
                Path.Combine(f.Temp.Path, "data"),
                Path.Combine(f.Temp.Path, "work"),
                options,
                HostModels.ForTest(options)
            );
            await f.Manager.LoadAsync();
            f.Owner = await f.Manager.CreateNamedAsync("main", "tools", null, null);
            f.mcp = new(Foxwarm.Net.EgressPolicy.Unguarded, Path.Combine(f.Temp.Path, "data"));
            var defs = MainLocalToolDefinitions.Definitions();
            defs.Add(ArtifactToolDefinition.Definition());
            foreach (var definition in ToolScriptToolDefinitions.Definitions())
                defs.Add(definition?.DeepClone());
            foreach (var definition in ObservationToolDefinitions.Definitions())
                defs.Add(definition.DeepClone());
            foreach (var definition in WorkspaceTools.Definitions().OfType<JsonObject>())
                defs.Add(definition.DeepClone());
            foreach (var definition in FileDeliveryDefinitions.Definitions().OfType<JsonObject>())
                defs.Add(definition.DeepClone());
            foreach (var definition in ArchiveControlTools.Definitions().OfType<JsonObject>())
                defs.Add(definition.DeepClone());
            foreach (var definition in UnifiedToolDefinitions.All().OfType<JsonObject>())
                defs.Add(definition.DeepClone());
            var workspace = f.Manager.IdentityWorkspace(f.Owner)!;
            var toolRoot = workspace.ToolDirectory;
            var registry = SessionToolExecutor.CreateRegistry(defs, f.mcp, _ => toolRoot);
            f.Registry = registry;
            f.Tools = new(new WorkspaceTools(toolRoot), f.Owner, f.Manager, registry);
            f.Tools.BeginTurn();
            return f;
        }

        internal async Task<JsonObject> Call(string name, JsonObject args) =>
            (
                await Tools.ExecuteAsync(
                    new JsonObject
                    {
                        ["id"] = Guid.NewGuid().ToString("N"),
                        ["name"] = name,
                        ["args"] = args,
                    },
                    default
                )
            )!.AsObject();

        public async ValueTask DisposeAsync()
        {
            await mcp.DisposeAsync();
            await Manager.DisposeAsync();
            Temp.Dispose();
        }
    }

    [Fact]
    public async Task Real_main_turn_dispatches_local_tools_and_externalizes_then_saves_crop()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        await using var peer = new ScriptedResponsesSequenceServer(
            4,
            async (index, stream, _) =>
            {
                JsonArray output;
                if (index == 0)
                {
                    output = new JsonArray(
                        FunctionCall(
                            "call-write",
                            "write_memory",
                            new JsonObject
                            {
                                ["filePath"] = "notes/main.txt",
                                ["content"] = "normal",
                            }
                        ),
                        FunctionCall(
                            "call-read",
                            "read_memory",
                            new JsonObject { ["filePath"] = "notes/main.txt" }
                        ),
                        FunctionCall(
                            "call-patch",
                            "apply_patch_memory",
                            new JsonObject
                            {
                                ["input"] =
                                    "*** Begin Patch\n*** Update File: notes/main.txt\n-normal\n+patched\n*** End Patch",
                            }
                        ),
                        FunctionCall("call-agents", "list_agents", new JsonObject()),
                        FunctionCall(
                            "call-crop",
                            "image_crop",
                            new JsonObject
                            {
                                ["id"] = "source",
                                ["x"] = 1,
                                ["y"] = 0,
                                ["width"] = 1,
                                ["height"] = 1,
                            }
                        )
                    );
                }
                else if (index == 1)
                    output = new JsonArray(
                        new JsonObject
                        {
                            ["type"] = "message",
                            ["role"] = "assistant",
                            ["phase"] = "final_answer",
                            ["content"] = new JsonArray(
                                new JsonObject
                                {
                                    ["type"] = "output_text",
                                    ["text"] = "local tools complete",
                                }
                            ),
                        }
                    );
                else if (index == 2)
                    output = new JsonArray(
                        FunctionCall(
                            "call-save",
                            "image_write_to_file",
                            new JsonObject
                            {
                                ["id"] = "call-crop#1",
                                ["filePath"] = "auto-crop.png",
                            }
                        )
                    );
                else
                    output = new JsonArray(
                        new JsonObject
                        {
                            ["type"] = "message",
                            ["role"] = "assistant",
                            ["phase"] = "final_answer",
                            ["content"] = new JsonArray(
                                new JsonObject { ["type"] = "output_text", ["text"] = "crop saved" }
                            ),
                        }
                    );
                var payload = new JsonObject
                {
                    ["type"] = "response.completed",
                    ["response"] = new JsonObject
                    {
                        ["id"] = "local-tools-" + index,
                        ["output"] = output,
                    },
                };
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes("data: " + payload.ToJsonString() + "\n\n")
                );
            }
        );
        var options = new ResponsesClientOptions(peer.BaseUri, "wire", "a/wire", "", "", 20000);
        await using var manager = new SessionManager(
            data,
            work,
            options,
            HostModels.ForTest(options)
        );
        await manager.LoadMainHostAsync();
        var owner = await manager.CreateNamedAsync("main", "local-tools", null, null);
        var source = await manager.Images.PutAsync(
            PixelImage(SKEncodedImageFormat.Png),
            "image/png",
            "source"
        );
        await ForkClearLifecycleTests.AppendAsync(
            owner,
            new JsonObject
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["imageMeta"] = new JsonObject { ["imageId"] = "source" },
                        ["inlineDataRef"] = source,
                    }
                ),
            }
        );
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("run local tools"));
        await owner.DrainForegroundAsync();
        var memory = manager.MemoryDirectory(owner.Agent);
        Assert.Equal(
            "patched",
            await File.ReadAllTextAsync(Path.Combine(memory, "notes", "main.txt"))
        );
        Assert.Contains(
            owner.History(),
            row => row.ToJsonString().Contains("local tools complete", StringComparison.Ordinal)
        );
        Assert.Contains(
            owner.History(),
            row => row.ToJsonString().Contains("call-crop#1", StringComparison.Ordinal)
        );
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("save the crop"));
        await owner.DrainForegroundAsync();
        Assert.True(
            File.Exists(
                Path.Combine(manager.IdentityWorkspace(owner)!.ToolDirectory, "auto-crop.png")
            )
        );
        using var decoded = SKBitmap.Decode(
            await File.ReadAllBytesAsync(
                Path.Combine(manager.IdentityWorkspace(owner)!.ToolDirectory, "auto-crop.png")
            )
        );
        Assert.Equal(1, decoded.Width);
        Assert.Equal(SKColors.Blue, decoded.GetPixel(0, 0));
    }

    private static JsonObject FunctionCall(string id, string name, JsonObject args) =>
        new()
        {
            ["type"] = "function_call",
            ["id"] = id,
            ["call_id"] = id,
            ["name"] = name,
            ["arguments"] = args.ToJsonString(),
        };

    private static byte[] PixelImage(SKEncodedImageFormat format)
    {
        using var bitmap = new SKBitmap(
            new SKImageInfo(2, 1, SKColorType.Rgba8888, SKAlphaType.Premul)
        );
        bitmap.SetPixel(0, 0, SKColors.Red);
        bitmap.SetPixel(1, 0, SKColors.Blue);
        using var image = SKImage.FromBitmap(bitmap);
        using var encoded = image.Encode(format, 100)!;
        return encoded.ToArray();
    }
}
