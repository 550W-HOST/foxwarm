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

    private static Dictionary<string, ActivityIndex.FileRead> Read(string group, int limit, int needed = 0) =>
        new() { [group] = new(limit, needed) };

    private static bool More(JsonObject files, string name) => files[name]!["more"]!.GetValue<bool>();

    private static object? Execute(SessionManager manager, string sql)
    {
        using var connection = new SqliteConnection(
            new SqliteConnectionStringBuilder
            {
                DataSource = manager.ArchiveDatabase,
                Pooling = false,
            }.ToString()
        );
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }

    [Fact]
    public async Task Files_reads_only_as_far_back_as_the_files_it_returns()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        await using var manager = new SessionManager(data, temp.Path, Options, HostModels.ForTest(Options));
        await manager.LoadAsync();
        // The first Session opens the Archive, with its tables and indexes.
        await manager.CreateNamedAsync("main", "files-bound", null, null);
        var seq = 0;
        void Add(string session, string tool, string path, int times = 1)
        {
            var refs = new JsonObject { ["paths"] = new JsonArray((JsonNode?)path) }.ToJsonString();
            Execute(
                manager,
                $"WITH RECURSIVE n(i) AS (SELECT {seq + 1} UNION ALL SELECT i+1 FROM n WHERE i<{seq + times}) "
                    + $"INSERT INTO {ArchiveToolEffects.Table}(session_id,seq,part,sub,agent,started_at,origin,tool,outcome,refs) "
                    + $"SELECT '{session}',i,0,0,'main',i,'model','{tool}','ok','{refs}' FROM n"
            );
            seq += times;
        }
        // Old history, then six files, spread over two Sessions.
        Add("s1", "write", "/old", 200);
        for (var i = 0; i < 8; i++)
            Add(i % 2 == 0 ? "s1" : "s2", "edit", "/file" + i);
        var rows = new Dictionary<string, int>();
        manager.Activity.FileRowsRead = (group, count) => rows[group] = count;
        var files = manager.Activity.Files(["s1", "s2", "none"]);
        Assert.Equal(["/file7", "/file6", "/file5", "/file4", "/file3"], Group(files, "changed").Select(item => Text(item["path"])));
        Assert.True(More(files, "changed"));
        // Five returned and one to tell that more follow; the empty groups read nothing.
        Assert.Equal(6, rows["changed"]);
        Assert.Equal(0, rows["memory"]);
        Assert.Equal(0, rows["sent"]);

        // One file changed over and over: the read stops at its budget and says more may follow.
        const int Budget = ActivityIndex.DefaultFiles * ActivityIndex.FileRowsPerFile;
        Add("s1", "edit", "/hot", 4 * Budget);
        var capped = manager.Activity.Files(["s1", "s2"]);
        Assert.Equal(["/hot"], Group(capped, "changed").Select(item => Text(item["path"])));
        Assert.True(More(capped, "changed"));
        Assert.Equal(Budget, rows["changed"]);
        // A caller that needs one more file gets it in the same read, or learns there is none.
        var further = manager.Activity.Files(["s1", "s2"], Read("changed", 5, needed: 2));
        Assert.Equal(2, Group(further, "changed").Length);
        Assert.True(More(further, "changed"));
        Assert.Equal(4 * Budget + 1, rows["changed"]);
        var all = manager.Activity.Files(["s1", "s2"], Read("changed", 25, needed: 10));
        Assert.Equal(10, Group(all, "changed").Length);
        Assert.False(More(all, "changed"));

        // The budget filled by exactly the files asked for, with others behind it.
        Add("s1", "edit", "/busy", Budget - 4);
        foreach (var name in new[] { "a", "b", "c", "d" })
            Add("s1", "edit", "/last-" + name);
        var full = manager.Activity.Files(["s1", "s2"]);
        Assert.Equal(5, Group(full, "changed").Length);
        Assert.True(More(full, "changed"));
        Assert.Equal(Budget, rows["changed"]);
        Assert.True(Group(manager.Activity.Files(["s1", "s2"], Read("changed", 25, needed: 6)), "changed").Length > 5);

        // The search for another file is bounded too.
        Add("s1", "edit", "/endless", Budget * ActivityIndex.FileRowsStretch + 10);
        var bounded = manager.Activity.Files(["s1", "s2"], Read("changed", 5, needed: 2));
        Assert.Single(Group(bounded, "changed"));
        Assert.True(More(bounded, "changed"));
        Assert.Equal(Budget * ActivityIndex.FileRowsStretch, rows["changed"]);
    }

    [Fact]
    public async Task A_period_lists_every_file_however_often_one_was_changed()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        await using var manager = new SessionManager(data, temp.Path, Options, HostModels.ForTest(Options));
        await manager.LoadAsync();
        await manager.CreateNamedAsync("main", "files-period", null, null);
        void Add(string session, string tool, int from, int to, string refs) => Execute(manager,
            $"WITH RECURSIVE n(i) AS (SELECT {from} UNION ALL SELECT i+1 FROM n WHERE i<{to}) "
                + $"INSERT INTO {ArchiveToolEffects.Table}(session_id,seq,part,sub,agent,started_at,origin,tool,outcome,refs) "
                + $"SELECT '{session}',i,0,0,'main',i,'model','{tool}','ok',{refs} FROM n");
        Add("s1", "write", 1, 1, "'{\"paths\":[\"/before\"]}'");
        Add("s1", "write", 2, 2, "'{\"paths\":[\"/hot\"],\"created\":true}'");
        Add("s2", "write", 3, 3, "'{\"paths\":[\"/early\"]}'");
        Add("s1", "edit", 4, 25_000, "'{\"paths\":[\"/hot\"]}'");
        Add("s1", "edit", 25_001, 25_001, "'{\"paths\":[\"/after\"]}'");
        var hot = manager.Activity.PeriodFiles(["s1", "s2"], 2, 25_000);
        Assert.Equal(["/hot", "/early"], hot["changed"]!.AsArray().Select(file => (string)file!["path"]!));
        Assert.True((bool)hot["changed"]![0]!["created"]!);
        Assert.False((bool)hot["changedMore"]!);
        // Each kind says for itself that it has more.
        Add("s2", "send_file", 30_001, 30_101, "json_object('sent',json_object('name','f'||i,'path','/sent/'||i,'node','master'))");
        var sent = manager.Activity.PeriodFiles(["s1", "s2"], 2, 40_000);
        Assert.Equal(100, sent["sent"]!.AsArray().Count);
        Assert.Equal("/sent/30101", (string?)sent["sent"]![0]!["path"]);
        Assert.Equal((true, false), ((bool)sent["sentMore"]!, (bool)sent["changedMore"]!));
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
        // Newest first (the script's files); a.txt is one file after its write and edit; reads and
        // denials are left out. The copy's target comes from the ToolScript subcall's result.
        Assert.Contains(Rel(changed[0]), new[] { "copied.txt", "sub/b.txt" });
        var a = changed.Single(item => Rel(item) == "a.txt");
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
        var memory = memories.Single(item => Text(item["path"]) == "notes/plan.md");
        Assert.Null(memory["deleted"]);
        Assert.Equal("main", Text(memory["agent"]));
        Assert.Equal("notes/plan.md", Text(memory["path"]));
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
        var tree = manager.Activity.Files(manager.Activity.TreeSessions(root.Id), Read("changed", 20));
        var fromChild = Group(tree, "changed").Single(item => Rel(item) == "child.txt");
        Assert.Equal(child.Id, Text(fromChild["sessionId"]));
        Assert.Equal(6, Group(tree, "changed").Length);
        Assert.False(More(tree, "changed"));
        // The first read holds five per group and says whether more follow.
        var first = manager.Activity.Files(manager.Activity.TreeSessions(root.Id));
        Assert.Equal(Group(tree, "changed").Take(5).Select(Rel), Group(first, "changed").Select(Rel));
        Assert.True(More(first, "changed"));
        Assert.False(More(first, "memory"));

        // Before an upgraded installation has built the indexes, the primary key answers alike.
        Execute(manager, string.Concat(ArchiveToolEffects.FileGroups.Select(group => $"DROP INDEX {group.Index};")));
        var unindexed = manager.Activity.Files(manager.Activity.TreeSessions(root.Id), Read("changed", 20));
        Assert.Equal(tree.ToJsonString(), unindexed.ToJsonString());
        await manager.Activity.BackfillAsync(CancellationToken.None);
        Assert.Equal(3L, Execute(manager, $"SELECT count(*) FROM sqlite_master WHERE name LIKE 'idx_{ArchiveToolEffects.Table}_files_%'"));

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
