using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

public sealed class SessionDeletionTests
{
    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    private static string Authority(string root, string id) =>
        Path.Combine(root, "data", "state", "sessions", id + ".json");

    private static async Task Seed(string root, params JsonObject[] rows)
    {
        root = Path.Combine(root, "data");
        using var catalog = new SessionCatalog(root);
        catalog.Initialize();
        foreach (var row in rows)
            await SessionCatalogMigrationTests.Authority(root, row["id"]!.GetValue<string>());
        catalog.Upsert(rows);
    }

    private static SessionManager Manager(string root) =>
        new(
            Path.Combine(root, "data"),
            Path.Combine(root, "workspace"),
            Options,
            HostModels.ForTest(Options)
        );

    [Fact]
    public async Task A_real_JSON_unlink_failure_keeps_actual_retirement_and_same_host_retry_only_the_frozen_lifetime()
    {
        using var temp = new TempDirectory();
        await Seed(
            temp.Path,
            SessionCatalogTests.Row("target", 0),
            SessionCatalogTests.Row("child", 0, "target")
        );
        await using var manager = Manager(temp.Path);
        await manager.LoadAsync();
        var owner = await manager.RequiredAsync("target");
        var file = Authority(temp.Path, "target");
        var saved = file + ".held";
        manager.BeforeDeleteStage = (stage, id) =>
        {
            if (stage == "json-unlink" && id == "target")
            {
                File.Move(file, saved);
                Directory.CreateDirectory(file);
            }
            return Task.CompletedTask;
        };
        var failure = await Assert.ThrowsAsync<SessionDeletionException>(() =>
            manager.DeleteAsync("target")
        );
        Assert.Equal("json-unlink", failure.Details["failedStage"]!.GetValue<string>());
        Assert.Equal(
            new[] { "child" },
            failure.Details["detachedChildSessionIds"]!
                .AsArray()
                .Select(node => node!.GetValue<string>())
        );
        Assert.True(owner.Entry.Retired);
        Assert.NotNull(manager.Catalog.Get("target"));
        await Assert.ThrowsAsync<SessionDeletionException>(() => manager.RequiredAsync("target"));
        await Assert.ThrowsAnyAsync<InvalidOperationException>(() =>
            owner.Entry.SaveLane.SaveStrictAsync()
        );
        manager.BeforeDeleteStage = null;
        Directory.Delete(file);
        File.Move(saved, file);
        var retry = await manager.DeleteAsync("target");
        Assert.True(retry["continuedSameHost"]!.GetValue<bool>());
        Assert.Null(manager.Catalog.Get("target"));
        Assert.False(File.Exists(file));
    }

    [Theory]
    [InlineData("inactive", true)]
    [InlineData("orphan", false)]
    [InlineData("active", false)]
    public async Task Actual_source_Worker_v2_inactive_cleanup_absent_owner_preservation_and_active_fence(
        string mode,
        bool cleaned
    )
    {
        using var temp = new TempDirectory();
        await Seed(temp.Path, SessionCatalogTests.Row("target", 0));
        var file = Path.Combine(temp.Path, "data", "state", "session-runtime.sqlite");
        await Worker(file, mode);
        var helper = new SessionDeletionWorkerStore(Path.Combine(temp.Path, "data"));
        helper.Preflight([]);
        await using var manager = Manager(temp.Path);
        await manager.LoadAsync();
        if (mode == "active")
        {
            var failure = await Assert.ThrowsAsync<SessionDeletionException>(() =>
                manager.DeleteAsync("target")
            );
            Assert.Equal("SESSION_DELETE_WORKER_UNSUPPORTED", failure.Code);
            Assert.True(File.Exists(Authority(temp.Path, "target")));
        }
        else
        {
            var result = await manager.DeleteAsync("target");
            Assert.Equal(
                cleaned ? new[] { "target" } : [],
                result["workerRowsRemovedSessionIds"]!
                    .AsArray()
                    .Select(node => node!.GetValue<string>())
            );
        }
        using var db = new SqliteConnection($"Data Source={file};Mode=ReadOnly;Pooling=False");
        db.Open();
        using var command = db.CreateCommand();
        command.CommandText = "SELECT COUNT(*) FROM session_worker_mailbox";
        Assert.Equal(cleaned ? 0L : 1L, command.ExecuteScalar());
        command.CommandText = "PRAGMA user_version";
        Assert.Equal(2L, command.ExecuteScalar());
    }

    private static async Task Worker(string file, string mode)
    {
        var root = Environment.GetEnvironmentVariable("FOXWARM_REPO_ROOT")!;
        var start = new ProcessStartInfo("node")
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (
            var arg in new[]
            {
                Path.Combine(
                    root,
                    "dotnet",
                    "Foxwarm.Tests",
                    "Fixtures",
                    "session-worker-store-seed.mjs"
                ),
                file,
                mode,
            }
        )
            start.ArgumentList.Add(arg);
        using var process = Process.Start(start)!;
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(30000))
        {
            process.Kill(true);
            throw new TimeoutException("Owned Session Worker store seed timed out.");
        }
        Assert.True(process.ExitCode == 0, await output + await error);
    }
}
