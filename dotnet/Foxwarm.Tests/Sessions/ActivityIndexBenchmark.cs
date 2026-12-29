using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;
using Xunit.Abstractions;

namespace Foxwarm.Tests;

// Opt-in measurement of the activity index on a large synthetic Archive:
// FOXWARM_ACTIVITY_BENCH=<tool rows> [FOXWARM_ACTIVITY_BENCH_SESSIONS=<Sessions, default 200>]
// dotnet test --filter ActivityIndexBenchmark
public sealed class ActivityIndexBenchmark(ITestOutputHelper output)
{
    [Fact]
    public async Task First_start_and_backfill_do_not_stall_archive_writes()
    {
        if (
            !int.TryParse(
                Environment.GetEnvironmentVariable("FOXWARM_ACTIVITY_BENCH"),
                out var toolRows
            )
            || toolRows <= 0
        )
            return;
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        var archive = Path.Combine(data, "state", "archive-store.sqlite");
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        // An ordinary installation first, so the catalog exists before its Archive grows.
        await using (
            var first = new SessionManager(
                data,
                Path.Combine(temp.Path, "work"),
                options,
                HostModels.ForTest(options)
            )
        )
        {
            await first.LoadAsync();
            await first.ShutdownAsync();
        }
        var sessionCount = int.TryParse(
            Environment.GetEnvironmentVariable("FOXWARM_ACTIVITY_BENCH_SESSIONS"),
            out var configured
        )
            ? Math.Max(1, configured)
            : 200;
        var generate = Stopwatch.StartNew();
        Generate(archive, toolRows, sessionCount);
        output.WriteLine(
            $"generated {toolRows} tool rows ({new FileInfo(archive).Length / 1048576} MiB) in {generate.Elapsed.TotalSeconds:F1}s"
        );
        // A database from before the index: no activity tables.
        using (var connection = Open(archive))
        using (var drop = connection.CreateCommand())
        {
            drop.CommandText =
                $"DROP TABLE IF EXISTS {ArchiveToolEffects.Table};DROP TABLE IF EXISTS {ArchiveToolEffects.DirectTable};DROP TABLE IF EXISTS {ArchiveToolEffects.MetadataTable}";
            drop.ExecuteNonQuery();
        }
        var start = Stopwatch.StartNew();
        await using var manager = new SessionManager(
            data,
            Path.Combine(temp.Path, "work"),
            options,
            HostModels.ForTest(options)
        );
        await manager.LoadAsync();
        output.WriteLine($"first start with index schema: {start.ElapsedMilliseconds} ms");

        // Probe writer latency (a minimal Archive write transaction) while the backfill runs.
        var probes = new List<double>();
        using var stop = new CancellationTokenSource();
        var backfillWatch = Stopwatch.StartNew();
        var backfill = manager.Activity.BackfillAsync(CancellationToken.None);
        var probing = Task.Run(async () =>
        {
            while (!stop.IsCancellationRequested)
            {
                var watch = Stopwatch.StartNew();
                var receipt = await SqliteArchiveMessageStore.EnqueueWriteAsync(
                    archive,
                    (_, _) => true
                );
                await receipt.Completion;
                probes.Add(watch.Elapsed.TotalMilliseconds);
                await Task.Delay(20);
            }
        });
        await backfill;
        var backfillSeconds = backfillWatch.Elapsed.TotalSeconds;
        stop.Cancel();
        await probing;
        probes.Sort();
        output.WriteLine(
            $"backfill: {backfillSeconds:F1}s ({toolRows / backfillSeconds:F0} tool rows/s); writer probe n={probes.Count} p50={probes[probes.Count / 2]:F1}ms p99={probes[(int)(probes.Count * 0.99)]:F1}ms max={probes[^1]:F1}ms"
        );
        using (var connection = Open(archive))
        using (var size = connection.CreateCommand())
        {
            size.CommandText = $"SELECT count(*) FROM {ArchiveToolEffects.Table}";
            output.WriteLine($"index rows: {size.ExecuteScalar()}");
            size.CommandText = "SELECT sum(pgsize) FROM dbstat WHERE name LIKE '%tool_effects%'";
            try
            {
                output.WriteLine($"index bytes: {size.ExecuteScalar()}");
            }
            catch (SqliteException)
            {
                output.WriteLine("index bytes: dbstat unavailable");
            }
        }
        foreach (
            var query in new[]
            {
                new ActivityQuery(Kind: "all"),
                new ActivityQuery(),
                new ActivityQuery(Node: "worker-3"),
                new ActivityQuery(Tool: "write", Kind: "all"),
                new ActivityQuery(Outcome: "problems"),
                new ActivityQuery(Text: "needle-7"),
                new ActivityQuery(Sessions: ["s-11"]),
                new ActivityQuery(Sessions: Enumerable.Range(0, 5).Select(i => "s-" + i).ToArray()),
                new ActivityQuery(
                    Sessions: Enumerable.Range(0, 50).Select(i => "s-" + i).ToArray()
                ),
                new ActivityQuery(
                    Sessions: Enumerable.Range(0, 200).Select(i => "s-" + i).ToArray()
                ),
            }
        )
        {
            var watch = Stopwatch.StartNew();
            var page = manager.Activity.Query(query);
            output.WriteLine(
                $"query {query with { Sessions = null }} sessions={query.Sessions?.Count}: {watch.ElapsedMilliseconds} ms, {page["items"]!.AsArray().Count} items"
            );
        }
        // The Session panel's Files: one Session, and a scope of several.
        foreach (
            var scope in new[] { 1, 5, 50 }.Select(count => Math.Min(count, sessionCount)).Distinct()
        )
        {
            var ids = Enumerable.Range(0, scope).Select(i => "s-" + i).ToArray();
            manager.Activity.Files(ids);
            var watch = Stopwatch.StartNew();
            var files = manager.Activity.Files(ids);
            output.WriteLine(
                $"files sessions={scope} (~{toolRows / sessionCount * scope} tool rows): {watch.ElapsedMilliseconds} ms, changed={files["changed"]!["items"]!.AsArray().Count}"
            );
        }
        var coverageWatch = Stopwatch.StartNew();
        Assert.True(manager.Activity.Coverage()["complete"]!.GetValue<bool>());
        output.WriteLine($"coverage: {coverageWatch.ElapsedMilliseconds} ms");
    }

