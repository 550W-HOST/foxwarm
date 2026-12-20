using Foxwarm.Hosted;
using Foxwarm.Hosted.Export;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Xunit;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedExportTests
{
    [Fact]
    public async Task Refuses_when_the_locked_database_and_payload_database_differ()
    {
        using var temp = new TempDirectory();
        var server = await PostgresServer.SharedAsync();
        await using var control = await server.CreateDatabaseAsync();
        await using var other = await server.CreateDatabaseAsync();
        await control.ExecuteOwnerAsync("UPDATE tenants SET state='suspended'");
        var target = Path.Combine(temp.Path, "new");
        var failure = await Assert.ThrowsAsync<HostedBootstrapException>(() => HostedExport.RunAsync(other.OpenApp(), control.OpenOwner(), HostedTestBackend.Kek,
            null, PostgresServer.Tenant, target, false, null, null, TextWriter.Null));
        Assert.Contains("same hosted database", failure.Message);
        Assert.False(Directory.Exists(target));
    }

    [Fact]
    public async Task Resume_waits_until_the_payload_copy_releases_its_locks()
    {
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await db.ExecuteOwnerAsync("UPDATE tenants SET state='suspended'");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var blocked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var unblock = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var hold = db.OpenOwner().ClusterAsync(async (tx, ct) =>
        {
            await tx.ExecuteAsync("LOCK TABLE session_identity_pending_move IN ACCESS EXCLUSIVE MODE", ct);
            blocked.SetResult();
            await unblock.Task.WaitAsync(ct);
            return true;
        }, timeout.Token);
        await blocked.Task.WaitAsync(timeout.Token);
        var target = Path.Combine(temp.Path,"out");
        await using var app = new PgDatabase(db.AppConnectionString,"export-lock-test-reader");
        var export = HostedExport.RunAsync(app, db.OpenOwner(), HostedTestBackend.Kek, null, PostgresServer.Tenant, target, false, null, null, TextWriter.Null, timeout.Token);
        var op = new OperatorStore(db.OpenApp(db.OperatorConnectionString),HostedTestBackend.Kek);
        try
        {
            while (await db.ScalarAsync("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND application_name='export-lock-test-reader' AND wait_event_type='Lock')") is not true)
                await Task.Delay(20, timeout.Token);
            var resume = op.ResumeAsync(PostgresServer.Tenant, timeout.Token);
            while (await db.ScalarAsync("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND usename=$1 AND wait_event_type='Lock')", PostgresServer.OperatorRole) is not true)
                await Task.Delay(20, timeout.Token);
            Assert.False(resume.IsCompleted);
            Assert.False(Directory.Exists(target));
            unblock.TrySetResult();
            await Task.WhenAll(export, resume);
        }
        finally { unblock.TrySetResult(); await hold; }
        Assert.True(Directory.Exists(target));
        Assert.Equal("active", await db.ScalarAsync("SELECT state FROM tenants"));
    }
}
