using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Collection("Process console")]
public sealed class HostedPresentationPolicyTests
{
    [Fact]
    public async Task ACommittedReplyIsProjectedAndAColdOwnerFillsOnlyAnAbsentExcerpt()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        const string id = "answer";
        var tenant = PostgresServer.Tenant;
        await using (var live = await harness.StartAsync(tenant))
        {
            await harness.InstallModelsAsync(live);
            await HostedRuntimeHarness.TurnsAsync(live.Client, id, 1);
            Assert.Equal("done-reply", (string?)live.Main.Sessions.Catalog.Get(id)?["lastReplyExcerpt"]);
        }
        var tenantId = await harness.Database.TenantIdAsync(tenant);
        var epoch = await harness.Database.TakeLeaseAsync(tenantId);
        var db = new TenantDb(harness.Database.OpenApp(), tenantId, epoch);
        db.Write(tx => tx.Execute("UPDATE session_catalog SET last_reply_excerpt=NULL WHERE session_id=$1", id));
        await using var cold = await harness.StartAsync(tenant);
        var architecture = await cold.Client.GetFromJsonAsync<JsonObject>("api/session-list/architecture");
        Assert.Empty(architecture!["nodeCounts"]!.AsArray());
        var catalog = cold.Main.Sessions.Catalog;
        Assert.Null(catalog.Get(id)!["lastReplyExcerpt"]);
        await cold.Main.Sessions.RequiredAsync(id);
        Assert.Equal("done-reply", (string?)catalog.Get(id)?["lastReplyExcerpt"]);
        var revision = catalog.Revision;
        Assert.False(await catalog.SetLastReplyExcerptIfNullAsync(id, "stale"));
        Assert.Equal(revision, catalog.Revision);
        var result = await cold.Client.PostAsJsonAsync("api/session-list/by-id", new { ids = new[] { id } });
        result.EnsureSuccessStatusCode();
        var rows = await result.Content.ReadFromJsonAsync<JsonObject>();
        Assert.Equal("done-reply", (string?)rows?["results"]?[0]?["session"]?["lastReplyExcerpt"]);
    }

    [Fact]
    public async Task McpSetupUsesTheTenantsTransportCapabilitiesForSavingAndChecking()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var tenant = await harness.StartAsync(PostgresServer.Tenant);
        const string route = "api/setup/mcp/peer";
        using var stdio = await tenant.Client.PutAsJsonAsync(route, new
        {
            revision = "absent", server = new { transport = "stdio", command = "unused" },
        });
        Assert.Equal(System.Net.HttpStatusCode.BadRequest, stdio.StatusCode);
        Assert.Contains("stdio", await stdio.Content.ReadAsStringAsync());
        using var http = await tenant.Client.PutAsJsonAsync(route, new
        {
            revision = "absent", server = new { transport = "streamable-http", url = "http://127.0.0.2/mcp" },
        });
        http.EnsureSuccessStatusCode();
        using var check = await tenant.Client.PostAsync(route + "/check", null);
        check.EnsureSuccessStatusCode();
        var observation = (await check.Content.ReadFromJsonAsync<JsonObject>())!["observed"]!;
        Assert.False((bool)observation["ok"]!);
        Assert.Contains("network policy", (string?)observation["error"]);
    }

    [Fact]
    public async Task SetupEditsAndExpandsOnlyTheCurrentTenantsPolicies()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var alpha = await harness.StartAsync(PostgresServer.Tenant);
        await using var beta = await harness.StartAsync("other");
        const string route = "api/setup/authorization";
        foreach (var runtime in new[] { alpha, beta })
        {
            var client = runtime.Client;
            var yaml = $"version: 1\nscript: |\n  return [{{'id':'{runtime.Tenant}', 'action':'deny'}}]\n";
            var before = await client.GetFromJsonAsync<JsonObject>(route);
            using var preview = await client.PostAsJsonAsync(route + "/preview", new { yaml });
            preview.EnsureSuccessStatusCode();
            using var saved = await client.PostAsJsonAsync(route, new { yaml, revision = (string?)before!["revision"] });
            Assert.True(saved.IsSuccessStatusCode, await saved.Content.ReadAsStringAsync());
            using var created = await client.PostAsJsonAsync("api/agents", new
            {
                agentId = "restricted",
                rules = new { script = "return [{'id':data, 'action':'deny'}]", data = runtime.Tenant },
            });
            Assert.True(created.IsSuccessStatusCode, await created.Content.ReadAsStringAsync());
        }
        foreach (var runtime in new[] { alpha, beta })
        {
            var active = await runtime.Client.GetFromJsonAsync<JsonObject>(route);
            Assert.True((bool)active!["scripted"]!);
            Assert.Equal(runtime.Tenant, (string?)active["expandedRules"]?[0]?["id"]);
            Assert.Equal(runtime.Tenant, (string?)runtime.Main.Sessions.Authorization.Load().Value["rules"]?[0]?["id"]);
            var registry = await runtime.Client.GetFromJsonAsync<JsonObject>("api/agents");
            var agent = registry!["agents"]!.AsArray().Single(row => (string?)row?["id"] == "restricted");
            Assert.Equal(runtime.Tenant, (string?)agent?["expandedRules"]?[0]?["id"]);
            Assert.Equal(3, await harness.Database.ScalarAsync(
                "SELECT tenant_leases.min_reader_version FROM tenant_leases JOIN tenants USING(tenant_id) WHERE name=$1", runtime.Tenant));
        }
    }
}
