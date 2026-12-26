using Foxwarm.Storage;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Autonomous;
using Foxwarm.Hosted.Postgres;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Collection("Process console")]
public sealed class RuntimeWakeupSourcesTests
{
    [Fact]
    public async Task ReleasedDeadlineUsesTheCanonicalWaitRetentionAndConfiguredReceiver()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var runtime = await harness.StartAsync("clock-sources");
        var sessions = runtime.Main.Sessions;
        var db = harness.Database;
        var tenant = await db.TenantIdAsync(runtime.Tenant);
        var epoch = (long)(await db.ScalarAsync("SELECT epoch FROM tenant_leases WHERE tenant_id=$1", tenant))!;
        var tenantDb = new TenantDb(db.OpenApp(), tenant, epoch);
        var sources = new RuntimeWakeups(sessions, tenantDb);
        Assert.Null(await sources.NextDueAsync(default));

        await sessions.Proposals.SetSettingsAsync("main", true, "weekly");
        var run = sessions.Proposals.Store.StartRun("facts", "main", null);
        sessions.Proposals.Store.FinishRun(run.Id, "done", "No new facts.", 0);
        Assert.Equal(DateTimeOffset.FromUnixTimeMilliseconds(run.StartedAt).AddDays(7), (await sources.NextDueAsync(default))!.DueAt);
        await sessions.Proposals.SetSettingsAsync("main", true, "off");
        Assert.Null(await sources.NextDueAsync(default));

        var owner = await sessions.CreateNamedAsync("main", "waiting", null, null);
        var declared = await sessions.DeclareWaitAsync(owner, new JsonObject { ["wakeIfNoActivityAfterSeconds"] = 3600 });
        Assert.NotNull(declared);
        var wait = owner.WaitSnapshot()!;
        var deadline = DateTimeOffset.FromUnixTimeMilliseconds(wait["startedAt"]!.GetValue<long>() + 3600_000);
        Assert.Equal(deadline, (await sources.NextDueAsync(default))!.DueAt);
        Assert.True(sources.Idle);

        var journal = Assert.IsType<PgLlmJournalStore>(sessions.Journal);
        journal.StartRetention(new(1), firstDelay: TimeSpan.FromMinutes(15));
        Assert.Equal(journal.NextRetention, (await sources.NextDueAsync(default))!.DueAt);
        Assert.InRange(journal.NextRetention!.Value - DateTimeOffset.UtcNow, TimeSpan.FromMinutes(14), TimeSpan.FromMinutes(15));

        // Install the configuration after stopping ingress, so the adapter cannot initiate a
        // connection. A configured receiver still needs the next owner to start immediately.
        await sources.StopProducersAsync();
        await sources.SettleAsync();
        var documents = new PgConfigDocuments(tenantDb);
        foreach (var (channel, immediate) in new[]
        {
            ("telegram: {botToken: test-token}", true),
            ("group: {type: qqbot, appId: app, clientSecret: test}", true),
            ("qqbot: {enabled: false, appId: app, clientSecret: test}", false),
            ("wework: {aibot: {websocket: {enabled: true, botId: bot, secret: test}}}", true),
            ("wework: {webhookUrl: 'https://example.test/hook'}", false),
        })
        {
            await documents.ReplaceAsync(ConfigDocumentName.Config,
                System.Text.Encoding.UTF8.GetBytes("channels: {" + channel + "}\n"), default);
            var before = DateTimeOffset.UtcNow;
            var due = (await sources.NextDueAsync(default))!.DueAt;
            if (immediate)
                Assert.InRange(due, before, DateTimeOffset.UtcNow);
            else
                Assert.True(due > DateTimeOffset.UtcNow);
        }
    }
}
