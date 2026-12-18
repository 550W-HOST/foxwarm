using System.Globalization;
using System.Net;
using System.Text.RegularExpressions;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Forwarding;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Postgres.Archive;
using Foxwarm.Hosted.Postgres.Vector;
using Foxwarm.Vector;
using Foxwarm.Hosted.Runtimes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.Logging;
using Replica = Foxwarm.Tests.Hosted.TenantReplicaTests;

namespace Foxwarm.Tests.Hosted;

// Counters are process-wide. Deltas in these tests must exclude other test replicas.
[CollectionDefinition("Hosted process metrics", DisableParallelization = true)]
public sealed class HostedMetricsCollection;

[Collection("Hosted process metrics")]
[Trait("Backend", "postgres")]
public sealed class HostedMetricsTests
{
    private static async Task<Dictionary<string, double>> Scrape(Replica.Fixture replica, string slug = "metrics-tenant")
    {
        using var response = await replica.Client.GetAsync($"http://127.0.0.1:{replica.Replica.HealthPort}/metrics");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/plain; version=0.0.4; charset=utf-8", response.Content.Headers.ContentType?.ToString());
        var text = await response.Content.ReadAsStringAsync();
        Assert.DoesNotContain(slug, text);
        Assert.DoesNotContain(replica.Replica.Replica, text);
        Assert.EndsWith("\n", text);
        var samples = new Dictionary<string, double>();
        foreach (var line in text.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            if (line.StartsWith('#'))
            {
                Assert.Matches(@"^# (HELP foxwarm_[a-z_]+ .+|TYPE foxwarm_[a-z_]+ (histogram|counter|gauge))$", line);
                continue;
            }
            var match = Regex.Match(line, "^(foxwarm_[a-z_]+(?:\\{le=\"(?:[0-9.]+|\\+Inf)\"\\})?) ([0-9.eE+-]+)$");
            Assert.True(match.Success, line);
            samples.Add(match.Groups[1].Value, double.Parse(match.Groups[2].Value, CultureInfo.InvariantCulture));
        }
        foreach (var family in new[] { "foxwarm_forward_duration_seconds", "foxwarm_takeover_duration_seconds" })
        {
            Assert.Equal(samples[family + "_count"], samples[family + "_bucket{le=\"+Inf\"}"]);
            var cumulative = samples.Where(kv => kv.Key.StartsWith(family + "_bucket")).Select(kv => kv.Value).ToArray();
            Assert.Equal(cumulative.Order(), cumulative);
        }
        return samples;
    }

    [Fact]
    public async Task Health_reports_deployment_transfer_debt_without_exposing_the_job_or_tenant()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await db.ExecuteOwnerAsync("""
            INSERT INTO operator_transfers(tenant_id,job_id,attempt,destination,reserved,due)
              SELECT tenant_id,gen_random_uuid(),1,'postgres',729,now()-interval '30 seconds' FROM tenants;
            """);
        await using var replica = await Replica.StartReplicaAsync(db,"reader",System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var samples = await Scrape(replica, PostgresServer.Tenant);
        while (!samples.ContainsKey("foxwarm_transfer_reserved_bytes"))
        {
            await Task.Delay(50, timeout.Token);
            samples = await Scrape(replica, PostgresServer.Tenant);
        }
        Assert.Equal(729, samples["foxwarm_transfer_reserved_bytes"]);
        Assert.Equal(1, samples["foxwarm_transfer_overdue_jobs"]);
        Assert.True(samples["foxwarm_transfer_oldest_overdue_seconds"] >= 30);
    }

