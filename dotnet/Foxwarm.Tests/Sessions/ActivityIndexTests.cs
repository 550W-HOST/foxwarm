using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

// The derived activity index of Archive tool rows, its backfill and its direct records.
public sealed class ActivityIndexTests
{
    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    internal sealed class ScriptedChat(params JsonObject[][] turns) : IChatService
    {
        private int index;

        public Task<ChatResult> ChatAsync(
            string id,
            IReadOnlyList<JsonObject> history,
            CancellationToken token
        )
        {
            var current = Interlocked.Increment(ref index) - 1;
            var parts =
                current < turns.Length
                    ? new JsonArray(
                        turns[current]
                            .Select(call =>
                                (JsonNode)new JsonObject { ["functionCall"] = call.DeepClone() }
                            )
                            .ToArray()
                    )
                    : new JsonArray(new JsonObject { ["text"] = "done" });
            return Task.FromResult(
                new ChatResult(new JsonObject { ["role"] = "model", ["parts"] = parts })
            );
        }
    }

    internal static JsonObject Call(string id, string name, JsonObject args) =>
        new()
        {
            ["id"] = id,
            ["name"] = name,
            ["args"] = args,
        };

    internal sealed class Fixture : IAsyncDisposable
    {
        internal required TempDirectory Temp { get; init; }
        internal required string Work { get; init; }
        internal required SessionManager Manager { get; init; }
        internal required SessionOwner Owner { get; init; }
        internal required ToolRegistry Registry { get; init; }
        internal required Foxwarm.McpClient Mcp { get; init; }

        // Queues input the next turn commits before its model request.
        internal Task InputAsync(QueueItem item) =>
            Owner.Registry.Ingress.EnqueueAsync(Owner.Id, item);

        internal static async Task<Fixture> Create()
        {
            var temp = new TempDirectory();
            var data = Path.Combine(temp.Path, "data");
            var work = Path.Combine(temp.Path, "work");
            Directory.CreateDirectory(work);
            Directory.CreateDirectory(Path.Combine(data, "state"));
            await File.WriteAllTextAsync(
                Path.Combine(data, "state", "tool-authorization.yaml"),
                "version: 1\ndefaultAction: allow\nrules:\n"
                    + "- id: no-secret\n  action: deny\n  match:\n    tool: {source: node, name: write}\n    args: {filePath: secret.txt}\n"
            );
            var manager = new SessionManager(data, work, Options, HostModels.ForTest(Options));
            await manager.LoadAsync();
            var owner = await manager.CreateNamedAsync("main", "effects", null, null);
            var mcp = new Foxwarm.McpClient(Foxwarm.Net.EgressPolicy.Unguarded, data);
            var definitions = LocalExecManager.Definitions();
            foreach (var definition in ToolScriptToolDefinitions.Definitions())
                definitions.Add(definition?.DeepClone());
            foreach (var definition in WorkspaceTools.Definitions())
                definitions.Add(definition?.DeepClone());
            var registry = SessionToolExecutor.CreateRegistry(definitions, mcp, _ => work);
            return new Fixture
            {
                Temp = temp,
                Work = work,
                Manager = manager,
                Owner = owner,
                Registry = registry,
                Mcp = mcp,
            };
        }

        internal async Task TurnAsync(params JsonObject[][] turns)
        {
            var tools = new SessionToolExecutor(new WorkspaceTools(Work), Owner, Manager, Registry);
            var host = new LocalSessionTurnHost(
                Owner.Entry,
                Owner.Registry.Store,
                new ScriptedChat(turns),
                tools
            );
            Assert.True(await host.TryClaimBusyAsync());
            var queued = Owner.Entry.WithState(state => state.Queue.ToArray());
            if (queued.Length > 0)
                await host.AppendQueuedInputsAsync(queued);
            await host.ChatAsync("turn");
            await host.ReleaseBusyAsync();
        }

        internal SqliteConnection Open()
        {
            var connection = new SqliteConnection(
                new SqliteConnectionStringBuilder
                {
                    DataSource = Manager.ArchiveDatabase,
                    Pooling = false,
                }.ToString()
            );
            connection.Open();
            return connection;
        }

        internal long Count(string table)
        {
            using var connection = Open();
            using var command = connection.CreateCommand();
            command.CommandText = $"SELECT count(*) FROM {table}";
            return (long)command.ExecuteScalar()!;
        }

        internal void Execute(string sql)
        {
            using var connection = Open();
            using var command = connection.CreateCommand();
            command.CommandText = sql;
            command.ExecuteNonQuery();
        }

        public async ValueTask DisposeAsync()
        {
            await Mcp.DisposeAsync();
            await Manager.ShutdownAsync();
            await Manager.DisposeAsync();
            Temp.Dispose();
        }
    }

