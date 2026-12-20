using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;
using static Foxwarm.Tests.ActivityIndexTests;

namespace Foxwarm.Tests;

// The Session panel's Files: the files a Session or its subtree changed or sent, aggregated from
// the derived activity index, and the index version that records them.
public sealed class ActivityFilesTests
{
    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    private static string? Text(JsonNode? value) => SessionWait.Text(value);

    private static JsonObject[] Group(JsonObject files, string name) =>
        files[name]!["items"]!.AsArray().OfType<JsonObject>().ToArray();

    private static async Task TurnAsync(
        SessionManager manager,
        SessionOwner owner,
        ToolRegistry registry,
        string work,
        params JsonObject[][] turns
    )
    {
        var tools = new SessionToolExecutor(new WorkspaceTools(work), owner, manager, registry);
        var host = new LocalSessionTurnHost(
            owner.Entry,
            owner.Registry.Store,
            new ScriptedChat(turns),
            tools
        );
        Assert.True(await host.TryClaimBusyAsync());
        await host.ChatAsync("turn");
        await host.ReleaseBusyAsync();
    }

    [Fact]
    public async Task Files_lists_changed_memory_files_per_session_or_subtree()
    {
        if (!LocalExecManager.IsSupported || OperatingSystem.IsWindows())
            return;
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        Directory.CreateDirectory(Path.Combine(data, "state"));
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "tool-authorization.yaml"),
            "version: 1\ndefaultAction: allow\nrules:\n"
                + "- id: no-secret\n  action: deny\n  match:\n    tool: {source: node, name: write}\n    args: {filePath: secret.txt}\n"
        );
        await using var manager = new SessionManager(data, work, Options, HostModels.ForTest(Options));
        await manager.LoadAsync();
        await using var mcp = new Foxwarm.McpClient(Foxwarm.Net.EgressPolicy.Unguarded, data);
        var definitions = LocalExecManager.Definitions();
        foreach (var definition in ToolScriptToolDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in WorkspaceTools.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in MainLocalToolDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        foreach (var definition in FileDeliveryDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        var registry = SessionToolExecutor.CreateRegistry(definitions, mcp, _ => work);
        var root = await manager.CreateNamedAsync("main", "files-root", null, null);
        root.Registry.TriggerOverride = _ => Task.CompletedTask;
        // send_file needs somewhere to deliver.
        manager.AttachWebUi(root.Id, root);
        manager.RegisterWebUiFileDelivery((_, _, _) => { });
        var child = await manager.CreateNamedAsync(
            "main",
            "files-child",
            null,
            null,
            parentSessionId: root.Id
        );
        child.Registry.TriggerOverride = _ => Task.CompletedTask;
        var patch =
            "*** Begin Patch\n*** Add File: one.txt\n+1\n*** Add File: two.txt\n+2\n*** End Patch";
        await TurnAsync(
            manager,
            root,
            registry,
            work,
            new[]
            {
                Call("a1", "write", new JsonObject { ["filePath"] = "a.txt", ["content"] = "x" }),
                Call("read", "read", new JsonObject { ["filePath"] = "a.txt" }),
                Call("deny", "write", new JsonObject { ["filePath"] = "secret.txt", ["content"] = "x" }),
                Call("patch", "edit", new JsonObject { ["apply_patch"] = patch }),
                Call(
                    "memory",
                    "write_memory",
                    new JsonObject { ["filePath"] = "notes/plan.md", ["content"] = "plan" }
                ),
                Call(
                    "memory-add",
                    "apply_patch_memory",
                    new JsonObject
                    {
                        ["input"] = "*** Begin Patch\n*** Add File: gone.md\n+x\n*** End Patch",
                    }
                ),
            },
            new[]
            {
                Call(
                    "a2",
                    "edit",
                    new JsonObject
                    {
                        ["filePath"] = "a.txt",
                        ["oldText"] = "x",
                        ["newText"] = "y",
                    }
                ),
                Call(
                    "memory-delete",
                    "apply_patch_memory",
                    new JsonObject
                    {
                        ["input"] = "*** Begin Patch\n*** Delete File: gone.md\n*** End Patch",
                    }
                ),
                Call(
                    "script",
                    "run_script",
                    new JsonObject
                    {
                        ["code"] =
                            "call_tool('write', {'filePath': 'sub/b.txt', 'content': 'b', 'createDirs': True})\n"
                            // The same memory file under its `memory/` alias.
                            + "call_tool('edit_memory', {'filePath': 'memory/notes/plan.md', 'oldText': 'plan', 'newText': 'done'})\n"
                            + "call_tool('builtin:send_file', {'filePath': 'a.txt'})\n"
                            + "call_tool('builtin:copy_between_nodes', {'sourceNode': 'master', 'sourcePath': 'a.txt', 'targetNode': 'master', 'targetPath': 'copied.txt'})\n"
                            + "return 1\n",
                    }
                ),
            }
        );
        await TurnAsync(
            manager,
            child,
            registry,
            work,
            new[] { Call("c1", "write", new JsonObject { ["filePath"] = "child.txt", ["content"] = "c" }) }
        );

        var own = manager.Activity.Files([root.Id]);
        var changed = Group(own, "changed");
        string Rel(JsonObject item) => Path.GetRelativePath(work, Text(item["path"])!);
        Assert.Equal(
            new[] { "copied.txt", "sub/b.txt", "a.txt", "two.txt", "one.txt" }.Order(),
            changed.Select(Rel).Order()
        );
        // Newest first (the script's files); a.txt counts its write and its edit; reads and
        // denials are left out. The copy's target comes from the ToolScript subcall's result.
        Assert.Contains(Rel(changed[0]), new[] { "copied.txt", "sub/b.txt" });
        var a = changed.Single(item => Rel(item) == "a.txt");
        Assert.Equal(2, a["edits"]!.GetValue<int>());
        Assert.Equal("master", Text(a["nodeId"]));
        Assert.Equal(root.Id, Text(a["sessionId"]));
        Assert.True(a["lastSeq"]!.GetValue<long>() > 0);
        Assert.DoesNotContain(changed, item => Rel(item) == "secret.txt");
        // The memory file, changed directly and from a ToolScript run under its `memory/`
        // alias, is one file; a patch that deleted a file marks it deleted.
        var memories = Group(own, "memory");
        Assert.Equal(2, memories.Length);
        var gone = memories.Single(item => Text(item["path"]) == "gone.md");
        Assert.True(gone["deleted"]!.GetValue<bool>());
        Assert.Equal(2, gone["edits"]!.GetValue<int>());
        var memory = memories.Single(item => Text(item["path"]) == "notes/plan.md");
        Assert.Null(memory["deleted"]);
        Assert.Equal("main", Text(memory["agent"]));
        Assert.Equal("notes/plan.md", Text(memory["path"]));
        Assert.Equal(2, memory["edits"]!.GetValue<int>());
        Assert.Equal(
            Path.Combine(manager.MemoryDirectory("main"), "notes", "plan.md"),
            Text(memory["fullPath"])
        );
        Assert.True(File.Exists(Text(memory["fullPath"])));
        // send_file inside the script: the file the download serves.
        var sent = Assert.Single(Group(own, "sent"));
        Assert.Equal("a.txt", Text(sent["name"]));
        Assert.Equal(Path.Combine(work, "a.txt"), Text(sent["path"]));
        Assert.NotNull(own["coverage"]);

        // The subtree adds the child's file, attributed to the child.
        var tree = manager.Activity.Files(manager.Activity.TreeSessions(root.Id));
        var fromChild = Group(tree, "changed").Single(item => Rel(item) == "child.txt");
        Assert.Equal(child.Id, Text(fromChild["sessionId"]));
        Assert.Equal(6, tree["changed"]!["total"]!.GetValue<int>());
        // A later page holds each group's files after the offset, in the same order.
        var page = manager.Activity.Files(manager.Activity.TreeSessions(root.Id), 4);
        Assert.Equal(
            Group(tree, "changed").Skip(4).Select(Rel),
            Group(page, "changed").Select(Rel)
        );
        Assert.Equal(6, page["changed"]!["total"]!.GetValue<int>());
        Assert.Empty(Group(page, "sent"));

        // An index of the previous version is rebuilt with what this one records.
        using (
            var connection = new SqliteConnection(
                new SqliteConnectionStringBuilder
                {
                    DataSource = manager.ArchiveDatabase,
                    Pooling = false,
                }.ToString()
            )
        )
        {
            connection.Open();
            using var command = connection.CreateCommand();
            command.CommandText =
                $"UPDATE {ArchiveToolEffects.Table} SET refs=NULL;UPDATE {ArchiveToolEffects.MetadataTable} SET value=2 WHERE key='{ArchiveToolEffects.VersionKey}'";
            command.ExecuteNonQuery();
        }
        Assert.Empty(Group(manager.Activity.Files([root.Id]), "changed"));
        await manager.Activity.BackfillAsync(CancellationToken.None);
        var rebuilt = manager.Activity.Files([root.Id]);
        Assert.Equal(5, Group(rebuilt, "changed").Length);
        Assert.Equal(2, Group(rebuilt, "memory").Length);
        Assert.Single(Group(rebuilt, "sent"));
        Assert.True(rebuilt["coverage"]!["complete"]!.GetValue<bool>());
    }

    private static JsonObject ToolRow(string name, JsonObject response, JsonObject? meta = null) =>
        new()
        {
            ["role"] = "tool",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["tool_use_id"] = "call",
                        ["name"] = name,
                        ["response"] = response,
                        ["__meta"] = meta ?? new JsonObject(),
                    },
                }
            ),
        };

    private static JsonObject Refs(JsonObject tool) =>
        JsonNode
            .Parse(ArchiveToolEffects.FromToolMessage("s", "main", 1, 1000, tool).Single().Refs!)!
            .AsObject();

    [Fact]
    public void Refs_record_sent_exported_and_copied_files_and_whole_paths_only()
    {
        var sent = Refs(
            ToolRow(
                "send_file",
                new JsonObject
                {
                    ["fullPath"] = "/srv/out/report.pdf",
                    ["fileDelivery"] = FileDeliveryArtifact.Create(
                        "session",
                        "s",
                        "report.pdf",
                        10,
                        "/srv/out/report.pdf",
                        "worker"
                    ),
                }
            )
        );
        Assert.Equal("report.pdf", Text(sent["sent"]!["name"]));
        Assert.Equal("/srv/out/report.pdf", Text(sent["sent"]!["path"]));
        Assert.Equal("master", Text(sent["sent"]!["node"]));

        var image = Refs(ToolRow("image_write_to_file", new JsonObject { ["fullPath"] = "/srv/img.png" }));
        Assert.Equal(["/srv/img.png"], image["paths"]!.AsArray().Select(Text));
        var copy = Refs(
            ToolRow(
                "copy_between_nodes",
                new JsonObject { ["fullPath"] = "/srv/copy.bin", ["targetNode"] = "worker" }
            )
        );
        Assert.Equal("worker", Text(copy["node"]));
        // A target the execution could not make absolute, or a Windows drive path.
        var relative = Refs(
            ToolRow(
                "copy_between_nodes",
                new JsonObject { ["fullPath"] = "out/copy.bin", ["targetNode"] = "worker" }
            )
        );
        Assert.Null(relative["paths"]);
        Assert.Equal("out/copy.bin", Text(relative["relativePath"]));
        var windows = Refs(
            ToolRow("image_write_to_file", new JsonObject { ["fullPath"] = "C:\\out\\img.png" })
        );
        Assert.Equal(["C:\\out\\img.png"], windows["paths"]!.AsArray().Select(Text));

        // Up to 50 whole paths; a path too long to keep whole is left out, never cut.
        var many = new JsonArray(
            Enumerable
                .Range(0, 60)
                .Select(i => (JsonNode?)new JsonObject { ["resolved"] = $"/srv/p/{i:D2}.txt" })
                .Prepend(new JsonObject { ["resolved"] = "/srv/" + new string('x', 2000) })
                .ToArray()
        );
        var paths = Refs(
                ToolRow("edit", new JsonObject { ["output"] = "ok" }, new JsonObject { ["resolvedPaths"] = many })
            )["paths"]!
            .AsArray()
            .Select(Text)
            .ToArray();
        Assert.Equal(50, paths.Length);
        Assert.Equal("/srv/p/00.txt", paths[0]);
    }
}
