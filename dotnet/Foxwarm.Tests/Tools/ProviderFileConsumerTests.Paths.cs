using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class ProviderFileConsumerTests
{
    // write and edit on a Provider Node record the target path the Provider resolved, on that
    // Node, as a remote Node's result does; a relative path against an unknown (opaque) default
    // directory, or a `~` path, records none.
    [Fact]
    public async Task Provider_write_and_edit_record_absolute_target_paths_on_their_Node()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        async Task<JsonArray?> Paths(string name, JsonObject args)
        {
            var execution = await f.Tools.ExecuteAttributedAsync(
                new JsonObject
                {
                    ["id"] = Guid.NewGuid().ToString("N"),
                    ["name"] = name,
                    ["args"] = args,
                },
                default
            );
            Success(execution.Response!.AsObject());
            return execution.ResolvedPaths;
        }
        var written = await Paths(
            "write",
            new JsonObject
            {
                ["filePath"] = "/notes/out.txt",
                ["content"] = "one",
                ["createDirs"] = true,
            }
        );
        var path = Assert.Single(written!.OfType<JsonObject>());
        Assert.Equal("/notes/out.txt", path["resolved"]!.GetValue<string>());
        Assert.Equal(f.Node, path["nodeId"]!.GetValue<string>());
        var edited = await Paths(
            "edit",
            new JsonObject
            {
                ["filePath"] = "/notes/out.txt",
                ["oldText"] = "one",
                ["newText"] = "two",
            }
        );
        Assert.Equal(
            "/notes/out.txt",
            Assert.Single(edited!.OfType<JsonObject>())["resolved"]!.GetValue<string>()
        );
        Assert.Null(
            await Paths(
                "write",
                new JsonObject
                {
                    ["filePath"] = "~/home.txt",
                    ["content"] = "x",
                    ["createDirs"] = true,
                }
            )
        );
        Assert.Null(
            await Paths(
                "write",
                new JsonObject
                {
                    ["filePath"] = "relative.txt",
                    ["content"] = "x",
                    ["createDirs"] = true,
                }
            )
        );
    }

    // With no Session cwd (selecting a Node clears it) a relative path resolves in the Node's
    // default directory, which the descriptor names; the request still carries no cwd.
    [Fact]
    public async Task Provider_relative_paths_without_a_Session_cwd_record_the_Node_default_directory()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Directory.CreateDirectory(f.Target);
        await File.WriteAllTextAsync(Path.Combine(f.Target, "default-cwd"), "/home/agent");
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        var execution = await f.Tools.ExecuteAttributedAsync(
            new JsonObject
            {
                ["id"] = "relative-write",
                ["name"] = "write",
                ["args"] = new JsonObject
                {
                    ["filePath"] = "out/../report.txt",
                    ["content"] = "x",
                    ["createDirs"] = true,
                },
            },
            default
        );
        Success(execution.Response!.AsObject());
        Assert.Equal(
            "/home/agent/report.txt",
            Assert.Single(execution.ResolvedPaths!.OfType<JsonObject>())["resolved"]!.GetValue<string>()
        );
        // The fixture keeps the Node's filesystem under fs/.
        Assert.True(File.Exists(Path.Combine(f.Target, "fs", "home", "agent", "report.txt")));
        var write = (await f.Requests()).Last(call => call["operation"]?.GetValue<string>() == "filesystem");
        Assert.Null(write["request"]!["context"]!["cwd"]);
    }

    [Fact]
    public void Node_paths_are_absolute_on_POSIX_and_Windows_and_join_only_onto_a_known_basis()
    {
        Assert.True(NodePathText.IsAbsolute("/srv/a.txt"));
        Assert.True(NodePathText.IsAbsolute("C:\\work\\a.txt"));
        Assert.True(NodePathText.IsAbsolute("d:/work/a.txt"));
        Assert.False(NodePathText.IsAbsolute("work/a.txt"));
        Assert.False(NodePathText.IsAbsolute("C:a.txt"));
        Assert.Equal("/srv/a.txt", NodePathText.Absolute("/srv/a.txt", null));
        Assert.Equal("/work/out.txt", NodePathText.Absolute("/work/sub/../out.txt", null));
        Assert.Equal("/work/out.txt", NodePathText.Absolute("/work//./out.txt", null));
        Assert.Equal("C:\\work\\out.txt", NodePathText.Absolute("C:/work/sub/../out.txt", null));
        Assert.Null(NodePathText.Absolute("~/home.txt", "/work"));
        Assert.Null(NodePathText.Absolute("~", "/work"));
        Assert.Equal("/srv/out/a.txt", NodePathText.Absolute("./out/../out/a.txt", "/srv/"));
        Assert.Equal("C:\\work\\b\\a.txt", NodePathText.Absolute("b/a.txt", "C:\\work"));
        Assert.Null(NodePathText.Absolute("a.txt", null));
        Assert.Null(NodePathText.Absolute("a.txt", "opaque://root"));
    }
}
