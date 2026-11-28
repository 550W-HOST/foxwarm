using System.Text;
using Foxwarm.Channels.WebUi;
using Foxwarm.Hosted.Metrics;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Postgres.Logs;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Collection("Process console")]
public sealed class TenantLogsTests
{
    [Fact]
    public async Task HandoverContinuesTheByteCursorAndTimeLookupOnCommittedMaskedLines()
    {
        await using var fixture = await HostedRuntimeHarness.CreateAsync();
        LogWindow previous;
        const string marker = "first owner entry";
        await using (var first = await fixture.StartAsync("alpha"))
        {
            const string secret = "synthetic-log-secret-001";
            var secrets = first.Main.Sessions.Models.ConfigurationOwner!.Secrets;
            secrets.Store.Set("example", secret);
            _ = secrets.Redactor;
            first.Main.Log!.WriteErrorLine(marker + " " + secret);
            var history = ((ITenantLogStorage)first.Main.Sessions.Storage).LogView;
            previous = await WaitForAsync(history, marker);
            Assert.DoesNotContain(secret, previous.Text);
            Assert.Contains("[[FW_SECRET:example]]", previous.Text);
        }
        // The successor serves history from PostgreSQL even on an empty scratch volume.
        await using var app = fixture.Database.OpenApp();
        var id = await fixture.Database.TenantIdAsync("alpha");
        var epoch = await fixture.Database.TakeLeaseAsync(id, "successor");
        using var next = new PgTenantLogs(new TenantDb(app, id, epoch));
        var time = DateTimeOffset.UtcNow.AddSeconds(1);
        next.Record(time, "後任 🦊");
        await next.StopAsync();
        var window = await next.Read();
        Assert.Equal(previous.FileId, window.FileId);
        Assert.Contains(marker, window.Text);
        var after = await next.Read("after", previous.EndOffset, previous.FileId);
        Assert.Equal(previous.EndOffset, after.StartOffset);
        Assert.DoesNotContain(marker, after.Text);
        Assert.EndsWith("後任 🦊\n", after.Text);
        Assert.Equal("後任 🦊\n", (await next.Seek(time.ToUnixTimeMilliseconds(), window.FileId!))["window"]!["text"]!.ToString());
    }

    [Fact]
    public async Task RollingPruneResetsExpiredCursorsAndPreservesUtf8Windows()
    {
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await using var app = database.OpenApp();
        var id = await database.TenantIdAsync();
        var db = new TenantDb(app, id, await database.TakeLeaseAsync(id));
        // Seed a stale prefix, then a full count-bound of two-byte complete records.
        db.Write(tx => tx.Execute("""
            INSERT INTO tenant_logs(tenant_id,sequence,end_offset,recorded_ms,stored_at,line)
            SELECT $1,n,2*n,n,CASE WHEN n <= 3 THEN now() - interval '8 days' ELSE now() END, decode('780a','hex')
              FROM generate_series(1,$2) n
            """, id, PgTenantLogs.MaxRows + 3));
        using var logs = new PgTenantLogs(db);
        var before = await logs.Read();
        Assert.Equal(6, before.EarliestOffset); // Age bound applies even to an idle tenant.
        for (var i = 0; i < 9; i++)
            logs.Record(DateTimeOffset.Now, string.Concat(Enumerable.Repeat("界", 8192)));
        await logs.StopAsync();
        Assert.Equal(PgTenantLogs.MaxRows, (long)db.Read(tx => tx.Scalar("SELECT count(*) FROM tenant_logs"))!);
        var latest = await logs.Read();
        Assert.Equal(24, latest.EarliestOffset);
        Assert.EndsWith("[truncated]\n", latest.Text);
        Assert.DoesNotContain('\ufffd', latest.Text);
        var older = await logs.Read("before", latest.StartOffset, latest.FileId);
        Assert.Equal(older.EndOffset, latest.StartOffset);
        Assert.Equal(older.EarliestOffset, older.StartOffset);
        Assert.DoesNotContain('\ufffd', older.Text);
        Assert.Equal(9, (older.Text + latest.Text).Split("[truncated]\n").Length - 1);
        Assert.Equal(latest.EndOffset - latest.StartOffset, Encoding.UTF8.GetByteCount(latest.Text));
        await Assert.ThrowsAsync<LogFileResetException>(() => logs.Read("after", before.EarliestOffset, before.FileId));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StalledWriterDropsOldestAndStopsWithoutDelayingProducerOrShutdown(bool fenced)
    {
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await using var app = database.OpenApp();
        var id = await database.TenantIdAsync();
        var db = new TenantDb(app, id, await database.TakeLeaseAsync(id), maxInFlight: 1);
        using var logs = new PgTenantLogs(db);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var holding = db.ReadAsync(async (_, ct) => { entered.SetResult(); await release.Task.WaitAsync(ct); return true; });
        try
        {
            await entered.Task;
            var dropped = HostedMetrics.LogsDropped;
            await Task.Run(() =>
            {
                for (var i = 0; i < 1000; i++) logs.Record(DateTimeOffset.Now, "entry " + i);
            }).WaitAsync(TimeSpan.FromSeconds(2));
            Assert.True(HostedMetrics.LogsDropped > dropped);
            if (fenced)
                await database.TakeLeaseAsync(id, "successor");
            else
                await logs.StopAsync().WaitAsync(TimeSpan.FromSeconds(2));
            release.SetResult();
            await holding;
            using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            while (HostedMetrics.LogsDropped < dropped + 1000) await Task.Delay(10, bound.Token);
            await logs.StopAsync();
            Assert.Empty((await logs.Read()).Text);
        }
        finally { release.TrySetResult(); await holding; }
    }

    private static async Task<LogWindow> WaitForAsync(WebUiLogs history, string marker)
    {
        using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (true)
        {
            var window = await history.Read();
            if (window.Text.Contains(marker)) return window;
            await Task.Delay(25, bound.Token);
        }
    }
}