    [Fact]
    public async Task IndexMetricCountsOnlyCommittedActivitySourcesAndVectorDocuments()
    {
        const string metric = "foxwarm_indexed_records_total";
        const string slug = "metrics-tenant";
        await using var replica = await Replica.StartAsync(slug);
        var database = replica.Database;
        var id = await database.TenantIdAsync(slug);
        var db = new TenantDb(database.OpenApp(), id, await database.TakeLeaseAsync(id));
        var before = (await Scrape(replica))[metric];
        var archive = new PgArchiveStore(db);
        var source = archive.ForSession(Fixture.SessionId);
        source.EnsureBranch();
        // The second live source fails after the first was projected. Both projections
        // roll back to the savepoint, although the Archive commits both messages.
        await database.ScalarAsync("ALTER TABLE archive_tool_effects ADD CHECK (seq<>3)");
        source.WriteMessages([Fixture.Record(1, "indexed", 1000), HostedActivityTests.Tool(2), HostedActivityTests.Tool(3)]);
        Assert.Equal(before, (await Scrape(replica))[metric]);
        await archive.BackfillActivityAsync(10, () => { }, default);
        Assert.Equal(before + 1, (await Scrape(replica))[metric]);
        await database.ScalarAsync("ALTER TABLE archive_tool_effects DROP CONSTRAINT archive_tool_effects_seq_check");
        source.WriteMessages([HostedActivityTests.Tool(4)]);
        source.WriteMessages([HostedActivityTests.Tool(4)]); // Exact Archive replay.
        await archive.BackfillActivityAsync(10, () => { }, default);
        Assert.Equal(before + 3, (await Scrape(replica))[metric]);

        await using var fixture = await VectorFixture.CreateAsync();
        await using var index = new PgVectorOwner(db, archive, fixture.Configuration(lexical: true), VectorRuntime.EmbeddingsClient(), null);
        await database.ScalarAsync("ALTER TABLE vector_checkpoints ADD CONSTRAINT reject_dense CHECK (lane<>'dense')");
        await Assert.ThrowsAsync<Npgsql.PostgresException>(() => index.ForceAsync(Fixture.SessionId, 4, 0));
        long Documents() => db.Read(tx => (long)tx.Scalar("SELECT count(*) FROM vector_documents")!);
        var lexical = Documents();
        Assert.True(lexical > 0);
        Assert.Equal(before + 3 + lexical, (await Scrape(replica))[metric]);
        await database.ScalarAsync("ALTER TABLE vector_checkpoints DROP CONSTRAINT reject_dense");
        await index.ForceAsync(Fixture.SessionId, 4, 0);
        Assert.True(Documents() > lexical);
        Assert.Equal(before + 3 + Documents(), (await Scrape(replica))[metric]);
    }

    [Fact]
    public async Task HealthMetricsCountObservedLeaseEventsAndForwardingWithoutTenantLabels()
    {
        const string slug = "metrics-tenant";
        await using var owner = await Replica.StartAsync(slug);
        var before = await Scrape(owner);
        var tenantId = await owner.Database.TenantIdAsync(slug);
        // Seed an expired lease of a different boot. A real acquisition must observe that
        // prior row under the lock and count a takeover only after the epoch is committed.
        await owner.Database.TakeLeaseAsync(tenantId, "import:serving-replica/0001", TimeSpan.FromSeconds(-1));
        Assert.StartsWith(slug + ":", await owner.WhoAmIAsync(slug));
        await using var edge = await Replica.StartReplicaAsync(owner.Database, "edge", owner.MeshKey);
        Assert.StartsWith(slug + ":", await edge.WhoAmIAsync(slug));
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        Dictionary<string, double> current;
        do
        {
            current = await Scrape(owner);
            if (current["foxwarm_lease_renewals_total"] > before["foxwarm_lease_renewals_total"]) break;
            await Task.Delay(25, deadline.Token);
        } while (true);
        foreach (var name in new[] { "lease_acquisitions_total", "lease_expirations_total", "takeovers_total", "takeover_duration_seconds_count",
                     "forward_requests_total", "forward_duration_seconds_count" })
            Assert.True(current["foxwarm_" + name] > before["foxwarm_" + name], name);
        foreach (var name in new[] { "resident_tenants", "active_tenants", "runtimes" })
        {
            Assert.Equal(1, current["foxwarm_" + name]);
            Assert.Equal(0, (await Scrape(edge))["foxwarm_" + name]);
        }
        using var request = new HttpRequestMessage(HttpMethod.Get, $"http://127.0.0.1:{edge.Replica.FrontPort}/truncate");
        request.Headers.Host = slug + ".test";
        using var response = await edge.Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
        response.EnsureSuccessStatusCode();
        using var stream = await response.Content.ReadAsStreamAsync(deadline.Token);
        // Cut the upstream only after its prefix reaches the public client. Before headers
        // are committed the edge may answer with a complete 502 instead of a truncated body.
        await stream.ReadExactlyAsync(new byte[7], deadline.Token);
        owner.Cut.SetResult();
        await Assert.ThrowsAnyAsync<IOException>(() => stream.CopyToAsync(Stream.Null, deadline.Token));
        do
        {
            if ((await Scrape(edge))["foxwarm_forward_errors_total"] > before["foxwarm_forward_errors_total"]) break;
            await Task.Delay(25, deadline.Token);
        } while (true);
        var active = owner.Replica.Activations!;
        await active.FenceAsync(active.Current(slug)!.Id);
        Assert.True((await Scrape(owner))["foxwarm_lease_fences_total"] > before["foxwarm_lease_fences_total"]);
    }

