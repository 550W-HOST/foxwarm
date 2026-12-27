using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Each Provider request is one adapter process, so these pin how many a tool call makes: one
// Node discovery per call, and file tools that ask each filesystem question once.
public sealed partial class ProviderFileConsumerTests
{
    private static string Operation(JsonObject request) =>
        request["operation"]!.GetValue<string>() == "filesystem"
            ? "fs:" + request["request"]!["operation"]!.GetValue<string>()
            : request["operation"]!.GetValue<string>();

    // Requests of one step. A cold step starts without a cached inventory.
    private static async Task<(JsonObject Response, string[] Requests)> Counted(
        Fixture f,
        Func<Task<JsonObject>> call,
        bool cold = true
    )
    {
        if (cold)
            f.Manager.NodeProviders.ForgetInventories();
        var before = File.Exists(Path.Combine(f.Target, "calls.jsonl"))
            ? (await f.Requests()).Length
            : 0;
        var response = await call();
        return (response, (await f.Requests()).Skip(before).Select(Operation).ToArray());
    }

    [Fact]
    public async Task ToolScript_replaces_a_span_on_the_selected_Provider_Node()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        await f.Seed("file", "a\r\nremove\r\nb"u8.ToArray());
        var script = await f.Call("run_script", new()
        {
            ["code"] = "return call_tool('edit', {'filePath':'file', 'oldText':'a', 'oldTextEnd':'b', 'newText':'updated'})",
        });
        Success(script);
        Assert.Contains("1–3 (3 lines)", script["result"]!["output"]!.GetValue<string>());
        Assert.Equal("updated", await File.ReadAllTextAsync(f.FilePath("file")));
    }

    [Fact]
    public async Task Provider_file_tools_discover_the_Node_once_and_ask_each_filesystem_question_once()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        await f.Seed(
            "notes.txt",
            Encoding.UTF8.GetBytes(
                string.Join('\n', Enumerable.Range(1, 50).Select(i => "line " + i))
            )
        );
        await f.Seed("dir/a.txt", "a"u8.ToArray());
        byte[] png = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48];
        await f.Seed("pic.png", png);

        var (read, requests) = await Counted(
            f,
            () => f.Call("read", new() { ["filePath"] = "notes.txt", ["endLine"] = 3 })
        );
        Assert.Equal(["list", "fs:stat", "fs:read"], requests);
        Assert.StartsWith("line 1\nline 2\nline 3", read["output"]!.GetValue<string>());

        (read, requests) = await Counted(f, () => f.Call("read", new() { ["filePath"] = "dir" }));
        Assert.Equal(["list", "fs:stat", "fs:readdir"], requests);
        Assert.Contains("a.txt", read["output"]!.GetValue<string>());

        (read, requests) = await Counted(
            f,
            () => f.Call("read", new() { ["filePath"] = "pic.png" })
        );
        Assert.Equal(["list", "fs:stat", "fs:read"], requests);
        Assert.Equal(Convert.ToBase64String(png), read["inlineData"]!["data"]!.GetValue<string>());

        var (write, writes) = await Counted(
            f,
            () => f.Call("write", new() { ["filePath"] = "new.txt", ["content"] = "x" })
        );
        Success(write);
        Assert.Equal(["list", "fs:write"], writes);
        (write, writes) = await Counted(
            f,
            () =>
                f.Call(
                    "write",
                    new()
                    {
                        ["filePath"] = "deep/new.txt",
                        ["content"] = "x",
                        ["createDirs"] = true,
                    }
                )
        );
        Success(write);
        Assert.Equal(["list", "fs:parent", "fs:mkdir", "fs:write"], writes);

        await f.Seed("e.txt", "alpha beta"u8.ToArray());
        var (edit, edits) = await Counted(
            f,
            () =>
                f.Call(
                    "edit",
                    new()
                    {
                        ["filePath"] = "e.txt",
                        ["oldText"] = "alpha",
                        ["newText"] = "gamma",
                    }
                )
        );
        Success(edit);
        Assert.Equal(["list", "fs:read", "fs:write"], edits);
        (edit, edits) = await Counted(
            f,
            () =>
                f.Call(
                    "edit",
                    new()
                    {
                        ["filePath"] = "e.txt",
                        ["edits"] = new JsonArray(
                            new JsonObject { ["oldText"] = "gamma", ["newText"] = "alpha" },
                            new JsonObject { ["oldText"] = "beta", ["newText"] = "delta" }
                        ),
                    }
                )
        );
        Success(edit);
        Assert.Equal(["list", "fs:read", "fs:write"], edits);
        Assert.Equal("alpha delta", await File.ReadAllTextAsync(f.FilePath("e.txt")));

        await f.Seed("gone.txt", "x"u8.ToArray());
        (edit, edits) = await Counted(
            f,
            () =>
                f.Call(
                    "edit",
                    new()
                    {
                        ["apply_patch"] =
                            "*** Begin Patch\n*** Update File: e.txt\n@@\n-alpha delta\n+patched\n*** Add File: added.txt\n+hello\n*** Delete File: gone.txt\n*** End Patch",
                    }
                )
        );
        Success(edit);
        Assert.Equal(
            [
                "list",
                "fs:read",
                "fs:write",
                "fs:stat",
                "fs:parent",
                "fs:mkdir",
                "fs:write",
                "fs:stat",
                "fs:remove",
            ],
            edits
        );
        Assert.Equal("patched", await File.ReadAllTextAsync(f.FilePath("e.txt")));
        Assert.Equal("hello", await File.ReadAllTextAsync(f.FilePath("added.txt")));
        Assert.False(File.Exists(f.FilePath("gone.txt")));
    }

    [Fact]
    public async Task Provider_tool_calls_share_one_discovery_per_call_and_never_across_calls()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        await f.Seed("notes.txt", "one\ntwo\n"u8.ToArray());

        // Each ToolScript subcall is its own call; both are served by one recent inventory.
        var (script, requests) = await Counted(
            f,
            () =>
                f.Call(
                    "run_script",
                    new()
                    {
                        ["code"] =
                            "call_tool('read', {'filePath': 'notes.txt'})\nreturn call_tool('exec', {'command': 'true'})",
                    }
                )
        );
        Success(script);
        Assert.Equal(1, requests.Count(value => value == "list"));
        Assert.Equal("list", requests[0]);

        // A prepared direct exec reuses its preparation's discovery when it starts at once.
        var call = new JsonObject
        {
            ["id"] = "prepared",
            ["name"] = "exec",
            ["args"] = new JsonObject { ["command"] = "true" },
        };
        var (exec, execs) = await Counted(
            f,
            async () =>
            {
                using var segment = f.Tools.UseBatchPlacement(f.Tools.CapturePlacement());
                var prepared = await f.Tools.PrepareBatchCallAsync(call, default);
                Assert.Null(prepared?.Response);
                return (
                    await f.Tools.ExecuteAttributedAsync(call, default, 0, 1, approved: prepared)
                ).Response!.AsObject();
            }
        );
        Success(exec);
        Assert.Equal(1, execs.Count(value => value == "list"));
        Assert.Equal(["list", "exec-start"], execs[..2]);

        // Within a call, a wait (an approval) makes the next step list again; other calls
        // within a few seconds reuse the inventory.
        var providers = f.Manager.NodeProviders;
        string[] lists;
        using (NodeProviderRegistry.EnterToolCall(new ToolCallResolution()))
        {
            (_, lists) = await Counted(
                f,
                async () =>
                {
                    await providers.RefreshForToolCallAsync(f.Node, default);
                    _ = await providers.FileOperationsAsync(f.Node, true, null, default);
                    return new JsonObject();
                }
            );
            Assert.Equal(["list"], lists);
            NodeProviderRegistry.ForgetToolCallResolution();
            (_, lists) = await Counted(
                f,
                async () =>
                {
                    _ = await providers.FileOperationsAsync(f.Node, true, null, default);
                    _ = await providers.FileOperationsAsync(f.Node, false, null, default);
                    return new JsonObject();
                },
                cold: false
            );
            Assert.Equal(["list"], lists);
        }
        (_, lists) = await Counted(
            f,
            async () =>
            {
                _ = await providers.FileOperationsAsync(f.Node, false, null, default);
                _ = await providers.FileOperationsAsync(f.Node, false, null, default);
                return new JsonObject();
            },
            cold: false
        );
        Assert.Empty(lists);

        // Once the inventory is dropped, the next call sees a capability change and an
        // unavailable Provider.
        await File.WriteAllTextAsync(Path.Combine(f.Target, "target-readonly"), "");
        var (write, writes) = await Counted(
            f,
            () => f.Call("write", new() { ["filePath"] = "late.txt", ["content"] = "x" })
        );
        Assert.NotNull(write["error"]);
        Assert.Equal(["list"], writes);
        Assert.False(File.Exists(f.FilePath("late.txt")));
        File.Delete(Path.Combine(f.Target, "target-readonly"));
        await File.WriteAllTextAsync(Path.Combine(f.Target, "list-unavailable"), "");
        var (read, reads) = await Counted(
            f,
            () => f.Call("read", new() { ["filePath"] = "notes.txt" })
        );
        Assert.NotNull(read["error"]);
        Assert.Equal(["list"], reads);
        File.Delete(Path.Combine(f.Target, "list-unavailable"));
        (read, reads) = await Counted(
            f,
            () => f.Call("read", new() { ["filePath"] = "notes.txt" })
        );
        Success(read);
        Assert.Equal(["list", "fs:stat", "fs:read"], reads);
    }

    [Fact]
    public async Task Provider_file_tool_errors_keep_their_text_with_fewer_requests()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        Directory.CreateDirectory(f.FilePath("folder"));
        await f.Seed("empty.txt", []);
        await f.Seed("file.txt", "x"u8.ToArray());
        async Task<string> Failure(string name, JsonObject args)
        {
            var value = await f.Call(name, args);
            return value["error"]?.GetValue<string>() ?? "(no error) " + value.ToJsonString();
        }
        Assert.Equal(
            "Regular file or directory not found.",
            await Failure("read", new() { ["filePath"] = "missing.txt" })
        );
        Assert.Equal(
            "Source path is not a regular file.",
            await Failure(
                "edit",
                new()
                {
                    ["filePath"] = "folder",
                    ["oldText"] = "a",
                    ["newText"] = "b",
                }
            )
        );
        var missing = await Failure(
            "edit",
            new()
            {
                ["filePath"] = "missing.txt",
                ["oldText"] = "a",
                ["newText"] = "b",
            }
        );
        Assert.Contains("No such file or directory", missing);
        Assert.StartsWith(
            "Parent directory does not exist: opaque://root/absent. write does not create parent directories by default.",
            await Failure("write", new() { ["filePath"] = "absent/new.txt", ["content"] = "x" })
        );
        Assert.Equal(
            "Parent path is not a directory: opaque://root/file.txt.",
            await Failure("write", new() { ["filePath"] = "file.txt/new.txt", ["content"] = "x" })
        );
        Assert.StartsWith(
            "File already exists: file.txt. Use overwrite=true",
            await Failure("write", new() { ["filePath"] = "file.txt", ["content"] = "y" })
        );
        Assert.StartsWith(
            "Cannot add file that already exists: folder",
            await Failure(
                "edit",
                new()
                {
                    ["apply_patch"] = "*** Begin Patch\n*** Add File: folder\n+x\n*** End Patch",
                }
            )
        );
        // An empty file is confirmed by its stat before it is edited as empty.
        var (empty, requests) = await Counted(
            f,
            () =>
                f.Call(
                    "edit",
                    new()
                    {
                        ["apply_patch"] =
                            "*** Begin Patch\n*** Update File: empty.txt\n@@\n+first\n*** End Patch",
                    }
                )
        );
        Success(empty);
        Assert.Equal(["list", "fs:read", "fs:stat", "fs:write"], requests);
        Assert.Equal("first", (await File.ReadAllTextAsync(f.FilePath("empty.txt"))).TrimEnd());
    }

    [Fact]
    public async Task Provider_read_serves_ranges_from_its_first_read_and_reads_large_files_in_parts()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        var large = string.Join('\n', Enumerable.Range(1, 200_000).Select(i => "row " + i));
        await f.Seed("large.txt", Encoding.UTF8.GetBytes(large));
        var (read, requests) = await Counted(
            f,
            () => f.Call("read", new() { ["filePath"] = "large.txt" })
        );
        var output = read["output"]!.GetValue<string>();
        Assert.Contains("row 1\n", output);
        Assert.Contains("row 200000", output);
        Assert.Equal(["list", "fs:stat", "fs:read", "fs:read"], requests);
        var reads = (await f.Requests()).Where(value => Operation(value) == "fs:read").ToArray();
        Assert.Equal(64 * 1024 + 1, reads[^2]["request"]!["count"]!.GetValue<int>());

        (read, requests) = await Counted(
            f,
            () =>
                f.Call(
                    "read",
                    new()
                    {
                        ["filePath"] = "large.txt",
                        ["startLine"] = 150_000,
                        ["endLine"] = 150_001,
                    }
                )
        );
        Assert.StartsWith("row 150000\nrow 150001", read["output"]!.GetValue<string>());
        // The first part is the read's own 64 KiB; the rest of the 2.3 MiB comes 1 MiB at a time.
        Assert.Equal(["list", "fs:stat", "fs:read", "fs:read", "fs:read"], requests);
    }

    [Fact]
    public async Task Provider_read_of_an_audio_file_returns_the_clip()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        var clip = AudioClipTests.Wav(0.5);
        await f.Seed("memo.wav", clip);
        var (read, requests) = await Counted(
            f,
            () => f.Call("read", new() { ["filePath"] = "memo.wav" })
        );
        Assert.StartsWith("[Audio loaded: ", read["output"]!.GetValue<string>());
        Assert.Equal(Convert.ToBase64String(clip), read["inlineData"]!["data"]!.GetValue<string>());
        Assert.Equal("audio/wav", read["inlineData"]!["mimeType"]!.GetValue<string>());
        // A small clip is answered from the stat and the first read.
        Assert.Equal(["list", "fs:stat", "fs:read"], requests);
    }
}
