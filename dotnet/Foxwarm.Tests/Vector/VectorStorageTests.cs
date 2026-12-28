using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Vector;

namespace Foxwarm.Tests;

[Collection("Vector native")]
public sealed class VectorStorageTests
{
    [Fact]
    public async Task Disabled_owner_has_no_directory_native_owner_embedding_or_lifecycle_side_effects()
    {
        using var temp = new TempDirectory();
        var root = Path.Combine(temp.Path, "disabled");
        await using var service = new VectorService(
            root,
            VectorConfiguration.Capture(new() { ["vector"] = false })
        );
        await service.StartAsync();
        await service.ScheduleAsync("main/unused", 3, 8000, 1);
        await service.RenameAsync("main/old", "main/new");
        await service.ForkAsync("main/fork");
        await service.ResetAsync("main/unused");
        var error = await Assert.ThrowsAsync<VectorUnavailableException>(() =>
            service.SearchAsync("needle", 5)
        );
        Assert.Equal("VECTOR_DISABLED", error.Code);
        Assert.False(error.Retryable);
        Assert.Null(service.ChildPid);
        Assert.Equal("disabled", service.Mode);
        Assert.False(Directory.Exists(root));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Child_uses_the_temp_directory_unless_the_Unix_socket_path_is_too_long(bool tooLong)
    {
        if (OperatingSystem.IsWindows())
            return;
        await using var f = await VectorFixture.CreateAsync();
        var temp = Directory.CreateDirectory(
            tooLong ? Path.Combine(f.Temp.Path, new string('t', 120)) : "/tmp/" + Guid.NewGuid().ToString("N"),
            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
        );
        var original = Environment.GetEnvironmentVariable("TMPDIR");
        try
        {
            Environment.SetEnvironmentVariable("TMPDIR", temp.FullName);
            await using var service = new VectorService(f.Data, f.Configuration(child: true));
            await service.StartAsync();
            Assert.NotNull(service.ChildPid);
            if (!tooLong)
                Assert.NotEmpty(temp.EnumerateFiles("foxwarm-*"));
        }
        finally
        {
            Environment.SetEnvironmentVariable("TMPDIR", original);
            temp.Delete(recursive: true);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Actual_owner_indexes_committed_SQLite_and_searches_in_each_dbWorkers_mode(
        bool child
    )
    {
        await using var f = await VectorFixture.CreateAsync();
        const string id = "main/owner'quoted";
        f.Append(id, 1, "violet initial context");
        f.Append(id, 2, "orange alternate context");
        var block = f.Block(id, first: 1, last: 2);
        f.Archive(id).WriteBlocks([block]);
        await using var service = new VectorService(
            f.Data,
            f.Configuration(child) with
            {
                MaintenanceEnabled = true,
            }
        );
        await service.StartAsync();
        await service.WaitForStartupAsync();
        Assert.Equal(child ? "worker" : "local", service.Mode);
        Assert.Equal(child, service.ChildPid.HasValue);
        var status = await service.StatusAsync(id);
        Assert.Equal(2, VectorRuntime.Integer(status["lastIndexedSeq"]));
        Assert.Equal(1, VectorRuntime.Integer(status["lastIndexedBlockId"]));
        await service.ForceAsync(id, 2, 1);
        Assert.Single(f.Peer.Requests, request => request.Input.StartsWith("Memory fact ("));
        var result = await service.SearchAsync("violet", 10, new(SessionIds: [id]));
        Assert.NotEmpty(result.Hits);
        Assert.All(result.Hits, hit => Assert.Equal(id, hit["session_id"]!.GetValue<string>()));
        Assert.Contains(result.Hits, hit => hit["matched_facts"] is JsonArray { Count: 1 });
        Assert.All(f.Peer.Requests, request => Assert.Equal("qwen3-embedding:0.6b", request.Model));
        Assert.Contains(
            f.Peer.Requests,
            request => request.Input == VectorText.QueryPrefix + "violet"
        );
        f.Append(id, 3, "violet committed suffix");
        await service.ScheduleAsync(id, 3, 10, 1);
        Assert.Equal(2, VectorRuntime.Integer((await service.StatusAsync(id))["lastIndexedSeq"]));
        Assert.NotNull((await service.StatusAsync(id))["maxLatencyDeadline"]);
        Assert.Equal(3, await service.ForceAsync(id, 3, 1));
        Assert.Contains(
            "committed suffix",
            (await service.SearchAsync("violet", 5, new(SessionIds: [id]))).Hits.First(hit =>
                hit["kind"]!.GetValue<string>() == "raw"
            )["text"]!.GetValue<string>()
        );
    }

    [Fact]
    public async Task A_scope_of_thousands_of_Sessions_reaches_LanceDB_intact()
    {
        await using var f = await VectorFixture.CreateAsync();
        const string id = "main/target";
        f.Append(id, 1, "violet scoped context");
        await using var service = new VectorService(f.Data, f.Configuration());
        await service.StartAsync();
        await service.WaitForStartupAsync();
        var others = Enumerable
            .Range(1, 3000)
            .Select(index => $"main/unrelated-session-{index:D5}")
            .ToArray();
        // The query parameters (here about 100 KB of JSON) cross to native code as a C string.
        // Each length shifts where the bytes end, so some searches end the JSON exactly at the
        // end of its array: without a terminator, native code reads on into whatever follows.
        for (var extra = 0; extra < 32; extra++)
        {
            var result = await service.SearchAsync(
                "violet",
                5,
                new(SessionIds: [.. others, "main/" + new string('x', extra + 1), id])
            );
            Assert.Equal(
                [id],
                result.Hits.Select(hit => hit["session_id"]!.GetValue<string>()).Distinct()
            );
        }
    }

    [Fact]
    public async Task Worker_exit_rejects_pending_call_and_replacement_waits_for_confirmed_exit_without_local_fallback()
    {
        await using var f = await VectorFixture.CreateAsync();
        const string id = "main/supervision";
        f.Append(id, 1, "violet persisted after restart");
        await using var service = new VectorService(f.Data, f.Configuration(child: true));
        await service.StartAsync();
        await service.WaitForStartupAsync();
        var oldPid = service.ChildPid!.Value;
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        f.Peer.BeforeResponse = async input =>
        {
            if (input.StartsWith(VectorText.QueryPrefix, StringComparison.Ordinal))
            {
                entered.TrySetResult();
                await release.Task;
            }
        };
        var pending = service.SearchAsync("violet", 5, new(SessionIds: [id]));
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        using var process = Process.GetProcessById(oldPid);
        process.Kill();
        await process.WaitForExitAsync();
        var error = await Assert.ThrowsAsync<VectorUnavailableException>(() =>
            pending.WaitAsync(TimeSpan.FromSeconds(5))
        );
        Assert.Equal("VECTOR_UNAVAILABLE", error.Code);
        release.TrySetResult();
        f.Peer.BeforeResponse = null;
        await UntilAsync(() => service.Ready && service.ChildPid is { } pid && pid != oldPid);
        await service.WaitForStartupAsync();
        Assert.Equal("worker", service.Mode);
        Assert.NotEmpty((await service.SearchAsync("violet", 5, new(SessionIds: [id]))).Hits);
        await service.DisposeAsync();
        Assert.Null(service.ChildPid);
        await Assert.ThrowsAsync<VectorUnavailableException>(() =>
            service.SearchAsync("violet", 5)
        );
    }

    internal static async Task UntilAsync(Func<bool> condition)
    {
        var timeout = Stopwatch.StartNew();
        while (!condition())
        {
            if (timeout.Elapsed > TimeSpan.FromSeconds(10))
                throw new TimeoutException("Expected Vector owner condition did not settle.");
            await Task.Delay(25);
        }
    }
}