    [Fact]
    public async Task FirstServingAcquisitionAfterOfflineImportIsNotATakeover()
    {
        const string slug = "imported";
        await using var replica = await Replica.StartAsync(slug);
        await using var owner = replica.Database.OpenOwner();
        var lease = new TenantLease(owner, slug, 2);
        var import = await lease.TryAcquireForImportAsync("import:" + Guid.NewGuid().ToString("D"), 0,
            TimeSpan.FromMinutes(1), TimeSpan.FromSeconds(1), default, sourceFingerprint: new byte[32]);
        await lease.ActivateImportAsync(Assert.IsType<LeaseGrant>(import), default);
        var before = await Scrape(replica, slug);
        await replica.WhoAmIAsync(slug);
        var after = await Scrape(replica, slug);
        Assert.Equal(before["foxwarm_lease_acquisitions_total"] + 1, after["foxwarm_lease_acquisitions_total"]);
        Assert.Equal(before["foxwarm_takeovers_total"], after["foxwarm_takeovers_total"]);
        Assert.Equal(before["foxwarm_takeover_duration_seconds_count"], after["foxwarm_takeover_duration_seconds_count"]);
    }

    [Fact]
    public async Task RuntimeGaugeIncludesARetiringRuntimeUntilDisposalCompletes()
    {
        const string slug = "retiring";
        await using var replica = await Replica.StartAsync(LeaseTimings.Default, slug);
        await replica.WhoAmIAsync(slug);
        replica.DrainGate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var generations = replica.Replica.Activations!;
        var fence = generations.FenceAsync(generations.Current(slug)!.Id);
        try
        {
            using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            while (!replica.EventList().Contains(slug + ":dispose")) await Task.Delay(10, bound.Token);
            Assert.Equal(1, (await Scrape(replica, slug))["foxwarm_runtimes"]);
        }
        finally { replica.DrainGate.SetResult(); }
        Assert.True(await fence);
        Assert.Equal(0, (await Scrape(replica, slug))["foxwarm_runtimes"]);
    }

    [Fact]
    public async Task MeshRejectionsCountAsErrorsWithoutRetryingOrCountingApplicationResponses()
    {
        const string slug = "limited";
        await using var owner = await Replica.StartAsync(slug);
        await owner.WhoAmIAsync(slug);
        await using var edge = await Replica.StartReplicaAsync(owner.Database, "edge", owner.MeshKey);
        await using var database = owner.Database.OpenApp();
        var boot = owner.Replica.Replica;
        var calls = 0;
        using var receiver = new TenantRouter(boot, new MeshAuthentication(owner.MeshKey, boot, nonceLimit: 16),
            new RouteDirectory(database), new ReplicaRegistry(database), owner.Replica.Activations!, new HostnameDirectory(database),
            LeaseTimings.Default, (_, context) =>
            {
                context.Response.StatusCode = context.Request.Path == "/application-403" ? 403 : 503;
                context.Response.Headers[MeshAuthentication.Rejected] = "application";
                return Task.CompletedTask;
            }, () => true, _ => { }, default);
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseKestrel(k => k.Listen(IPAddress.Loopback, 0, o => o.Protocols = HttpProtocols.Http2));
        await using var peer = builder.Build();
        peer.Run(context =>
        {
            Interlocked.Increment(ref calls);
            if (context.Request.Path == "/bad-auth") context.Request.Headers.Remove(MeshAuthentication.Header);
            return receiver.MeshAsync(context);
        });
        await peer.StartAsync();
        await owner.Database.ScalarAsync("UPDATE replicas SET mesh_address=$1 WHERE replica_id=$2", peer.Urls.Single(), boot);
        var before = await Scrape(edge, slug);
        foreach (var (path, status, errors) in new[] { ("/bad-auth", 502, 1), ("/application-403", 403, 1),
                     ("/application-503", 503, 1), ("/capacity", 503, 2) })
        {
            using var response = await edge.GetAsync(slug, path);
            Assert.Equal(status, (int)response.StatusCode);
            Assert.False(response.Headers.Contains(MeshAuthentication.Rejected));
            await UntilCountedAsync(edge, before["foxwarm_forward_requests_total"] + calls);
            Assert.Equal(before["foxwarm_forward_errors_total"] + errors, (await Scrape(edge, slug))["foxwarm_forward_errors_total"]);
        }
        Assert.Equal(4, calls);
    }

    private static async Task UntilCountedAsync(Replica.Fixture edge, double expected)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while ((await Scrape(edge))["foxwarm_forward_requests_total"] < expected)
            await Task.Delay(10, deadline.Token);
    }
}
