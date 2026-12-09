using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Providers;
using Foxwarm.Nodes;
using Foxwarm.Secrets;

namespace Foxwarm.Tests.Hosted;

public sealed partial class ProviderTenancyTests
{
    [Fact]
    public async Task FirstRegistrationAndConcurrentRotationCompleteUnderTheLeaseLock()
    {
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        const string application = "provider-rotation";
        await using var op = new PgDatabase(db.OperatorConnectionString, application);
        var store = new OperatorStore(op, KeyEncryptionKey.From(InstanceKeys.OpenOrCreate(Path.Combine(temp.Path, "kek"))));
        int id = await db.TenantIdAsync();
        var tenant = new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id));
        var registered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        var registration = tenant.WriteAsync(async (tx, ct) =>
        {
            registered.SetResult(); // TenantDb holds KEY SHARE on the live lease.
            await release.Task.WaitAsync(ct);
            return await tx.ExecuteAsync("SELECT foxwarm_register_provider_namespace($1,$2)", ct, "pool", "store");
        }, token: bound.Token);
        await registered.Task.WaitAsync(bound.Token);
        var rotation = store.RotateAsync(PostgresServer.Tenant, bound.Token);
        try
        {
            while (await db.ScalarAsync("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock')", application) is not true)
                await Task.Delay(20, bound.Token);
        }
        finally { release.TrySetResult(); }
        await registration;
        Assert.NotNull((await rotation)["setupToken"]);
        Assert.Equal(1L, await db.ScalarAsync("SELECT count(*) FROM operator_provider_namespaces WHERE tenant_id=$1", id));
    }

    [Fact]
    public async Task ExpiredEpochCannotPublishOrRegisterAProviderNamespace()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        var grants = new ProviderGrants(Deployment(temp.Path, ("shared", "extended", true)));
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        int id = await db.TenantIdAsync();
        await db.ExecuteOwnerAsync("INSERT INTO provider_grants(tenant_id,provider_id) SELECT tenant_id,'shared' FROM tenants");
        var former = new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id));
        await db.TakeLeaseAsync(id);
        await Assert.ThrowsAsync<TenantFencedException>(() => grants.LoadAsync(former, PostgresServer.Tenant, TenantProfile.Hosted, default));
        Assert.Equal(0L, await db.ScalarAsync("SELECT count(*) FROM operator_provider_namespaces"));
        Assert.False(Directory.Exists(Path.Combine(temp.Path, id.ToString())));
    }

    [Fact]
    public async Task OperatorProfileRetiresImplicitNamespacesAndKeepsMissingOrChangedDestinationsPending()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await using var op = new PgDatabase(db.OperatorConnectionString, "provider-retirement-test");
        string Root(string id) => Path.Combine(temp.Path, id);
        var key = KeyEncryptionKey.From(InstanceKeys.OpenOrCreate(Root("kek")));
        var definitions = new JsonObject();
        foreach (string provider in new[] { "moved", "missing", "ready", "legacy" })
        {
            Directory.CreateDirectory(Root(provider));
            bool scoped = provider != "legacy";
            var entry = Deployment(Root(provider), (provider, scoped ? "extended" : "legacy", scoped));
            definitions.Add(provider, entry.Root["nodeProviders"]![provider]!.DeepClone());
        }
        var deployment = Deployment(temp.Path);
        deployment.Root["nodeProviders"] = definitions;
        var store = new OperatorStore(op, key, deployment: deployment);
        const string slug = "control";
        await store.CreateAsync(slug, "operator", new("control.test"), default);
        int id = await db.TenantIdAsync(slug);
        long epoch = await db.TakeLeaseAsync(id);
        var app = db.OpenApp();
        var grants = new ProviderGrants(deployment);
        var scope = await grants.LoadAsync(new TenantDb(app, id, epoch), slug, TenantProfile.Operator, default);
        var create = new JsonObject { ["nodeId"] = "original" };
        foreach (var driver in scope.Drivers.Values) await driver.RunAsync("create", create, default);
        Assert.Equal(4, scope.Drivers.Count);
        await new TenantLease(app, slug, 2).ReleaseAsync(new LeaseGrant(id, slug, "test", epoch), default);

        // The same command still runs, but now mounts a different backing store. Old live
        // handles must not allocate there or retire its same-numbered tenant.
        Directory.Move(Root("moved"), Root("old-store"));
        Directory.CreateDirectory(Root("moved"));
        Deployment(Root("moved"));
        var otherInstallation = Directory.CreateDirectory(Path.Combine(Root("moved"), id.ToString())).FullName;
        File.WriteAllText(Path.Combine(otherInstallation, "sibling.node"), "");
        var stale = scope.Drivers["moved"];
        await Assert.ThrowsAsync<NodeProviderException>(() => stale.RunAsync("create", create, default));
        await Assert.ThrowsAsync<NodeProviderException>(() => stale.RunAsync("retire-tenant", null, default));
        Assert.False(File.Exists(Path.Combine(otherInstallation, "original.node")));
        Assert.True(File.Exists(Path.Combine(otherInstallation, "sibling.node")));
        var missing = definitions["missing"]!.DeepClone();
        definitions.Remove("missing");

        await store.SuspendAsync(slug, default);
        await store.DeleteAsync(slug, default);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(35));
        var worker = store.RunDeletionLoopAsync(stop.Token);
        try
        {
            JsonArray pending;
            do
            {
                await Task.Delay(50, stop.Token);
                pending = (await store.ReadDeletionsAsync(stop.Token)).AsArray();
            } while (pending.Count != 2 || pending.Any(item => item!["reason"]?.ToString() == "pending"));
            Assert.Equal("providerUnavailable", pending[0]!["reason"]?.ToString());
            Assert.Equal("namespaceMismatch", pending[1]!["reason"]?.ToString());
            Assert.Equal(File.ReadAllText(Path.Combine(Root("old-store"), "resource-namespace")), pending[1]!["resourceNamespace"]?.ToString());
            Assert.False(Directory.Exists(Path.Combine(Root("ready"), id.ToString())));
            Assert.True(File.Exists(Path.Combine(otherInstallation, "sibling.node")));
        }
        finally { stop.Cancel(); await worker; }
        Assert.DoesNotContain(Calls(Root("legacy")), call => call.ContainsKey("resourceNamespace") || call.ContainsKey("tenantId")
            || call["operation"]?.ToString() == "retire-tenant");

        definitions["missing"] = missing;
        definitions["moved"]!["args"]![1] = Root("old-store");
        await db.ExecuteOwnerAsync("UPDATE operator_provider_namespaces SET retry_after=now()");
        using var resumed = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var recovery = new OperatorStore(op, key, deployment: deployment).RunDeletionLoopAsync(resumed.Token);
        try
        {
            while (await db.ScalarAsync("SELECT tenant_id FROM tenants WHERE name='control'") is not null)
                await Task.Delay(50, resumed.Token);
        }
        finally { resumed.Cancel(); await recovery; }
        Assert.False(Directory.Exists(Path.Combine(Root("old-store"), id.ToString())));
        Assert.False(Directory.Exists(Path.Combine(Root("missing"), id.ToString())));
        Assert.True(File.Exists(Path.Combine(Root("legacy"), "legacy", "original.node")));
        Assert.True(File.Exists(Path.Combine(otherInstallation, "sibling.node")));
    }
}