    // The Session panel's Files on a busy installation: a parent with many children.
    // FOXWARM_ACTIVITY_FILES_BENCH=<effect rows, e.g. 300000>
    // dotnet test --filter Session_panel_files
    [Fact]
    public async Task Session_panel_files()
    {
        if (
            !int.TryParse(
                Environment.GetEnvironmentVariable("FOXWARM_ACTIVITY_FILES_BENCH"),
                out var rows
            )
            || rows <= 0
        )
            return;
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        var archive = Path.Combine(data, "state", "archive-store.sqlite");
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(
            data,
            Path.Combine(temp.Path, "work"),
            options,
            HostModels.ForTest(options)
        );
        await manager.LoadAsync();
        const int Children = 300;
        var root = await manager.CreateNamedAsync("main", "panel-root", null, null);
        var ids = new List<string> { root.Id };
        for (var child = 0; child < Children; child++)
            ids.Add(
                (await manager.CreateNamedAsync("main", "panel-child-" + child, null, null, parentSessionId: root.Id)).Id
            );
        var alone = (await manager.CreateNamedAsync("main", "panel-solo", null, null)).Id;
        InsertEffects(archive, rows, ids, alone);
        using (var connection = Open(archive))
        {
            foreach (var group in ArchiveToolEffects.FileGroups)
                Run(connection, $"DROP INDEX IF EXISTS {group.Index}");
            Run(connection, "PRAGMA wal_checkpoint(TRUNCATE)");
        }
        output.WriteLine($"{rows} rows, archive {new FileInfo(archive).Length / 1048576} MiB");
        // The upgrade: indexes built after start, beside a writer.
        DropCache(archive);
        var probes = new List<double>();
        using var stop = new CancellationTokenSource();
        var build = Stopwatch.StartNew();
        var building = manager.Activity.BackfillAsync(CancellationToken.None);
        var probing = Task.Run(async () =>
        {
            while (!stop.IsCancellationRequested)
            {
                var watch = Stopwatch.StartNew();
                await (await SqliteArchiveMessageStore.EnqueueWriteAsync(archive, (_, _) => true)).Completion;
                probes.Add(watch.Elapsed.TotalMilliseconds);
                await Task.Delay(5);
            }
        });
        await building;
        output.WriteLine($"index build, cold: {build.ElapsedMilliseconds} ms");
        stop.Cancel();
        await probing;
        output.WriteLine($"longest write wait meanwhile: {probes.Max():F0} ms");
        using (var connection = Open(archive))
        {
            Run(connection, "PRAGMA wal_checkpoint(TRUNCATE)");
            output.WriteLine($"archive with indexes {new FileInfo(archive).Length / 1048576} MiB");
        }
        foreach (var (label, session, tree) in new[] { ("one Session", root.Id, false), ("subtree", root.Id, true), ("long single Session", alone, false) })
        {
            IReadOnlyCollection<string> scope = tree ? manager.Activity.TreeSessions(session) : [session];
            Measure($"{label} ({scope.Count}) before", archive, () => WholeScope(archive, scope));
            Measure($"{label} ({scope.Count}) after", archive, () => manager.Activity.Files(scope));
            Measure($"{label} ({scope.Count}) 45 shown", archive, () => manager.Activity.Files(scope, new Dictionary<string, ActivityIndex.FileRead> { ["changed"] = new(45, 26) }));
        }
        Measure("coverage", archive, () => manager.Activity.Coverage());
    }