    internal static JsonObject[] Items(JsonObject page) =>
        page["items"]!.AsArray().OfType<JsonObject>().ToArray();

    private static string? Text(JsonNode? value) => SessionWait.Text(value);

    private static async Task<Fixture> WithHistory()
    {
        if (!LocalExecManager.IsSupported || OperatingSystem.IsWindows())
            return null!;
        var f = await Fixture.Create();
        f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await f.TurnAsync([
            Call("exec", "exec", new JsonObject { ["command"] = "true" }),
            Call("note", "write", new JsonObject { ["filePath"] = "note.txt", ["content"] = "x" }),
            Call(
                "secret",
                "write",
                new JsonObject { ["filePath"] = "secret.txt", ["content"] = "x" }
            ),
            Call("look", "read", new JsonObject { ["filePath"] = "note.txt" }),
            Call(
                "script",
                "run_script",
                new JsonObject
                {
                    ["code"] =
                        "call_tool('write', {'filePath': 'from-script.txt', 'content': 'y'})\nreturn 1\n",
                }
            ),
        ]);
        return f;
    }

    [Fact]
    public async Task Turn_files_group_by_range_name_new_files_and_skip_what_was_only_read()
    {
        await using var f = await Fixture.Create();
        File.WriteAllText(Path.Combine(f.Work, "guide.md"), "old");
        await f.TurnAsync(
            [
                Call("a", "write", new() { ["filePath"] = "notes.md", ["content"] = "one" }),
                Call("b", "write", new() { ["filePath"] = "guide.md", ["content"] = "new", ["overwrite"] = true }),
            ],
            [
                Call("c", "edit", new() { ["filePath"] = "notes.md", ["oldText"] = "one", ["newText"] = "two" }),
                Call("d", "read", new() { ["filePath"] = "guide.md" }),
                Call("e", "write", new() { ["filePath"] = "guide.md", ["content"] = "refused" }),
            ]
        );
        var tools = f.Owner.Entry.WithState(state => state.History.Snapshot())
            .Where(row => row.Role == "tool").Select(row => row.Sequence!.Value).ToArray();
        var read = f.Manager.Activity.TurnFiles(f.Owner.Id);
        var both = Assert.Single(read([(1, tools[1])]))!;
        Assert.Equal(2, (int)both["count"]!);
        var items = both["items"]!.AsArray().ToDictionary(item => Path.GetFileName((string)item!["path"]!), item => item!.AsObject());
        Assert.True((bool)items["notes.md"]["created"]!);
        Assert.False(items["guide.md"].ContainsKey("created"));
        Assert.Equal("master", (string?)items["guide.md"]["nodeId"]);
        // Each range has its own files, and a range without changes has none.
        var split = read([(1, tools[0]), (tools[0] + 1, tools[1]), (tools[1] + 1, tools[1] + 9)]);
        Assert.Equal([2, 1], split.Take(2).Select(turn => (int)turn!["count"]!));
        Assert.Null(split[2]);
        // Every tool row names the turn it ran in, and the turn is over.
        Assert.Equal([tools[0], tools[0]], f.Owner.Entry.WithState(state => state.History.Snapshot())
            .Where(row => row.Role == "tool").Select(row => ConversationFiles.TurnStart(row.ToJson())!.Value));
        Assert.Null(f.Owner.Entry.TurnStart);
    }

