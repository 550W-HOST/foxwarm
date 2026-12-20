using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Providers;
using Foxwarm.Hosted.Runtimes;
using Foxwarm.Nodes;
using Foxwarm.Secrets;
using Foxwarm.Tools;

namespace Foxwarm.Tests.Hosted;

public sealed partial class ProviderTenancyTests
{
    [Theory]
    [InlineData(true, true)]
    [InlineData(true, false)]
    [InlineData(false, false)]
    public async Task ConnectedProviderClosesOnSuspendAndDeleteOrIdleRelease(bool suspend, bool pendingExec)
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        var deployment = Deployment(temp.Path, ("shared", "extended", true));
        deployment.Root["nodeProviders"]!["shared"]!["timeoutSeconds"] = JsonNode.Parse("60");
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await db.ExecuteOwnerAsync("INSERT INTO provider_grants(tenant_id,provider_id) SELECT tenant_id,'shared' FROM tenants");
        var slug = PostgresServer.Tenant;
        var key = Path.Combine(temp.Path, "kek", "current.key");
        var kek = KeyEncryptionKey.From(InstanceKeys.OpenOrCreate(key));
        var boot = new HostedBootstrap(null, null, slug, PostgresServer.AppRole,
            ScratchRoot: Path.Combine(temp.Path, "scratch"), KekFile: key);
        var timings = new LeaseTimings(TimeSpan.FromSeconds(15), TimeSpan.FromMilliseconds(150), TimeSpan.FromSeconds(5));
        var endpoint = new IPEndPoint(IPAddress.Loopback, 0);
        var options = new TenantReplicaOptions("provider-host", null, null, endpoint,
            s => $"http://{s}.test", timings, TimeSpan.FromSeconds(8), 2)
        {
            Mesh = new(endpoint, "127.0.0.1", System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)),
            MaxInFlight = pendingExec ? 1 : TenantDb.DefaultMaxInFlight,
        };
        MainHostRuntime current = null!;
        var exited = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var replica = new TenantReplica(options, db.OpenApp(), db.AppConnectionString,
            async (context, ct) => current = (MainHostRuntime)await HostedEntry.CreateTenantRuntimeAsync(context, boot, deployment, ct),
            _ => { }, code => exited.TrySetResult(code));
        using var stop = new CancellationTokenSource();
        var serving = replica.RunAsync(stop.Token);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var token = timeout.Token;
        try
        {
            await replica.Serving.WaitAsync(token);
            var generation = await replica.Activations!.ActivateAsync(slug, token: token);
            var sessions = current.Host.Sessions;
            var owner = await sessions.CreateNamedAsync("main", "work", null, null);
            var registry = sessions.NodeProviders;
            await registry.LifecycleAsync("create", "shared", "shared/one", new(), owner.Id, owner.Agent, token);
            await sessions.SelectNodeAsync(owner, "shared/one");
            await registry.RequestServiceAsync("shared/one", "vscode-fs", "stat", new(), token);
            var channel = registry.LiveServiceTarget("shared/one", "vscode-fs", 1);
            var disconnected = new TaskCompletionSource<Guid>(TaskCreationOptions.RunContinuationsAsynchronously);
            registry.ServicesDisconnected += (id, _) => disconnected.TrySetResult(id);

            if (suspend)
            {
                await using var admin = new PgDatabase(db.OperatorConnectionString, "provider-operator");
                var store = new OperatorStore(admin, kek);
                var fenced = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                using var lost = generation.Fence.Lost.Register(() => fenced.TrySetResult());
                Task<JsonObject> suspending;
                if (pendingExec)
                {
                    // Keep the owner's mutation admitted until the same reconciliation the
                    // periodic loop runs has observed the foreground-to-background transition.
                    using var mutation = owner.Entry.AdmitMutation();
                    var backend = await registry.AdmitExecAsync("shared/one", token);
                    using var wait = CancellationTokenSource.CreateLinkedTokenSource(token);
                    var command = owner.Executor.ExecuteAsync(owner.Id,
                        new JsonObject { ["command"] = "background", ["timeout"] = 30 }, wait.Token, backend: backend);
                    while (await db.ScalarAsync("SELECT 1 FROM state_documents WHERE name='running-exec'") is null)
                        await Task.Delay(10, token);

                    // Hold the only tenant database slot until renewal observes suspension.
                    // The exec has changed in memory, but its registry write is still pending.
                    var tenant = Assert.IsType<PostgresStorageContext>(sessions.Storage).Database;
                    var occupied = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    var slot = tenant.ReadAsync(async (_, ct) =>
                    {
                        occupied.TrySetResult();
                        await fenced.Task.WaitAsync(ct);
                        return true;
                    }, token: token);
                    await occupied.Task.WaitAsync(token);
                    var cancelled = wait.CancelAsync();
                    while (!(bool)owner.Executor.Tracked.Single()["notifyOnCompletion"]!)
                        await Task.Delay(10, token);
                    Assert.False(command.IsCompleted);
                    suspending = store.SuspendAsync(slug, token);
                    await Task.WhenAll(slot, cancelled).WaitAsync(token);
                    await command.WaitAsync(token);
                    await owner.Executor.ReconcileNowAsync().WaitAsync(token);
                }
                else
                {
                    // Hold the final Session save behind renewal's loss of the grant.
                    var held = owner.Entry.SaveLane.MutateIdentityAsync(() => fenced.Task.WaitAsync(token));
                    suspending = store.SuspendAsync(slug, token);
                    await held;
                }
                Assert.Equal("suspended", (string?)(await suspending)["state"]);
                Assert.Equal("deleting", (string?)(await store.DeleteAsync(slug, token))["state"]);
            }
            else
                Assert.Equal(IdleReleaseOutcome.Released,
                    await replica.Activations.TryReleaseIdleAsync(generation.Id, TimeSpan.Zero, token));

            Assert.True(await generation.Supervision.WaitAsync(token), generation.Disposed.Exception?.ToString());
            Assert.Equal(channel.ConnectionId, await disconnected.Task.WaitAsync(token));
            Assert.False(exited.Task.IsCompleted);
            Assert.False(serving.IsCompleted);
        }
        finally
        {
            stop.Cancel();
            await serving.WaitAsync(TimeSpan.FromSeconds(15));
        }
    }

    [Fact]
    public async Task ARefusedExecStopMarkerDoesNotSignalTheProvider()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        var deployment = Deployment(temp.Path, ("shared", "extended", true));
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await db.ExecuteOwnerAsync("INSERT INTO provider_grants(tenant_id,provider_id) SELECT tenant_id,'shared' FROM tenants");
        await using var app = db.OpenApp();
        var id = await db.TenantIdAsync();
        var tenant = new TenantDb(app, id, await db.TakeLeaseAsync(id));
        var drivers = await new ProviderGrants(deployment).LoadAsync(tenant, PostgresServer.Tenant, TenantProfile.Hosted, default);
        using var hub = new NodeConnectionHub(Path.Combine(temp.Path, "native"));
        await using var nodes = new NodeProviderRegistry(hub, deployment.Root["nodeProviders"]!.AsObject(), tenant: drivers);
        await nodes.LifecycleAsync("create", "shared", "shared/job", new(), "s", "main", default);
        var backend = await nodes.AdmitExecAsync("shared/job", default);
        await using var manager = new LocalExecManager(temp.Path, _ => temp.Path, (_, _, _) => Task.CompletedTask,
            documents: new PgStateDocuments(tenant))
        {
            ResolveProviderBackend = nodes.ResolveExecBackend,
            ResolveProviderStop = (_, _, _, _) =>
            {
                // Stop was admitted while the lease was live. Fence just its marker write.
                tenant.Close();
                return Task.FromResult<ProviderExecBackend?>(backend);
            },
        };
        await manager.ExecuteAsync("s", new() { ["command"] = "held", ["timeout"] = 1 }, default, backend: backend);
        var job = Assert.Single(manager.Running("s"));
        await Assert.ThrowsAsync<Foxwarm.Sessions.HostShuttingDownException>(() => manager.StopAsync("s", job.Id, default));
        Assert.DoesNotContain(Calls(temp.Path), call => (string?)call["operation"] == "exec-stop");
    }

    [Fact]
    public async Task ConcurrentQuotaCountsStartsInFlightAndRestoredJobsWithoutTakingAResidentRpcSlot()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        var deployment = Deployment(temp.Path,("shared","extended",true));
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await db.ExecuteOwnerAsync("INSERT INTO provider_grants(tenant_id,provider_id,quotas) SELECT tenant_id,'shared','{\"execs\":1}' FROM tenants");
        int id = await db.TenantIdAsync();
        var slug = PostgresServer.Tenant;
        var tenant = new TenantDb(db.OpenApp(),id,await db.TakeLeaseAsync(id));
        var drivers = await new ProviderGrants(deployment).LoadAsync(tenant,slug,TenantProfile.Hosted,default);
        using var hub = new NodeConnectionHub(Path.Combine(temp.Path,"native")) { AdmitCall = _ => throw new InvalidOperationException("Resident RPC slot was taken") };
        await using var registry = new NodeProviderRegistry(hub,deployment.Root["nodeProviders"]!.AsObject(),tenant:drivers);
        await registry.LifecycleAsync("create","shared","shared/test",new(),"s","main",default);
        var backend = await registry.AdmitExecAsync("shared/test",default);
        var documents = new PgStateDocuments(tenant);
        LocalExecManager Manager() => new(temp.Path,_=>temp.Path,(_,_,_)=>Task.CompletedTask,documents:documents) { ResolveProviderBackend=registry.ResolveExecBackend };
        Task<JsonObject> Run(LocalExecManager manager) => manager.ExecuteAsync("s",new JsonObject { ["command"]="held job",["timeout"]=1 },default,backend:backend);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        var holdPath = Path.Combine(temp.Path,"hold-start");
        File.WriteAllText(holdPath,"");
        await using (var first = Manager())
        {
            var running = Run(first);
            try
            {
                while (!Calls(temp.Path).Any(call=>call["operation"]?.ToString()=="exec-start")) await Task.Delay(20,stop.Token);
                Assert.Equal("NODE_PROVIDER_EXEC_LIMIT",(await Assert.ThrowsAsync<NodeProviderException>(()=>Run(first))).Code);
            }
            finally { File.Delete(holdPath); }
            await running.WaitAsync(stop.Token);
            Assert.Equal(1,first.TrackedCount);
        }
        await using var restored = Manager();
        await restored.RegisterRecordsAsync(_=>true);
        Assert.Equal(1,restored.TrackedCount);
        Assert.Equal("NODE_PROVIDER_EXEC_LIMIT",(await Assert.ThrowsAsync<NodeProviderException>(()=>Run(restored))).Code);
        Assert.Single(Calls(temp.Path),call=>call["operation"]?.ToString()=="exec-start");
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task BootChecksActualDriversAndReportsUnavailableOnesWithoutCredentials(bool master)
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        var deployment = Deployment(temp.Path,("extended","extended",true),("legacy","legacy",false),
            ("mismatch","legacy",true),("broken","broken",true),("duplicate","duplicate",true),("ungranted","extended",true),("child","extended",true));
        deployment.Root["nodeProviders"]!["child"]!["parentNode"] = "ungranted/anchor";
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var slug = PostgresServer.Tenant;
        if (master) await db.ExecuteOwnerAsync("UPDATE tenants SET profile='operator', pinned_role='master-host'");
        await db.ExecuteOwnerAsync("INSERT INTO provider_grants(tenant_id,provider_id) SELECT tenant_id,id FROM tenants CROSS JOIN unnest(ARRAY['extended','broken','mismatch','duplicate','child']) id");
        var key = Path.Combine(temp.Path,"kek","current.key");
        _ = InstanceKeys.OpenOrCreate(key);
        var boot = new HostedBootstrap(null,null,slug,PostgresServer.AppRole,ScratchRoot:Path.Combine(temp.Path,"scratch"),KekFile:key)
        {
            Role = master ? ReplicaRoles.MasterHost : ReplicaRoles.General,
            AgentsVolume = master ? Directory.CreateDirectory(Path.Combine(temp.Path,"operator-agents")).FullName : null,
        };
        var timings = new LeaseTimings(TimeSpan.FromSeconds(15),TimeSpan.FromSeconds(1),TimeSpan.FromSeconds(5));
        using var stop = new CancellationTokenSource();
        MainHostRuntime current = null!;
        var replica = new TenantReplica(new TenantReplicaOptions("provider-host",null,null,new IPEndPoint(IPAddress.Loopback,0),
            s=>$"http://{s}.test",timings,TimeSpan.FromSeconds(5),2) { Role=master?ReplicaRoles.MasterHost:ReplicaRoles.General,
                Mesh=new(new(IPAddress.Loopback,0),"127.0.0.1",System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)) },db.OpenApp(),db.AppConnectionString,
            async (context,ct)=>current=(MainHostRuntime)await HostedEntry.CreateTenantRuntimeAsync(context,boot,deployment,ct), _=>{},
            code=>throw new InvalidOperationException("Unexpected exit " + code));
        var serving = replica.RunAsync(stop.Token);
        try
        {
            await replica.Serving.WaitAsync(TimeSpan.FromSeconds(10));
            await replica.Activations!.ActivateAsync(slug);
            var registry = current.Host.Sessions.NodeProviders;
            Assert.True(registry.HasProvider("extended"));
            Assert.Equal(master,registry.HasProvider("legacy"));
            Assert.Equal(master,registry.HasProvider("ungranted"));
            Assert.False(registry.HasProvider("mismatch"));
            Assert.False(registry.HasProvider("broken"));
            Assert.False(registry.HasProvider("duplicate"));
            var calls = Calls(temp.Path);
            Assert.Equal(master,calls.Any(c=>c["providerId"]?.ToString()=="legacy"));
            Assert.All(calls.Where(c=>c["providerId"]?.ToString()=="legacy"),c=>Assert.False(c.ContainsKey("tenantId")));
            using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(6));
            string? raw;
            while ((raw=await db.ScalarAsync("SELECT (capacity->'tenants'->$1->'providerProblems')::text FROM replicas WHERE name='provider-host'",slug) as string) is null)
                await Task.Delay(20,bound.Token);
            var problems = JsonNode.Parse(raw)!.AsObject();
            Assert.Equal(master ? 3 : 4, problems.Count);
            Assert.Equal(master, registry.HasProvider("child"));
            if (!master) Assert.Equal("parent-not-granted", problems["child"]!.ToString());
            Assert.Equal("describe-failed",problems["duplicate"]!.ToString());
            Assert.Equal("tenancy-mismatch",problems["mismatch"]!.ToString());
            Assert.Equal("describe-failed",problems["broken"]!.ToString());
            if (master)
            {
                var choices = current.Host.Sessions.Capabilities.Providers!.Drivers;
                Assert.Null(choices["legacy"].Quotas);
                Assert.Null(choices["ungranted"].Quotas);
                Assert.Equal(new ProviderQuotas(),choices["extended"].Quotas);
            }
            else
            {
                await db.ExecuteOwnerAsync("DELETE FROM provider_grants WHERE provider_id='extended'; UPDATE tenants SET settings_revision=settings_revision+1; SELECT pg_notify('foxwarm_tenants',tenant_id::text) FROM tenants");
                while (replica.Activations.Current(slug) is not null) await Task.Delay(25,bound.Token);
                await replica.Activations.ActivateAsync(slug);
                Assert.False(current.Host.Sessions.NodeProviders.HasProvider("extended"));
            }
        }
        finally { stop.Cancel(); await serving.WaitAsync(TimeSpan.FromSeconds(15)); }
    }
}