    private void Measure(string label, string archive, Action read)
    {
        read();
        var warm = Stopwatch.StartNew();
        read();
        warm.Stop();
        DropCache(archive);
        var (calls, bytes) = ReadIo();
        var cold = Stopwatch.StartNew();
        read();
        cold.Stop();
        var (callsAfter, bytesAfter) = ReadIo();
        output.WriteLine(
            $"{label}: cold {cold.Elapsed.TotalMilliseconds:F1} ms, warm {warm.Elapsed.TotalMilliseconds:F1} ms, "
                + $"{callsAfter - calls} reads, {(bytesAfter - bytes) / 1024} KiB from disk"
        );
    }

    // The read Files made before its indexes: every file row of the scope, through the primary key.
    private static void WholeScope(string archive, IReadOnlyCollection<string> scope)
    {
        using var connection = Open(archive);
        using var command = connection.CreateCommand();
        var tools = ArchiveToolEffects.FileGroups.SelectMany(group => group.Tools).Select(tool => "'" + tool + "'");
        command.CommandText =
            $"SELECT session_id,seq,started_at,tool,node,refs,agent FROM {ArchiveToolEffects.Table} INDEXED BY sqlite_autoindex_{ArchiveToolEffects.Table}_1 "
            + $"WHERE session_id IN (SELECT value FROM json_each($sessions)) AND outcome='ok' AND refs IS NOT NULL AND tool IN ({string.Join(',', tools)})";
        command.Parameters.AddWithValue("$sessions", new JsonArray(scope.Select(id => (JsonNode?)id).ToArray()).ToJsonString());
        using var reader = command.ExecuteReader();
        while (reader.Read())
            JsonNode.Parse(reader.GetString(5));
    }