    [Fact]
    public async Task A_sent_file_hides_only_the_same_file_from_what_its_turn_changed()
    {
        await using var f = await Fixture.Create();
        foreach (var folder in new[] { "en", "zh" })
            Directory.CreateDirectory(Path.Combine(f.Work, folder));
        await f.TurnAsync(
            [
                Call("a", "write", new() { ["filePath"] = "en/index.html", ["content"] = "one" }),
                Call("b", "write", new() { ["filePath"] = "zh/index.html", ["content"] = "two" }),
            ]
        );
        var tool = f.Owner.Entry.WithState(state => state.History.Snapshot()).Single(row => row.Role == "tool").Sequence!.Value;
        var paths = (f.Manager.Activity.TurnFiles(f.Owner.Id)([(1, tool)])[0]!["items"]!.AsArray()).Select(item => (string)item!["path"]!).ToArray();
        Assert.Equal(2, paths.Length);
        void Send(long seq, string path) => f.Owner.Archive.WriteMessages([ArchiveMessageRecord.Create(f.Owner.Id, "main", seq, 1000, new JsonObject
        {
            ["role"] = "tool", ["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = 1000 },
            ["parts"] = new JsonArray(new JsonObject { ["functionResponse"] = new JsonObject
            {
                ["name"] = "send_file", ["tool_use_id"] = "s" + seq,
                ["response"] = new JsonObject { ["output"] = "sent", ["fileDelivery"] = new JsonObject { ["fileName"] = "index.html", ["downloadPath"] = path, ["downloadNodeId"] = "master" } },
            } }),
        })]);
        Send(tool + 100, "/elsewhere/index.html");
        Assert.Equal(2, (int)f.Manager.Activity.TurnFiles(f.Owner.Id)([(1, tool + 100)])[0]!["count"]!);
        Send(tool + 101, paths[0]);
        var left = f.Manager.Activity.TurnFiles(f.Owner.Id)([(1, tool + 101)])[0]!;
        Assert.Equal(paths[1], (string?)Assert.Single(left["items"]!.AsArray())!["path"]);

        // A period has the calls started in it, both ends included, and applies the same rule.
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var period = f.Manager.Activity.PeriodFiles([f.Owner.Id], 1000, now);
        Assert.Equal([paths[0], "/elsewhere/index.html"], period["sent"]!.AsArray().Select(file => (string)file!["path"]!));
        var changed = Assert.Single(period["changed"]!.AsArray())!.AsObject();
        Assert.Equal(paths[1], (string?)changed["path"]);
        Assert.True((bool)changed["created"]!);
        Assert.False((bool)period["sentMore"]! || (bool)period["changedMore"]!);
        var early = f.Manager.Activity.PeriodFiles([f.Owner.Id], 1000, 1000);
        Assert.Equal(2, early["sent"]!.AsArray().Count);
        Assert.Empty(early["changed"]!.AsArray());
        var late = f.Manager.Activity.PeriodFiles([f.Owner.Id], 1001, now);
        Assert.Empty(late["sent"]!.AsArray());
        Assert.Equal(2, late["changed"]!.AsArray().Count);
    }

    [Fact]
    public async Task Live_tool_rows_are_indexed_with_target_rules_and_changes_hide_reads()
    {
        await using var f = await WithHistory();
        if (f is null)
            return;
        var all = Items(f.Manager.Activity.Query(new ActivityQuery(Kind: "all")));
        Assert.Equal(6, all.Length);
        var exec = all.Single(row => Text(row["tool"]) == "exec");
        Assert.Equal("node", Text(exec["source"]));
        Assert.Equal("master", Text(exec["node"]));
        Assert.Equal("exec", Text(exec["kind"]));
        Assert.Equal("ok", Text(exec["outcome"]));
        Assert.Equal("effects", Text(exec["sessionId"]));
        Assert.Equal("main", Text(exec["agent"]));
        Assert.Equal("main", Text(exec["currentAgent"]));
        Assert.Equal("true", Text(exec["summary"]));
        Assert.NotNull(exec["refs"]?["execId"]);

        var denied = all.Single(row => Text(row["summary"])?.Contains("secret.txt") == true);
        Assert.Equal("denied", Text(denied["outcome"]));
        Assert.Equal("tool_authorization_denied", Text(denied["errorType"]));
        Assert.Contains(
            denied["rules"]!.AsArray(),
            rule => Text(rule?["id"]) == "no-secret" && Text(rule?["effect"]) == "deny"
        );

        var sub = all.Single(row => Text(row["summary"])?.Contains("from-script.txt") == true);
        Assert.Equal("write", Text(sub["tool"]));
        Assert.Equal("master", Text(sub["node"]));
        Assert.Equal(1, sub["sub"]!.GetValue<long>());
        Assert.Equal("files", Text(sub["kind"]));

        // The default view shows changes: no reads and no script containers.
        var changes = Items(f.Manager.Activity.Query(new ActivityQuery()));
        Assert.DoesNotContain(changes, row => Text(row["kind"]) is "read" or "script");
        Assert.Equal(4, changes.Length);
        Assert.Single(Items(f.Manager.Activity.Query(new ActivityQuery(Outcome: "problems"))));
        Assert.Single(Items(f.Manager.Activity.Query(new ActivityQuery(Kind: "read"))));
        Assert.Equal(
            2,
            Items(f.Manager.Activity.Query(new ActivityQuery(Kind: "all", Text: "note.txt"))).Length
        );

        // Newest-first paging covers every row once.
        var seen = new List<string>();
        long? beforeTime = null;
        string? beforeKey = null;
        while (true)
        {
            var page = f.Manager.Activity.Query(
                new ActivityQuery(
                    Kind: "all",
                    Limit: 2,
                    BeforeTime: beforeTime,
                    BeforeKey: beforeKey
                )
            );
            seen.AddRange(Items(page).Select(row => Text(row["key"])!));
            if (page["hasMore"]!.GetValue<bool>() is false)
                break;
            beforeTime = page["next"]!["beforeTime"]!.GetValue<long>();
            beforeKey = Text(page["next"]!["beforeKey"]);
        }
        Assert.Equal(all.Select(row => Text(row["key"])!), seen);
    }
}
