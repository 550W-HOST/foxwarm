using System.Globalization;
using System.Net;
using System.Text.RegularExpressions;

namespace Foxwarm.Tests.Hosted;

public sealed partial class TenantReplicaTests
{
    [Fact]
    public async Task HealthMetricsCountObservedLeaseEventsAndForwardingWithoutTenantLabels()
    {
        const string slug = "metrics-tenant";
        await using var owner = await StartAsync(slug);
        async Task<Dictionary<string, double>> Scrape(Fixture replica)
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
        var before = await Scrape(owner);
        var tenantId = await owner.Database.TenantIdAsync(slug);
        // Seed an expired lease of a different boot. A real acquisition must observe that
        // prior row under the lock and count a takeover only after the epoch is committed.
        await owner.Database.TakeLeaseAsync(tenantId, "previous-owner", TimeSpan.FromSeconds(-1));
        Assert.StartsWith(slug + ":", await owner.WhoAmIAsync(slug));
        await using var edge = await StartReplicaAsync(owner.Database, "edge", owner.MeshKey);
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
        var truncated = edge.GetAsync(slug, "/truncate");
        await owner.Truncating.Task.WaitAsync(deadline.Token);
        owner.Cut.SetResult();
        await Assert.ThrowsAnyAsync<HttpRequestException>(() => truncated);
        do
        {
            if ((await Scrape(edge))["foxwarm_forward_errors_total"] > before["foxwarm_forward_errors_total"]) break;
            await Task.Delay(25, deadline.Token);
        } while (true);
        var active = owner.Replica.Activations!;
        await active.FenceAsync(active.Current(slug)!.Id);
        Assert.True((await Scrape(owner))["foxwarm_lease_fences_total"] > before["foxwarm_lease_fences_total"]);
    }
}