    private static void Run(SqliteConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    private static (long Calls, long Bytes) ReadIo()
    {
        var values = File.ReadLines("/proc/self/io").Select(line => line.Split(": ")).ToDictionary(pair => pair[0], pair => long.Parse(pair[1]));
        return (values["syscr"], values["read_bytes"]);
    }

    private static void DropCache(string path)
    {
        using var file = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite);
        file.Flush(flushToDisk: true);
        const int DontNeed = 4;
        Assert.Equal(0, posix_fadvise((int)file.SafeFileHandle.DangerousGetHandle(), 0, 0, DontNeed));
    }

    [System.Runtime.InteropServices.DllImport("libc")]
    private static extern int posix_fadvise(int fd, long offset, long length, int advice);

    // A third of the rows in the subtree, a tenth in one long Session, the rest elsewhere; the
    // tool mix is mostly exec and read, one call in six changing a file.
    private static void InsertEffects(string archive, int rows, List<string> tree, string alone)
    {
        var random = new Random(7);
        using var connection = Open(archive);
        using var transaction = connection.BeginTransaction();
        using var insert = connection.CreateCommand();
        insert.Transaction = transaction;
        insert.CommandText =
            $"INSERT INTO {ArchiveToolEffects.Table}(session_id,seq,part,sub,agent,started_at,origin,tool,source,node,outcome,summary,refs) "
            + "VALUES($s,$q,0,0,'main',$t,'model',$tool,'builtin','master','ok',$summary,$refs)";
        SqliteParameter Parameter(string name) => insert.Parameters.Add(name, SqliteType.Text);
        var session = Parameter("$s");
        var seq = Parameter("$q");
        var time = insert.Parameters.Add("$t", SqliteType.Integer);
        var tool = Parameter("$tool");
        var summary = Parameter("$summary");
        var refs = Parameter("$refs");
        var clock = 1_700_000_000_000L;
        for (var index = 0; index < rows; index++)
        {
            var place = random.Next(30);
            session.Value = place < 10 ? tree[random.Next(tree.Count)] : place < 13 ? alone : "other-" + random.Next(1000);
            seq.Value = index + 1;
            time.Value = clock += 1000;
            var pick = random.Next(1000);
            var name = pick < 600 ? "exec" : pick < 800 ? "read" : pick < 850 ? "write" : pick < 960 ? "edit" : pick < 965 ? "edit_memory" : pick < 966 ? "send_file" : "send_to_session";
            tool.Value = name;
            summary.Value = "call " + new string('x', 180);
            var file = "/work/repo/packages/module-" + random.Next(20) + "/src/file-" + random.Next(100) + ".ts";
            refs.Value = name switch
            {
                "write" or "edit" => new JsonObject { ["paths"] = new JsonArray((JsonNode?)file) }.ToJsonString(),
                "edit_memory" => new JsonObject { ["memory"] = new JsonObject { ["agent"] = "main", ["paths"] = new JsonArray((JsonNode?)("notes-" + random.Next(8) + ".md")) } }.ToJsonString(),
                "send_file" => new JsonObject { ["sent"] = new JsonObject { ["name"] = "report.pdf", ["path"] = "/tmp/report-" + random.Next(50) + ".pdf", ["node"] = "master" } }.ToJsonString(),
                "exec" => new JsonObject { ["execId"] = "exec-" + index, ["cwd"] = "/work/repo", ["note"] = new string('y', 200) }.ToJsonString(),
                _ => DBNull.Value.ToString(),
            } is { Length: > 0 } value ? value : DBNull.Value;
            insert.ExecuteNonQuery();
        }
        transaction.Commit();
    }

    private static SqliteConnection Open(string path)
    {
        var connection = new SqliteConnection($"Data Source={path};Pooling=False");
        connection.Open();
        return connection;
    }

