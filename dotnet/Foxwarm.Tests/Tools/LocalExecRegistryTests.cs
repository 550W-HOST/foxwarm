using System.Runtime.InteropServices;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class LocalExecRegistryTests
{
    private static string Registry(string root) => Path.Combine(root, "state", "running-exec.json");

    private static JsonObject Record(string root, string id = "exec_source_record_1234") =>
        new()
        {
            ["id"] = id,
            ["pid"] = Environment.ProcessId,
            ["sessionId"] = "main/owned",
            ["agentName"] = "main",
            ["nodeId"] = "master",
            ["command"] = "printf original",
            ["initialCwd"] = root,
            ["logPath"] = Path.Combine(root, "original.log"),
            ["statusPath"] = Path.Combine(root, "original.exit.json"),
            ["cwdPath"] = Path.Combine(root, "original.cwd.txt"),
            ["startedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            ["notifyOnCompletion"] = false,
        };

    private static async Task Seed(string root, params JsonObject[] entries)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Registry(root))!);
        await File.WriteAllTextAsync(
            Registry(root),
            new JsonObject
            {
                ["execs"] = new JsonArray(entries.Cast<JsonNode>().ToArray()),
                ["recentExecIds"] = new JsonArray("quiet-otter"),
            }.ToJsonString()
        );
    }

    [Fact]
    public async Task Source_shaped_native_recovery_keeps_original_paths_and_retries_only_unaccepted_delivery()
    {
        using var temp = new TempDirectory();
        var entry = Record(temp.Path);
        await Seed(temp.Path, entry);
        await File.WriteAllTextAsync(entry["logPath"]!.GetValue<string>(), "  original\n");
        await File.WriteAllTextAsync(
            entry["statusPath"]!.GetValue<string>(),
            "{\"exitCode\":7,\"finishedAt\":\"2026-10-20T12:00:00Z\"}"
        );
        var attempts = 0;
        var accepted = false;
        await using var manager = new LocalExecManager(
            temp.Path,
            _ => temp.Path,
            (owner, id, message) =>
            {
                Assert.Equal("main/owned", owner);
                Assert.Equal("exec_source_record_1234", id);
                ExecReceipt.ExitCode(message, 7);
                Assert.Contains(entry["logPath"]!.GetValue<string>(), message);
                attempts++;
                if (!accepted)
                    throw new IOException("Owned receiver rejects admission.");
                return Task.CompletedTask;
            }
        );
        await Task.WhenAll(
            Enumerable
                .Range(0, 8)
                .Select(_ => manager.RegisterRecordsAsync(owner => owner == "main/owned"))
        );
        var recovered = Assert.Single(manager.Tracked);
        Assert.True(recovered["notifyOnCompletion"]!.GetValue<bool>());
        Assert.True(recovered["recoveredAfterRestart"]!.GetValue<bool>());
        Assert.Equal(
            entry["logPath"]!.GetValue<string>(),
            recovered["logPath"]!.GetValue<string>()
        );
        await manager.ReconcileNowAsync();
        Assert.Single(manager.Tracked);
        accepted = true;
        await manager.ReconcileNowAsync();
        await manager.ReconcileNowAsync();
        Assert.Equal(2, attempts);
        Assert.Empty(manager.Tracked);
        var saved = JsonNode.Parse(await File.ReadAllTextAsync(Registry(temp.Path)))!;
        Assert.Empty(saved["execs"]!.AsArray());
        Assert.Contains(
            "exec_source_record_1234",
            saved["recentExecIds"]!.AsArray().Select(value => value!.GetValue<string>())
        );
        Assert.Equal(
            "  original\n",
            await File.ReadAllTextAsync(entry["logPath"]!.GetValue<string>())
        );
    }

    private static async Task<(LocalExecManager Manager, Func<int> Notified)> RecoveredCompletion(
        string root
    )
    {
        var entry = Record(root);
        await Seed(root, entry);
        await File.WriteAllTextAsync(entry["logPath"]!.GetValue<string>(), "done\n");
        var notified = 0;
        var manager = new LocalExecManager(
            root,
            _ => root,
            (_, _, _) =>
            {
                notified++;
                return Task.CompletedTask;
            }
        );
        await manager.RegisterRecordsAsync(_ => true);
        Assert.Single(manager.Tracked);
        await File.WriteAllTextAsync(
            entry["statusPath"]!.GetValue<string>(),
            "{\"exitCode\":0,\"finishedAt\":\"2026-10-20T12:00:00Z\"}"
        );
        return (manager, () => notified);
    }

    [Fact]
    public async Task A_failed_registry_save_after_delivery_is_written_by_the_next_reconciliation()
    {
        using var temp = new TempDirectory();
        var (manager, notified) = await RecoveredCompletion(temp.Path);
        await using (manager)
        {
            // Owned deterministic stand-in for a registry that cannot be replaced at that moment.
            File.Delete(Registry(temp.Path));
            Directory.CreateDirectory(Registry(temp.Path));
            await manager.ReconcileNowAsync();
            Assert.Equal(1, notified());
            Assert.Empty(manager.Tracked);
            Directory.Delete(Registry(temp.Path));
            await manager.ReconcileNowAsync();
            Assert.Equal(1, notified());
            Assert.Empty(
                JsonNode.Parse(await File.ReadAllTextAsync(Registry(temp.Path)))!["execs"]!.AsArray()
            );
        }
    }

    private static string Echo(string text) =>
        OperatingSystem.IsWindows() ? $"[Console]::Out.Write('{text}')" : $"printf {text}";

    private static async Task<(JsonObject Result, LocalExecManager Manager)> LaunchWhileBlocked(
        string root,
        Func<IDisposable> block
    )
    {
        var manager = new LocalExecManager(root, _ => root, (_, _, _) => Task.CompletedTask);
        using (block())
        {
            var result = await manager.ExecuteAsync(
                "owner",
                new JsonObject { ["command"] = Echo("launched"), ["timeout"] = 20 },
                default
            );
            return (result, manager);
        }
    }

    [Fact]
    public async Task A_registry_save_that_fails_at_launch_does_not_strand_the_command_tracking()
    {
        if (!LocalExecManager.IsSupported)
            return;
        using var temp = new TempDirectory();
        // Owned deterministic stand-in for a registry that cannot be replaced at that moment.
        var (result, manager) = await LaunchWhileBlocked(
            temp.Path,
            () =>
            {
                Directory.CreateDirectory(Registry(temp.Path));
                return new DirectoryRemoval(Registry(temp.Path));
            }
        );
        await using (manager)
        {
            Assert.Contains("launched", result["output"]!.GetValue<string>());
            Assert.Empty(manager.Tracked);
            await manager.ReconcileNowAsync();
            Assert.Empty(
                JsonNode.Parse(await File.ReadAllTextAsync(Registry(temp.Path)))![
                    "execs"
                ]!.AsArray()
            );
        }
    }

    private sealed class DirectoryRemoval(string path) : IDisposable
    {
        public void Dispose() => Directory.Delete(path);
    }

    [DllImport("libc", EntryPoint = "inotify_init1", SetLastError = true)]
    private static extern int InotifyInit(int flags);

    [DllImport("libc", EntryPoint = "inotify_add_watch", SetLastError = true)]
    private static extern int InotifyWatch(int fd, string path, uint mask);

    [DllImport("libc", EntryPoint = "read", SetLastError = true)]
    private static extern long Read(int fd, byte[] bytes, nuint count);

    [DllImport("libc", EntryPoint = "close")]
    private static extern int Close(int fd);
}
