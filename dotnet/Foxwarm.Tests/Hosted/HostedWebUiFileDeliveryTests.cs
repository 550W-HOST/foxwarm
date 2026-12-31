using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;
using static Foxwarm.Tests.Hosted.HostedAgentStoreTests;

namespace Foxwarm.Tests.Hosted;

/// <summary>
/// `send_file` to the WebUI without a master Node, through the Session tool executor over the
/// PostgreSQL Agent store and an executable Provider Node: a copy in the receiving Agent's store
/// under `.temp/sent-files/webui/`, named by a version-2 receipt.
/// </summary>
[Trait("Backend", "postgres")]
public sealed class HostedWebUiFileDeliveryTests
{
    private const string Node = "fixture/target";
    private const string SentFiles = ".temp/sent-files/webui";

    internal static readonly byte[] Png = Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    );

    private static async Task<JsonObject> Call(StoreFixture f, string name, JsonObject args)
    {
        var result = await f.Call(name, args);
        Assert.True(result.FailureMessage() is null, result.ToJsonString());
        return result;
    }

    private static async Task<StoreFixture> CreateAsync()
    {
        var f = await StoreFixture.Create(store: true);
        f.Manager.RegisterWebUiFileDelivery((_, _, _) => { });
        f.Manager.AttachWebUi(f.Inner.Owner.Id, f.Inner.Owner);
        await Call(f, "ctl", new() { ["command"] = $"node select {Node}" });
        return f;
    }

    private static async Task WriteNodeFileAsync(StoreFixture f, string name, byte[] bytes)
    {
        await f.Store.WriteAsync("main", "staging/" + name, bytes, null, default);
        await Call(
            f,
            "copy_between_nodes",
            new()
            {
                ["sourceNode"] = "@agent",
                ["sourcePath"] = "staging/" + name,
                ["targetNode"] = Node,
                ["targetPath"] = name,
            }
        );
    }

    private static IReadOnlyList<AgentFileEntry> Sent(StoreFixture f, string agent = "main") =>
        f.Store.List(agent, SentFiles);

    private static string StagingRoot(StoreFixture f) =>
        Path.Combine(f.Manager.DataRoot, ".temp", "file-delivery");

    [Fact]
    public async Task A_Node_file_reaches_the_WebUI_as_an_Agent_store_copy_with_a_version_2_receipt()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await CreateAsync();
        var report = "%PDF-1.4 fixture report\n"u8.ToArray();
        await WriteNodeFileAsync(f, "report.pdf", report);
        await WriteNodeFileAsync(f, "chart.png", Png);

        var sent = await Call(f, "send_file", new() { ["filePath"] = "report.pdf", ["caption"] = "Q3" });
        var target = "webui:" + f.Inner.Owner.Id;
        Assert.Equal(target, (string?)Assert.Single(sent["delivered"]!.AsArray()));
        Assert.Null(sent["fullPath"]);
        var receipt = sent["fileDelivery"]!.AsObject();
        var location = receipt["location"]!.AsObject();
        var path = (string)location["path"]!;
        Assert.StartsWith(SentFiles + "/", path);
        Assert.EndsWith(".pdf", path);
        Assert.Equal(
            new JsonObject
            {
                ["version"] = 2,
                ["deliveryId"] = receipt["deliveryId"]!.DeepClone(),
                ["targetKind"] = "session",
                ["targetId"] = f.Inner.Owner.Id,
                ["fileName"] = "report.pdf",
                // The type the Node reports, as for a version-1 receipt.
                ["mimeType"] = "application/octet-stream",
                ["sizeBytes"] = report.Length,
                ["location"] = new JsonObject
                {
                    ["kind"] = "agent",
                    ["agent"] = "main",
                    ["path"] = path,
                },
                ["sourceNodeId"] = Node,
            }.ToJsonString(),
            receipt.ToJsonString()
        );
        Assert.Equal(report, (await f.Store.ReadAsync("main", path, default)).Bytes);
        Assert.Empty(Directory.EnumerateFileSystemEntries(StagingRoot(f)));

        // A ToolScript subcall returns the same receipt structure.
        var scripted = await Call(
            f,
            "run_script",
            new() { ["code"] = "return call_tool('builtin:send_file', {'filePath': 'chart.png'})" }
        );
        var image = scripted["result"]!["fileDelivery"]!.AsObject();
        Assert.Equal(2, (int)image["version"]!);
        Assert.Equal("image/png", (string?)image["mimeType"]);
        var imagePath = (string)image["location"]!["path"]!;
        Assert.Equal(Png, (await f.Store.ReadAsync("main", imagePath, default)).Bytes);
        Assert.Equal(2, Sent(f).Count);

        // The copy is the Agent's own file: `@agent` reads it, and deletes it (no expiry).
        var read = await Call(
            f,
            "ctl",
            new()
            {
                ["command"] = "tool call node:@agent/read --args @a",
                ["values"] = new JsonObject { ["a"] = new JsonObject { ["filePath"] = path } },
            }
        );
        Assert.Contains("fixture report", read.ToJsonString());
        await Call(
            f,
            "ctl",
            new()
            {
                ["command"] = "tool call node:@agent/edit --args @a",
                ["values"] = new JsonObject
                {
                    ["a"] = new JsonObject
                    {
                        ["apply_patch"] = $"*** Begin Patch\n*** Delete File: {path}\n*** End Patch",
                    },
                },
            }
        );
        Assert.Null(f.Store.Stat("main", path));
        Assert.Single(Sent(f));
    }

    [Fact]
    public async Task One_copy_serves_the_WebUI_while_external_channels_keep_transient_staging()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await CreateAsync();
        await WriteNodeFileAsync(f, "chart.png", Png);
        string? staged = null;
        f.Manager.ChannelRegistry.Register(
            "fixture",
            new RegisteredChannel(
                "fixture",
                (_, _, _, _) => Task.CompletedTask,
                SendFile: async (_, file, _, ct) =>
                {
                    staged = file.Path;
                    Assert.Equal(Png, await File.ReadAllBytesAsync(staged, ct));
                }
            )
        );
        f.Manager.AttachChannel("fixture:room", f.Inner.Owner);
        var sent = await Call(f, "send_file", new() { ["filePath"] = "chart.png" });
        Assert.Equal(2, sent["delivered"]!.AsArray().Count);
        var path = (string)sent["fileDelivery"]!["location"]!["path"]!;
        Assert.Equal(Png, (await f.Store.ReadAsync("main", path, default)).Bytes);
        Assert.Single(Sent(f));
        Assert.NotNull(staged);
        Assert.False(File.Exists(staged));
        Assert.Empty(Directory.EnumerateFileSystemEntries(StagingRoot(f)));

        // A direct external send stores nothing and returns no receipt.
        var direct = await Call(
            f,
            "send_file",
            new() { ["filePath"] = "chart.png", ["channelTargetId"] = "fixture:room" }
        );
        Assert.Null(direct["fileDelivery"]);
        Assert.Single(Sent(f));
    }

    [Fact]
    public async Task The_copy_goes_to_the_receiving_Agent_and_counts_toward_its_store_limits()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await CreateAsync();
        var bytes = new byte[4096];
        Random.Shared.NextBytes(bytes);
        await WriteNodeFileAsync(f, "data.bin", bytes);

        // Another Agent's Session receives it in that Agent's store.
        await f.Manager.CreateAgentAsync("reader", createMainSession: false, creator: f.Inner.Owner);
        var recipient = await f.Manager.CreateNamedAsync("reader", "inbox", null, null);
        f.Manager.AttachWebUi(recipient.Id, recipient);
        var sent = await Call(f, "send_file", new() { ["filePath"] = "data.bin", ["sessionId"] = recipient.Id });
        var receipt = sent["fileDelivery"]!.AsObject();
        Assert.Equal(recipient.Id, (string?)receipt["targetId"]);
        Assert.Equal("reader", (string?)receipt["location"]!["agent"]);
        Assert.Single(Sent(f, "reader"));
        Assert.Empty(Sent(f));

        // The per-file allowance is the smaller of the upload and store limits.
        f.Postgres!.AgentStoreLimits = () => AgentStoreLimits.Default with { FileBytes = 1024 };
        var large = await f.Call("send_file", new() { ["filePath"] = "data.bin" });
        Assert.Contains(
            $"webui:{f.Inner.Owner.Id}` (The file is larger than the 1 KiB limit for files delivered to the WebUI.)",
            large.FailureMessage()
        );
        // The total and entry quotas refuse the copy as the store does; nothing is kept.
        f.Postgres.AgentStoreLimits = () => AgentStoreLimits.Default with { TotalBytes = 1 };
        var full = await f.Call("send_file", new() { ["filePath"] = "data.bin" });
        Assert.Contains("Delivered: 0", full.FailureMessage());
        Assert.Contains("limit", full.FailureMessage());
        var direct = await f.Call(
            "send_file",
            new() { ["filePath"] = "data.bin", ["channelTargetId"] = "webui:" + f.Inner.Owner.Id }
        );
        Assert.NotNull(direct.FailureMessage());
        Assert.Empty(Sent(f));
        Assert.Empty(Directory.EnumerateFileSystemEntries(StagingRoot(f)));
    }
}
