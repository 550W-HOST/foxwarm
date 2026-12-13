using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class ProviderFileConsumerTests
{

    [Fact]
    public async Task Provider_notification_retries_until_exact_owner_receipt_and_retirement_does_not_kill_target_or_delete_logs()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var backend = await f.Manager.NodeProviders.AdmitExecAsync(f.Node, default);
        var data = Path.Combine(f.Temp.Path, "exec-owner");
        var attempts = 0;
        var accept = false;
        var delivered = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        await using var manager = new LocalExecManager(
            data,
            _ => f.Work,
            (owner, id, message) =>
            {
                Assert.Equal(f.Owner.Id, owner);
                Interlocked.Increment(ref attempts);
                if (!Volatile.Read(ref accept))
                    throw new IOException("Fixture strict authority is temporarily unavailable.");
                delivered.TrySetResult();
                return Task.CompletedTask;
            }
        )
        {
            ResolveProviderBackend = f.Manager.NodeProviders.ResolveExecBackend,
        };
        await manager.InitializeAsync(id => id == f.Owner.Id);
        var value = await manager.ExecuteAsync(
            f.Owner.Id,
            Exec("sleep 1.5; printf retained", 1),
            default,
            backend: backend
        );
        Success(value);
        await Until(() => Task.FromResult(Volatile.Read(ref attempts) > 0));
        Assert.Single(ExecRecords(data));
        Volatile.Write(ref accept, true);
        // The periodic interval does not bound the next provider poll's completion.
        await manager.ReconcileNowAsync();
        Assert.True(delivered.Task.IsCompletedSuccessfully);
        Assert.Empty(ExecRecords(data));
        var deliveredCount = Volatile.Read(ref attempts);
        await manager.ExecuteAsync(
            f.Owner.Id,
            Exec("sleep 2; printf retired >> retired-effect", 1),
            default,
            backend: backend
        );
        await manager.RetireSessionAsync(f.Owner.Id);
        Assert.Empty(ExecRecords(data));
        await Until(() => Task.FromResult(File.Exists(f.FilePath("retired-effect"))));
        Assert.Equal(deliveredCount, Volatile.Read(ref attempts));
        Assert.Equal("retired", await File.ReadAllTextAsync(f.FilePath("retired-effect")));
        Assert.Equal(2, Directory.GetFiles(Path.Combine(f.Target, "fs/logs"), "*.log").Length);
    }
}
