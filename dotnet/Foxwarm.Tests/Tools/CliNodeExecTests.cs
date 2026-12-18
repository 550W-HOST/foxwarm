using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class CliNodeExecTests
{
    private sealed class OwnedPaths : IDisposable
    {
        private readonly string? previous = Environment.GetEnvironmentVariable("FOXWARM_AGENT_DIR");
        internal readonly TempDirectory Temp = new();
        internal NodePaths Paths { get; }
        internal string Registry => Path.Combine(Temp.Path, ".temp", "exec", "running-exec.json");

        internal OwnedPaths()
        {
            Environment.SetEnvironmentVariable("FOXWARM_AGENT_DIR", Temp.Path);
            Paths = new NodePaths(Temp.Path);
        }

        public void Dispose()
        {
            Environment.SetEnvironmentVariable("FOXWARM_AGENT_DIR", previous);
            Temp.Dispose();
        }
    }

    private static JsonObject Frame(string id = "quiet-otter") =>
        new()
        {
            ["sessionId"] = "main/owned",
            ["backgroundExecId"] = id,
            ["completionCapability"] = "synthetic-test-grant",
            ["args"] = new JsonObject { ["command"] = "printf once", ["timeout"] = 1 },
        };

    private static JsonObject Record(
        OwnedPaths owned,
        string id,
        long startedAt,
        bool notify = true
    ) =>
        new()
        {
            ["id"] = id,
            ["pid"] = Environment.ProcessId,
            ["sessionId"] = "main/owned",
            ["agentName"] = "main",
            ["nodeId"] = "original-node",
            ["command"] = "printf once",
            ["initialCwd"] = owned.Temp.Path,
            ["logPath"] = Path.Combine(owned.Temp.Path, id + ".log"),
            ["statusPath"] = Path.Combine(owned.Temp.Path, id + ".exit.json"),
            ["cwdPath"] = Path.Combine(owned.Temp.Path, id + ".cwd.txt"),
            ["startedAt"] = startedAt,
            ["notifyOnCompletion"] = notify,
            ["completionCapability"] = "synthetic-original-grant",
        };

    private static async Task Seed(OwnedPaths owned, params JsonObject[] records)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(owned.Registry)!);
        await File.WriteAllTextAsync(
            owned.Registry,
            new JsonObject
            {
                ["execs"] = new JsonArray(records.Cast<JsonNode>().ToArray()),
                ["recentExecIds"] = new JsonArray("exec_old_identity_1234"),
            }.ToJsonString()
        );
    }

    [Fact]
    public async Task Launch_receipt_before_registry_failure_remains_started_and_is_never_replayed()
    {
        using var owned = new OwnedPaths();
        var launches = 0;
        var started = 0;
        await using var manager = new NodeExecManager(
            owned.Paths,
            owned.Registry,
            (_, _, _) => Task.CompletedTask
        )
        {
            Launch = start =>
            {
                launches++;
                var paths = start.Environment["FOXWARM_EXEC_PATHS_PATH"]!;
                var log = Path.Combine(owned.Temp.Path, "owned.log");
                File.WriteAllText(
                    paths,
                    new JsonObject
                    {
                        ["logPath"] = log,
                        ["statusPath"] = log + ".exit.json",
                        ["cwdPath"] = log + ".cwd.txt",
                    }.ToJsonString()
                );
                Directory.CreateDirectory(owned.Registry); // Owned deterministic failure of the existing post-launch save window.
                return Environment.ProcessId;
            },
        };
        // Replacing a directory is IOException on Unix and UnauthorizedAccessException on Windows.
        var failure = await Assert.ThrowsAnyAsync<Exception>(() =>
            manager.Start(Frame(), "main", "owned", CancellationToken.None, () => started++)
        );
        Assert.True(failure is IOException or UnauthorizedAccessException, failure.ToString());
        Assert.Equal(1, launches);
        Assert.Equal(1, started);
        Assert.Single(manager.Tracked);
        await Assert.ThrowsAsync<ExecCollisionException>(() =>
            manager.Start(Frame(), "main", "owned", CancellationToken.None, () => started++)
        );
        Assert.Equal(1, launches);
    }

    [Fact]
    public async Task Status_wins_over_Stop_and_recovered_foreground_retains_original_authority()
    {
        using var owned = new OwnedPaths();
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var record = Record(owned, "exec_recovered_foreground_1234", now, false);
        await Seed(owned, record);
        var delivered = 0;
        await using var manager = new NodeExecManager(
            owned.Paths,
            owned.Registry,
            (_, _, _) =>
            {
                delivered++;
                return Task.CompletedTask;
            }
        );
        await manager.Initialize();
        var recovered = Assert.Single(manager.Tracked);
        Assert.True(recovered["notifyOnCompletion"]!.GetValue<bool>());
        Assert.True(recovered["recoveredAfterRestart"]!.GetValue<bool>());
        foreach (
            var field in new[]
            {
                "id",
                "sessionId",
                "nodeId",
                "logPath",
                "statusPath",
                "initialCwd",
                "completionCapability",
            }
        )
            Assert.True(JsonNode.DeepEquals(record[field], recovered[field]), field);
        await File.WriteAllTextAsync(
            record["statusPath"]!.GetValue<string>(),
            new JsonObject
            {
                ["exitCode"] = 7,
                ["finishedAt"] = DateTimeOffset.UtcNow.ToString("O"),
            }.ToJsonString()
        );
        using var stop = new CancellationTokenSource();
        stop.Cancel();
        Assert.Equal(
            7,
            (await manager.Wait(recovered, 1, stop.Token))!["exitCode"]!.GetValue<int>()
        );
        Assert.Equal(0, delivered);
        await Assert.ThrowsAsync<ExecCollisionException>(() =>
            manager.Start(
                Frame("exec_old_identity_1234"),
                "main",
                "owned",
                CancellationToken.None,
                () => { }
            )
        );
    }

    [Fact]
    public async Task Commands_of_another_server_or_Node_stay_recorded_but_are_not_tracked_here()
    {
        using var owned = new OwnedPaths();
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        // Recorded before servers were recorded: tracked when the Node matches.
        var unrecorded = Record(owned, "mine-otter", now);
        var sameServer = Record(owned, "same-otter", now);
        sameServer["server"] = "https://LAB.example/one/";
        var otherServer = Record(owned, "other-otter", now);
        otherServer["server"] = "https://lab.example/One";
        var otherNode = Record(owned, "renamed-otter", now);
        otherNode["nodeId"] = "another-node";
        await Seed(owned, unrecorded, sameServer, otherServer, otherNode);
        var delivered = new List<string>();
        NodeExecManager Manager(string server) =>
            new(owned.Paths, owned.Registry, (entry, _, _) =>
            {
                lock (delivered)
                    delivered.Add(NodeExecManager.Text(entry, "id")!);
                return Task.CompletedTask;
            })
            {
                Server = server,
                CurrentNode = () => "original-node",
            };
        await using (var manager = Manager("https://lab.example/one"))
        {
            await manager.Initialize();
            Assert.Equal(["mine-otter", "same-otter"], manager.Tracked.Select(entry => NodeExecManager.Text(entry, "id")).Order());
        }
        var saved = JsonNode.Parse(await File.ReadAllTextAsync(owned.Registry))!["execs"]!.AsArray();
        Assert.Equal(4, saved.Count);

        // Claimed for its server before another one may use the folder: no longer tracked by
        // a client of another server with a Node of the same name.
        NodeExecManager.ClaimUnowned(owned.Registry, "https://lab.example/one", "original-node");
        await using (var manager = Manager("https://other.example"))
        {
            await manager.Initialize();
            Assert.Empty(manager.Tracked);
        }
        Assert.Empty(delivered);
        var claimed = JsonNode.Parse(await File.ReadAllTextAsync(owned.Registry))!["execs"]!
            .AsArray()
            .Single(entry => entry!["id"]!.ToString() == "mine-otter")!;
        Assert.Equal("https://lab.example/one", claimed["server"]!.ToString());
    }
}
