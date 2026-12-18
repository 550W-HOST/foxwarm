using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using SkiaSharp;

namespace Foxwarm.Tests;

public sealed class MainFileDeliveryTests
{
    private static JsonObject Args(string path) => new() { ["filePath"] = path };

    private static string? Error(JsonObject value) => value.FailureIdentity();

    private static JsonObject Image(JsonObject reference) =>
        new()
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject { ["inlineDataRef"] = reference.DeepClone() }),
        };

    private sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal string Data => Path.Combine(Temp.Path, "data");
        internal string Work => Path.Combine(Temp.Path, "work");
        internal SessionManager Manager = null!;
        internal SessionOwner Owner = null!;
        internal SessionToolExecutor Tools = null!;
        internal ToolRegistry Registry = null!;
        private Foxwarm.McpClient mcp = null!;

        internal static async Task<Fixture> Create(JsonObject? isolation = null)
        {
            var f = new Fixture();
            Console.WriteLine("Owned file fixture=" + f.Temp.Path);
            if (isolation is not null)
            {
                Directory.CreateDirectory(Path.Combine(f.Data, "state"));
                await File.WriteAllTextAsync(
                    Path.Combine(f.Data, "state", "agents.json"),
                    new JsonObject
                    {
                        ["version"] = 2,
                        ["agents"] = new JsonArray(),
                        ["metadata"] = new JsonObject { ["main"] = isolation },
                    }.ToJsonString()
                );
            }
            var options = new ResponsesClientOptions(
                new Uri("http://127.0.0.1:1"),
                "wire",
                "a",
                "",
                "",
                713
            );
            f.Manager = new(f.Data, f.Work, options, HostModels.ForTest(options));
            await f.Manager.LoadAsync();
            f.Owner = await f.Manager.CreateNamedAsync("main", "source", null, null);
            f.mcp = new(Foxwarm.Net.EgressPolicy.Unguarded, f.Data);
            var definitions = FileDeliveryDefinitions.Definitions();
            foreach (var item in UnifiedToolDefinitions.All())
                definitions.Add(item?.DeepClone());
            f.Registry = SessionToolExecutor.CreateRegistry(definitions, f.mcp, _ => f.Work);
            f.Tools = new(new WorkspaceTools(f.Work), f.Owner, f.Manager, f.Registry);
            f.Tools.BeginTurn();
            return f;
        }

        internal async Task<JsonObject> Call(
            string name,
            JsonObject args,
            CancellationToken token = default
        ) =>
            (
                await Tools.ExecuteAsync(
                    new JsonObject
                    {
                        ["id"] = Guid.NewGuid().ToString("N"),
                        ["name"] = name,
                        ["args"] = args.DeepClone(),
                    },
                    token
                )
            )!.AsObject();

        internal async Task<JsonObject> Reference(
            string id,
            SKEncodedImageFormat format = SKEncodedImageFormat.Png
        ) =>
            await Manager.Images.PutAsync(
                ImageCodecTests.Raster(format),
                format == SKEncodedImageFormat.Jpeg ? "image/jpeg" : "image/png",
                id
            );

        public async ValueTask DisposeAsync()
        {
            await mcp.DisposeAsync();
            await Manager.DisposeAsync();
            Temp.Dispose();
        }
    }

    [Fact]
    public async Task Default_readiness_requires_real_binding_adapter_regular_file_and_keeps_history_and_target_queue_unchanged()
    {
        await using var f = await Fixture.Create();
        var path = Path.Combine(f.Work, "ordinary.txt");
        await File.WriteAllTextAsync(path, "download me");
        Assert.Contains("no attached", (await f.Call("send_file", Args(path))).ToJsonString());
        f.Manager.AttachWebUi(f.Owner.Id, f.Owner);
        Assert.Contains("unavailable", (await f.Call("send_file", Args(path))).ToJsonString());
        var history = f.Owner.History().Select(row => row.ToJsonString()).ToArray();
        var callbacks = 0;
        string? caption = null;
        f.Manager.RegisterWebUiFileDelivery(
            (conversation, file, text) =>
            {
                Assert.Equal(f.Owner.Id, conversation);
                Assert.Equal(path, file);
                callbacks++;
                caption = text;
            }
        );
        var args = Args(" \t$fw_agentdir/ordinary.txt\n");
        args["caption"] = " first ";
        var result = await f.Call("send_file", args);
        Assert.Null(Error(result));
        Assert.Equal(path, SessionWait.Text(result["fullPath"]));
        var receipt = result["fileDelivery"]!.AsObject();
        Assert.Equal(1, receipt["version"]!.GetValue<int>());
        Assert.Equal("session", SessionWait.Text(receipt["targetKind"]));
        Assert.Equal(f.Owner.Id, SessionWait.Text(receipt["targetId"]));
        Assert.Equal("ordinary.txt", SessionWait.Text(receipt["fileName"]));
        Assert.Equal("text/plain", SessionWait.Text(receipt["mimeType"]));
        Assert.Equal(11, receipt["sizeBytes"]!.GetValue<long>());
        Assert.Equal(path, SessionWait.Text(receipt["downloadPath"]));
        Assert.Equal("master", SessionWait.Text(receipt["downloadNodeId"]));
        Assert.Equal("master", SessionWait.Text(receipt["sourceNodeId"]));
        Assert.Equal("first", caption);
        Assert.Equal(1, callbacks);
        Assert.Equal(history, f.Owner.History().Select(row => row.ToJsonString()));
        Assert.Empty(f.Owner.Entry.Snapshot().Queue);
        var removed = Args(path);
        removed["text"] = "retired caption alias";
        Assert.NotNull(Error(await f.Call("send_file", removed)));
        Assert.Equal(1, callbacks);
        Assert.NotNull(Error(await f.Call("send_file", Args(f.Work))));
        f.Manager.RegisterWebUiFileDelivery(null);
        Assert.NotNull(Error(await f.Call("send_file", Args(path))));
    }

    [Fact]
    public async Task Actual_shared_token_and_raw_export_whitespace_facts_drive_policy_before_creating_parents()
    {
        await using var f = await Fixture.Create();
        var reference = await f.Reference("owned");
        await ForkClearLifecycleTests.AppendAsync(f.Owner, Image(reference));
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(
                "version: 1\nrules: [{id: paths, action: deny, match: {tool: {source: builtin, name: [send_file, image_write_to_file]}, path: {anyNotWithin: '${agent.dir}/allowed'}}}]"
            ),
            CancellationToken.None
        );
        var denied = await f.Call(
            "image_write_to_file",
            new JsonObject { ["id"] = "owned", ["filePath"] = "$fw_agentdir/denied/new/image.png" }
        );
        Assert.Equal("tool_authorization_denied", Error(denied));
        Assert.False(Directory.Exists(Path.Combine(f.Work, "denied")));
        var ok = await f.Call(
            "image_write_to_file",
            new JsonObject { ["id"] = "owned", ["filePath"] = "$fw_agentdir/allowed/image.bin" }
        );
        Assert.Null(Error(ok));
        Assert.Equal(
            await f.Manager.Images.ReadAsync(reference),
            await File.ReadAllBytesAsync(Path.Combine(f.Work, "allowed", "image.bin"))
        );
        f.Manager.AttachWebUi(f.Owner.Id, f.Owner);
        f.Manager.RegisterWebUiFileDelivery((_, _, _) => { });
        Assert.Null(Error(await f.Call("send_file", Args(" \t$fw_agentdir/allowed/image.bin\n"))));
        var raw = " $fw_agentdir/allowed/literal.png";
        Assert.Equal(
            "tool_authorization_denied",
            Error(
                await f.Call(
                    "image_write_to_file",
                    new JsonObject { ["id"] = "owned", ["filePath"] = raw }
                )
            )
        );
        var files = f.Manager.IdentityWorkspace(f.Owner);
        Assert.EndsWith(raw, files.Paths.FilePath(raw));
    }
}
