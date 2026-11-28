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

    [Fact]
    public async Task Recovered_record_keeps_the_exec_call_summary_for_listing()
    {
        using var temp = new TempDirectory();
        var described = Record(temp.Path);
        described["summary"] = "Build the release";
        described["notifyOnCompletion"] = true;
        var plain = Record(temp.Path, "exec_source_record_5678");
        plain["notifyOnCompletion"] = true;
        plain["startedAt"] = described["startedAt"]!.GetValue<long>() + 1;
        await Seed(temp.Path, described, plain);
        await using var manager = new LocalExecManager(
            temp.Path,
            _ => temp.Path,
            (_, _, _) => Task.CompletedTask
        );
        await manager.RegisterRecordsAsync(_ => true);
        var running = manager.Running("main/owned");
        Assert.Equal(["Build the release", null], running.Select(exec => exec.Summary));
        var tracked = manager.Tracked.Single(record => record["id"]!.GetValue<string>() == "exec_source_record_1234");
        Assert.Equal("Build the release", tracked["summary"]!.GetValue<string>());
        Assert.False(
            manager.Tracked.Single(record => record["id"]!.GetValue<string>() == "exec_source_record_5678").ContainsKey("summary")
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

    [Fact]
    public async Task A_reader_that_allows_deletion_does_not_block_the_registry_save_on_Windows()
    {
        if (!OperatingSystem.IsWindows())
            return;
        using var temp = new TempDirectory();
        var (manager, notified) = await RecoveredCompletion(temp.Path);
        await using (manager)
        {
            // The sharing an ordinary reader such as Node's fs.readFile uses.
            using (
                new FileStream(
                    Registry(temp.Path),
                    FileMode.Open,
                    FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete
                )
            )
            {
                await manager.ReconcileNowAsync();
                Assert.Equal(1, notified());
                Assert.Empty(manager.Tracked);
                // Written by this reconciliation, while the reader still holds the old file.
                Assert.Empty(
                    JsonNode.Parse(await File.ReadAllTextAsync(Registry(temp.Path)))![
                        "execs"
                    ]!.AsArray()
                );
            }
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

    [Fact]
    public async Task A_registry_reader_at_launch_does_not_strand_the_command_tracking_on_Windows()
    {
        if (!OperatingSystem.IsWindows())
            return;
        using var temp = new TempDirectory();
        await Seed(temp.Path);
        // The sharing an ordinary reader such as Node's fs.readFile uses, held for the whole call.
        var (result, manager) = await LaunchWhileBlocked(
            temp.Path,
            () =>
                new FileStream(
                    Registry(temp.Path),
                    FileMode.Open,
                    FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete
                )
        );
        await using (manager)
        {
            Assert.Contains("launched", result["output"]!.GetValue<string>());
            Assert.Empty(manager.Tracked);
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

    [Fact]
    public async Task A_tracking_save_that_fails_after_Stop_keeps_the_background_receipt_and_delivers_completion()
    {
        if (!LocalExecManager.IsSupported)
            return;
        using var temp = new TempDirectory();
        var release = Path.Combine(temp.Path, "release");
        // The command waits for the test, so Stop always arrives while it is still running.
        var command = OperatingSystem.IsWindows()
            ? "while (-not (Test-Path -LiteralPath '"
                + release.Replace("'", "''", StringComparison.Ordinal)
                + "')) { Start-Sleep -Milliseconds 25 }"
            : "while [ ! -e '"
                + release.Replace("'", "'\\''", StringComparison.Ordinal)
                + "' ]; do sleep 0.025; done";
        var completed = new TaskCompletionSource<string>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        await using var manager = new LocalExecManager(
            temp.Path,
            _ => temp.Path,
            (_, id, _) =>
            {
                completed.TrySetResult(id);
                return Task.CompletedTask;
            }
        );
        using var stop = new CancellationTokenSource();
        var execution = manager.ExecuteAsync(
            "owner",
            new JsonObject { ["command"] = command, ["timeout"] = 30 },
            stop.Token
        );
        using (var launch = new CancellationTokenSource(TimeSpan.FromSeconds(20)))
            while (!(File.Exists(Registry(temp.Path)) && manager.Tracked.Length == 1))
                await Task.Delay(10, launch.Token);
        // Owned deterministic stand-in for a registry that cannot be replaced at that moment.
        File.Delete(Registry(temp.Path));
        Directory.CreateDirectory(Registry(temp.Path));
        stop.Cancel();
        var output = (await execution)["output"]!.GetValue<string>();
        Assert.Contains("Stop", ExecReceipt.Header(output));
        var tracked = Assert.Single(manager.Tracked);
        Assert.True(tracked["notifyOnCompletion"]!.GetValue<bool>());
        Directory.Delete(Registry(temp.Path));
        await File.WriteAllTextAsync(release, "");
        using (var finish = new CancellationTokenSource(TimeSpan.FromSeconds(20)))
            while (!completed.Task.IsCompleted || manager.Tracked.Length != 0)
            {
                await manager.ReconcileNowAsync();
                await Task.Delay(25, finish.Token);
            }
        Assert.Equal(tracked["id"]!.GetValue<string>(), await completed.Task);
        Assert.Empty(
            JsonNode.Parse(await File.ReadAllTextAsync(Registry(temp.Path)))!["execs"]!.AsArray()
        );
    }

    [Fact]
    public async Task Strictly_older_than_24_hours_expires_before_provider_resolution_without_killing_or_removing_artifacts()
    {
        using var temp = new TempDirectory();
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var entry = Record(temp.Path, "quiet-fox");
        entry.Remove("statusPath");
        entry["nodeId"] = "external/target";
        entry["backend"] = new JsonObject
        {
            ["providerId"] = "external",
            ["ref"] = "owned-original",
        };
        entry["startedAt"] = now - 24 * 60 * 60 * 1000;
        await File.WriteAllTextAsync(entry["logPath"]!.GetValue<string>(), "retained");
        await Seed(temp.Path, entry);
        var observations = 0;
        var notifications = 0;
        await using var manager = new LocalExecManager(
            temp.Path,
            _ => temp.Path,
            (_, _, _) =>
            {
                notifications++;
                return Task.CompletedTask;
            }
        )
        {
            Now = () => now,
            ResolveProviderBackend = (_, _, _) =>
            {
                observations++;
                throw new InvalidOperationException("Owned provider is absent.");
            },
        };
        await manager.RegisterRecordsAsync(_ => true);
        await manager.ReconcileNowAsync();
        Assert.Single(manager.Tracked);
        Assert.Equal(1, observations);
        now++;
        await manager.ReconcileNowAsync();
        Assert.Empty(manager.Tracked);
        Assert.Equal(1, observations);
        Assert.Equal(0, notifications);
        Assert.True(ExecNative.IsRunning(Environment.ProcessId));
        Assert.Equal("retained", await File.ReadAllTextAsync(entry["logPath"]!.GetValue<string>()));
    }

    [Fact]
    public async Task Recovery_opens_only_the_active_registry_not_tens_of_thousands_of_retained_artifacts()
    {
        if (!OperatingSystem.IsLinux())
            return;
        using var temp = new TempDirectory();
        var agentExec = Path.Combine(temp.Path, "agent", ".temp", "exec");
        var date = Path.Combine(agentExec, "2026-10-20");
        var obsolete = Path.Combine(temp.Path, "state", "exec");
        Directory.CreateDirectory(date);
        Directory.CreateDirectory(obsolete);
        for (var index = 0; index < 20000; index++)
            File.WriteAllText(Path.Combine(date, index + ".log"), "");
        File.WriteAllText(Path.Combine(obsolete, "tracking.json"), "not a registry");
        await Seed(temp.Path, Record(temp.Path));
        // Linux IN_OPEN observes directory enumeration itself, not just attempted metadata reads.
        var descriptor = InotifyInit(0x800 | 0x80000);
        Assert.True(descriptor >= 0);
        try
        {
            foreach (var root in new[] { agentExec, date, obsolete })
                Assert.True(InotifyWatch(descriptor, root, 0x20) >= 0);
            await using var manager = new LocalExecManager(
                temp.Path,
                _ => temp.Path,
                (_, _, _) => Task.CompletedTask
            );
            await manager.InitializeAsync(_ => true);
            Assert.Single(manager.Tracked);
            Assert.Equal(-1, Read(descriptor, new byte[4096], 4096));
            Assert.Equal(11, Marshal.GetLastPInvokeError()); // EAGAIN: no watched directory was opened.
        }
        finally
        {
            Close(descriptor);
        }
    }

    [Fact]
    public async Task Concurrent_native_starts_use_one_bounded_registry_and_inherit_nonreserved_environment()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
            return;
        using var temp = new TempDirectory();
        const string name = "FOXWARM_OWNED_EXEC_PARITY";
        var previous = Environment.GetEnvironmentVariable(name);
        Environment.SetEnvironmentVariable(name, "ordinary inherited value");
        try
        {
            await using var manager = new LocalExecManager(
                temp.Path,
                _ => temp.Path,
                (_, _, _) => Task.CompletedTask
            );
            var results = await Task.WhenAll(
                Enumerable
                    .Range(0, 12)
                    .Select(index =>
                        manager.ExecuteAsync(
                            "main/owned",
                            new JsonObject
                            {
                                ["command"] =
                                    "printf '%s' \"$"
                                    + name
                                    + "\"; printf x > \"$fw_tmp/effect-"
                                    + index
                                    + "\"",
                            },
                            default
                        )
                    )
            );
            Assert.All(
                results,
                value =>
                    Assert.StartsWith(
                        "ordinary inherited value\n---\nExit code: 0",
                        value["output"]!.GetValue<string>()
                    )
            );
            Assert.Equal(12, Directory.GetFiles(Path.Combine(temp.Path, "tmp"), "effect-*").Length);
            var saved = JsonNode.Parse(await File.ReadAllTextAsync(Registry(temp.Path)))!;
            Assert.Empty(saved["execs"]!.AsArray());
            Assert.Equal(
                12,
                saved["recentExecIds"]!
                    .AsArray()
                    .DistinctBy(value => value!.GetValue<string>())
                    .Count()
            );
            Assert.False(Directory.Exists(Path.Combine(temp.Path, "state", "exec")));
            var artifacts = Directory.GetFiles(
                Path.Combine(temp.Path, ".temp", "exec"),
                "*",
                SearchOption.AllDirectories
            );
            Assert.Equal(12, artifacts.Count(path => path.EndsWith(".command.sh")));
            Assert.Equal(12, artifacts.Count(path => path.EndsWith(".log")));
            Assert.DoesNotContain(artifacts, path => path.EndsWith(".paths.json"));
        }
        finally
        {
            Environment.SetEnvironmentVariable(name, previous);
        }
    }

    [Fact]
    public async Task Missing_status_recreates_pruned_parent_but_never_invents_exit_or_duration()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
            return;
        using var temp = new TempDirectory();
        var entry = Record(temp.Path);
        entry["pid"] = int.MaxValue;
        entry["startedAt"] = DateTimeOffset.UtcNow.AddMinutes(-1).ToUnixTimeMilliseconds();
        var status = Path.Combine(temp.Path, "pruned", "original.exit.json");
        entry["statusPath"] = status;
        await Seed(temp.Path, entry);
        string? delivered = null;
        await using var manager = new LocalExecManager(
            temp.Path,
            _ => temp.Path,
            (_, _, message) =>
            {
                delivered = message;
                return Task.CompletedTask;
            }
        );
        await manager.RegisterRecordsAsync(_ => true);
        await manager.ReconcileNowAsync();
        Assert.NotNull(delivered);
        // Neither an exit code nor a duration is invented.
        Assert.DoesNotMatch(@"\d", ExecReceipt.Summary(delivered));
        Assert.Null(JsonNode.Parse(await File.ReadAllTextAsync(status))!["exitCode"]);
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
