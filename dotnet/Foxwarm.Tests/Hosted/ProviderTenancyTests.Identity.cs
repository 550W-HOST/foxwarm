using System.Text.Json.Nodes;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Providers;
using Foxwarm.Nodes;
using Foxwarm.Secrets;

namespace Foxwarm.Tests.Hosted;

public sealed partial class ProviderTenancyTests
{
    [Theory]
    [InlineData("42", true)]
    [InlineData("43", false)]
    [InlineData("\"42\"", false)]
    [InlineData("42.1", false)]
    [InlineData("null", false)]
    [InlineData(null, false)]
    public void TenantIdentityEchoRequiresTheSameJsonInteger(string? echo, bool matches)
    {
        var request = new JsonObject
        {
            ["protocol"] = "foxwarm-node-provider", ["operation"] = "connect", ["providerId"] = "shared",
            ["requestId"] = "request", ["tenantId"] = 42,
        };
        var reply = (JsonObject)request.DeepClone();
        reply.Remove("tenantId");
        if (echo is not null) reply["tenantId"] = JsonNode.Parse(echo);
        reply["ok"] = true;
        reply["result"] = new JsonObject();
        if (matches)
            Assert.IsType<JsonObject>(ExecutableNodeProvider.ParseResponse("connect", request, reply));
        else
            Assert.Equal("NODE_PROVIDER_TENANT_MISMATCH", Assert.Throws<NodeProviderException>(() =>
                ExecutableNodeProvider.ParseResponse("connect", request, reply)).Code);
    }

    [Fact]
    public async Task RecreatedSlugCannotSeeOrOperateTheDeletedTenantsProviderNamespace()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var app = db.OpenApp();
        await using var op = new PgDatabase(db.OperatorConnectionString, "provider-identity-test");
        var deployment = Deployment(temp.Path, ("shared", "extended", true));
        var key = KeyEncryptionKey.From(InstanceKeys.OpenOrCreate(Path.Combine(temp.Path, "kek")));
        var store = new OperatorStore(op, key, deployment: deployment);
        var grants = new ProviderGrants(deployment);
        const string slug = "reused";
        ExecutableNodeProvider? previous = null;

        async Task<int> CreateAndUse(bool original)
        {
            await store.CreateAsync(slug, "hosted", new("reused.test"), default);
            int id = await db.TenantIdAsync(slug);
            await db.ExecuteOwnerAsync("INSERT INTO provider_grants(tenant_id,provider_id) SELECT tenant_id,'shared' FROM tenants WHERE name='reused'");
            long epoch = await db.TakeLeaseAsync(id);
            try
            {
                var selected = await grants.LoadAsync(new TenantDb(app, id, epoch), slug, TenantProfile.Hosted, default);
                using var hub = new NodeConnectionHub(Path.Combine(temp.Path, "core-" + id));
                await using var nodes = new NodeProviderRegistry(hub, deployment.Root["nodeProviders"]!.AsObject(), tenant: selected);
                if (!original)
                {
                    Assert.Empty(await nodes.ListAsync(default));
                    Assert.Null(await nodes.ResolveAsync("shared/old", default));
                }
                var local = original ? "old" : "new";
                await nodes.LifecycleAsync("create", "shared", "shared/" + local, new(), "s", "main", default);
                var item = Assert.Single(await nodes.ListAsync(default));
                Assert.Equal("shared/" + local, item!["id"]!.ToString());
                if (original)
                {
                    previous = selected.Drivers["shared"];
                    var backend = await nodes.AdmitExecAsync("shared/old", default);
                    var started = await backend.StartAsync("wait for retirement", null, null, () => {}, default);
                    Assert.True(started.Pid > 0);
                }
                return id;
            }
            finally
            {
                await new TenantLease(app, slug, 2).ReleaseAsync(new LeaseGrant(id, slug, "test", epoch), default);
            }
        }

        var oldId = await CreateAndUse(true);
        await store.ChangeGrantAsync(slug, "shared", null, grants, default);
        await store.SuspendAsync(slug, default);
        await store.DeleteAsync(slug, default);
        // An otherwise successful receipt for another destination cannot discharge the obligation.
        File.WriteAllText(Path.Combine(temp.Path, "wrong-namespace-retire-tenant"), "");
        using (var stop = new CancellationTokenSource(TimeSpan.FromSeconds(30)))
        {
            var deleting = store.RunDeletionLoopAsync(stop.Token);
            try
            {
                while (!(await store.ReadDeletionsAsync(stop.Token)).AsArray().Any(item =>
                    item?["status"]?.ToString() == "providerCleanupPending" && item["reason"]?.ToString() == "namespaceMismatch"))
                    await Task.Delay(50, stop.Token);
                Assert.Equal("deleting", (await store.ReadAsync(slug, stop.Token))["state"]!.ToString());
                // A baseline operator invokes the original SQL finalizer without
                // considering the Provider queue. Its transaction must leave the key and lease.
                var deletionEpoch = await db.ScalarAsync("SELECT deletion_epoch FROM tenant_leases WHERE tenant_id=$1", oldId);
                var refused = await Assert.ThrowsAsync<Npgsql.PostgresException>(() => op.ClusterAsync((tx, ct) =>
                    tx.ExecuteAsync("SELECT foxwarm_operator_finish_delete($1,$2)", ct, oldId, deletionEpoch), stop.Token));
                Assert.Equal(Npgsql.PostgresErrorCodes.ForeignKeyViolation, refused.SqlState);
                Assert.Equal(1L, await db.ScalarAsync("SELECT count(*) FROM tenant_keys JOIN tenant_leases USING(tenant_id) WHERE tenant_id=$1", oldId));
                Assert.True(File.Exists(Path.Combine(temp.Path, "stopped-" + oldId)));
                await Assert.ThrowsAsync<NodeProviderException>(() => previous!.RunAsync("create", new() { ["nodeId"] = "late" }, default));
                Assert.False(Directory.Exists(Path.Combine(temp.Path, oldId.ToString())));
            }
            finally { stop.Cancel(); await deleting; }
        }
        File.Delete(Path.Combine(temp.Path, "wrong-namespace-retire-tenant"));
        await db.ExecuteOwnerAsync("UPDATE operator_provider_namespaces SET retry_after=now()");
        using (var stop = new CancellationTokenSource(TimeSpan.FromSeconds(20)))
        {
            var recovery = new OperatorStore(op, key, deployment: deployment).RunDeletionLoopAsync(stop.Token);
            try
            {
                while (await db.ScalarAsync("SELECT tenant_id FROM tenants WHERE name='reused'") is not null)
                    await Task.Delay(50, stop.Token);
            }
            finally { stop.Cancel(); await recovery; }
        }
        var newId = await CreateAndUse(false);
        Assert.NotEqual(oldId, newId);
        var retirements = Calls(temp.Path).Where(call => call["operation"]?.ToString() == "retire-tenant").ToArray();
        Assert.True(retirements.Length >= 2);
        Assert.All(retirements, call => Assert.Equal(oldId, call["tenantId"]!.GetValue<int>()));
        Assert.Empty((await store.ReadDeletionsAsync(default)).AsArray());
    }
}
