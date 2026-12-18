using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using static Foxwarm.Tests.Hosted.HostedAgentStoreTests;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class HostedProviderToolTests
{
    private const string Node = "fixture/target";

    private static async Task<JsonObject> Call(StoreFixture f, string name, JsonObject args)
    {
        var result = await f.Call(name, args);
        Assert.True(result.FailureMessage() is null, result.ToJsonString());
        return result;
    }

    [Fact]
    public async Task A_selected_Provider_runs_foreground_scripted_and_background_commands_without_an_Agent_directory()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await StoreFixture.Create(store: true);
        await File.WriteAllTextAsync(Path.Combine(f.Inner.Target, "exec-env"), "");
        await File.WriteAllTextAsync(Path.Combine(f.Inner.Target, "exec-stop"), "");
        await Call(f, "ctl", new() { ["command"] = $"node select {Node}" });
        f.Manager.Models.ConfigurationOwner!.Secrets.Store.Set("build-key", "fixture-value");
        await Call(
            f,
            "exec",
            new()
            {
                ["command"] = "test \"$BUILD_KEY\" = fixture-value && printf available > receipt",
                ["secretEnv"] = new JsonObject { ["BUILD_KEY"] = "build-key" },
            }
        );
        var script = await Call(
            f,
            "run_script",
            new() { ["code"] = "return call_tool('exec', {'command': 'cat receipt'})" }
        );
        Assert.Equal("available", (string?)script["result"]?["content"]);

        var result = await Call(f, "exec", new() { ["command"] = "sleep 30", ["timeout"] = 1 });
        var id = ExecReceipt.Id(ExecReceipt.Header((string)result["output"]!));
        await Call(f, "ctl", new() { ["command"] = $"exec stop {id}" });
        await f.Inner.Owner.Executor.ReconcileNowAsync();
        Assert.Empty(f.Manager.RunningExecs(f.Inner.Owner));
        var completion = Assert.Single(
            f.Inner.Owner.Entry.Snapshot().Queue.SelectMany(item => item.Parts ?? []),
            part => part.ToJsonString().Contains($"[{id}]", StringComparison.Ordinal)
        );
        Assert.Contains("Stopped on request", completion.ToJsonString());
    }

    [Fact]
    public async Task Provider_files_move_between_the_Node_Agent_store_and_channel_without_a_master_download()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await StoreFixture.Create(store: true);
        await Call(f, "ctl", new() { ["command"] = $"node select {Node}" });
        await Call(
            f,
            "write",
            new()
            {
                ["filePath"] = "message.txt",
                ["content"] = "one",
                ["createDirs"] = true,
            }
        );
        await Call(
            f,
            "edit",
            new()
            {
                ["filePath"] = "message.txt",
                ["oldText"] = "one",
                ["newText"] = "two",
            }
        );
        await Call(
            f,
            "copy_between_nodes",
            new()
            {
                ["sourceNode"] = Node,
                ["sourcePath"] = "message.txt",
                ["targetNode"] = "@agent",
                ["targetPath"] = "docs/message.txt",
            }
        );
        Assert.Equal("two", await f.Store.ReadTextAsync("main", "docs/message.txt", default));
        await Call(
            f,
            "copy_between_nodes",
            new()
            {
                ["sourceNode"] = "@agent",
                ["sourcePath"] = "docs/message.txt",
                ["targetNode"] = Node,
                ["targetPath"] = "copied.txt",
            }
        );
        Assert.Contains(
            "two",
            (string?)(await Call(f, "read", new() { ["filePath"] = "copied.txt" }))["output"]
        );

        var bytes = Convert.FromBase64String(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
        );
        var image = await f.Manager.Images.PutAsync(bytes, "image/png", "source");
        await ForkClearLifecycleTests.AppendAsync(
            f.Inner.Owner,
            new JsonObject
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(new JsonObject { ["inlineDataRef"] = image }),
            }
        );
        await Call(
            f,
            "image_write_to_file",
            new() { ["id"] = "source", ["filePath"] = "export.png" }
        );
        string? staged = null;
        f.Manager.ChannelRegistry.Register(
            "fixture",
            new RegisteredChannel(
                "fixture",
                (_, _, _, _) => Task.CompletedTask,
                SendFile: async (_, file, _, ct) =>
                {
                    staged = file.Path;
                    Assert.Equal(bytes, await File.ReadAllBytesAsync(staged, ct));
                }
            )
        );
        var sent = await Call(
            f,
            "send_file",
            new() { ["filePath"] = "export.png", ["channelTargetId"] = "fixture:room" }
        );
        Assert.Equal("fixture:room", (string?)Assert.Single(sent["delivered"]!.AsArray()));
        Assert.Null(sent["fullPath"]);
        Assert.Null(sent["fileDelivery"]);
        Assert.NotNull(staged);
        Assert.False(File.Exists(staged));
        f.Manager.AttachWebUi(f.Inner.Owner.Id, f.Inner.Owner);
        var refused = await f.Call("send_file", new() { ["filePath"] = "export.png" });
        // Without a running WebUI there is no delivery, and nothing is kept for one.
        Assert.Contains("WebUI file delivery is unavailable", refused.FailureMessage());
        Assert.Empty(f.Store.List("main", ".temp/sent-files/webui"));
        var stagingRoot = Path.Combine(f.Manager.DataRoot, ".temp", "file-delivery");
        Assert.Empty(Directory.EnumerateFileSystemEntries(stagingRoot));

        using var stop = new CancellationTokenSource();
        f.Manager.ChannelRegistry.Register(
            "cancel",
            new RegisteredChannel(
                "cancel",
                (_, _, _, _) => Task.CompletedTask,
                SendFile: (_, file, _, token) =>
                {
                    Assert.True(File.Exists(file.Path));
                    stop.Cancel();
                    return Task.FromCanceled(token);
                }
            )
        );
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            f.Manager.SendFileAsync(
                f.Inner.Owner,
                f.Manager.AgentWorkspace("main"),
                new() { ["filePath"] = "export.png", ["channelTargetId"] = "cancel:room" },
                stop.Token
            )
        );
        Assert.Empty(Directory.EnumerateFileSystemEntries(stagingRoot));
    }
}