    private static void Generate(string path, int toolRows, int sessions)
    {
        SqliteArchiveMessageStore.InitializeDatabase(path);
        using var connection = Open(path);
        using var transaction = connection.BeginTransaction();
        using var insert = connection.CreateCommand();
        insert.Transaction = transaction;
        insert.CommandText =
            "INSERT INTO archive_messages(session_id,agent,seq,timestamp,role,message_json) VALUES($s,'main',$q,$t,$r,$j)";
        var session = insert.Parameters.Add("$s", SqliteType.Text);
        var seq = insert.Parameters.Add("$q", SqliteType.Integer);
        var time = insert.Parameters.Add("$t", SqliteType.Real);
        var role = insert.Parameters.Add("$r", SqliteType.Text);
        var json = insert.Parameters.Add("$j", SqliteType.Text);
        var output = new string('x', 2000);
        var next = new long[sessions];
        var clock = 1_700_000_000_000L;
        void Row(int s, string r, JsonObject message)
        {
            var n = ++next[s];
            clock += 7;
            message["__meta"] = message["__meta"] ?? new JsonObject();
            message["__meta"]!["seq"] = n;
            message["__meta"]!["timestamp"] = clock;
            session.Value = "s-" + s;
            seq.Value = n;
            time.Value = (double)clock;
            role.Value = r;
            json.Value = message.ToJsonString();
            insert.ExecuteNonQuery();
        }
        string[] tools = ["exec", "write", "read", "edit"];
        for (var index = 0; index < toolRows; index++)
        {
            var s = index % sessions;
            // Each Session gets a new input every ten calls.
            if (index / sessions % 10 == 0)
                Row(
                    s,
                    "user",
                    new JsonObject
                    {
                        ["role"] = "user",
                        ["parts"] = new JsonArray(new JsonObject { ["text"] = "please continue" }),
                        ["__meta"] = new JsonObject { ["sender"] = InputSender.Administrator() },
                    }
                );
            // Every Session gets every tool, whatever the Session count.
            var tool = tools[index / sessions % tools.Length];
            var id = "call_" + index;
            var args =
                tool == "exec"
                    ? new JsonObject { ["command"] = "echo needle-" + index % 1000 }
                    : new JsonObject
                    {
                        ["filePath"] = "f" + index % 1000 + ".txt",
                        ["content"] = "c",
                    };
            Row(
                s,
                "model",
                new JsonObject
                {
                    ["role"] = "model",
                    ["parts"] = new JsonArray(
                        new JsonObject
                        {
                            ["functionCall"] = new JsonObject
                            {
                                ["id"] = id,
                                ["name"] = tool,
                                ["args"] = args,
                            },
                        }
                    ),
                }
            );
            Row(
                s,
                "tool",
                new JsonObject
                {
                    ["role"] = "tool",
                    ["parts"] = new JsonArray(
                        new JsonObject
                        {
                            ["functionResponse"] = new JsonObject
                            {
                                ["tool_use_id"] = id,
                                ["name"] = tool,
                                ["response"] =
                                    index / sessions % 50 == 7
                                        ? new JsonObject
                                        {
                                            ["error"] = new JsonObject
                                            {
                                                ["type"] = "tool_error",
                                                ["message"] = "no",
                                            },
                                        }
                                        : new JsonObject { ["output"] = output },
                                ["__meta"] = new JsonObject
                                {
                                    ["target"] = new JsonObject
                                    {
                                        ["source"] = "node",
                                        ["name"] = tool,
                                        ["node"] = "worker-" + index % 10,
                                    },
                                    ["resolvedPaths"] =
                                        tool == "exec"
                                            ? null
                                            : new JsonArray(
                                                new JsonObject
                                                {
                                                    ["raw"] = "f" + index % 1000 + ".txt",
                                                    ["resolved"] =
                                                        "/srv/project/src/f" + index % 1000 + ".txt",
                                                }
                                            ),
                                },
                            },
                        }
                    ),
                }
            );
        }
        transaction.Commit();
    }
}
