using System.Text.Json.Nodes;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Secrets;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed partial class OperatorProjectionTests
{
    private sealed class Api(OperatorStore store, OperatorListener listener, string token)
    {
        internal async Task<(int Status, JsonNode? Json)> Call(string method, string path, string? body = null)
        {
            var ctx = new Microsoft.AspNetCore.Http.DefaultHttpContext();
            ctx.Request.Method = method;
            ctx.Request.Host = new(listener.Origin.Authority);
            ctx.Request.Headers.Authorization = "Bearer " + token;
            ctx.Request.Path = OperatorServer.Path + path;
            if (body is not null) ctx.Request.Body = new MemoryStream(System.Text.Encoding.UTF8.GetBytes(body));
            ctx.Response.Body = new MemoryStream();
            await OperatorServer.Dispatch(ctx, store, listener);
            ctx.Response.Body.Position = 0;
            return (ctx.Response.StatusCode, await JsonNode.ParseAsync(ctx.Response.Body));
        }
    }

    [Fact]
    public async Task SlugOnlyProvisioningAppliesWholeDefaultGroupsAndProjectsTheCurrentBudget()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var root = new TempDirectory();
        var key = Path.Combine(root.Path, "model-key");
        await File.WriteAllTextAsync(key, "test-upstream-token");
        var deployment = Foxwarm.Hosted.DeploymentConfiguration.Parse($$$"""
            url: https://{slug}.example.test:8443/app
            health: {port: 3000}
            blobs: {backend: postgres}
            operator:
              url: https://ops.example.test
              port: 8080
              tenantDefaults:
                limits: {busyTurns: 2, platformWeeklyUsd: 0.75}
                grants: {pool: {nodes: 2, execs: 4}}
            nodeProviders: {pool: {type: executable, tenancy: per-tenant, command: echo} }
            platformModels:
              default: shared/chat
              defaultWeeklyBudgetUsd: 1.25
              providers:
                shared:
                  apiKeyFile: {{{key}}}
                  models: [{id: chat, pricing: {cached: 1, input: 2, output: 3, cacheWrite: 3, cacheWrite12h: 4}}]
            """);
        var store = new OperatorStore(db.OpenApp(db.OperatorConnectionString), HostedTestBackend.Kek, deployment: deployment);
        var token = await OperatorStore.IssueAsync(db.OpenOwner(), default);
        var api = new Api(store, OperatorListener.From(deployment), token);
        var defaults = (await api.Call("GET", "/defaults")).Json!;
        Assert.Equal(1.25m, (decimal)defaults["defaultWeeklyBudgetUsd"]!);
        Assert.Equal("https://{slug}.example.test:8443/app", (string?)defaults["tenantUrl"]);
        var (status, receipt) = await api.Call("POST", "/tenants", """{"slug":"sample"}""");
        Assert.Equal(201, status);
        Assert.Equal("https://sample.example.test:8443/app", (string?)receipt!["url"]);
        var sample = (await api.Call("GET", "/tenants/sample")).Json!;
        Assert.Equal(.75m, (decimal)sample["platform"]!["budgetUsd"]!);
        Assert.Equal(4, (int)(await store.ReadGrantsAsync("sample", default))["pool"]!["execs"]!);
        Assert.Equal(0, (int)(await store.ReadGrantsAsync("sample", default))["pool"]!["ports"]!);
        Assert.Equal(200, (await api.Call("PATCH", "/tenants/sample", """{"limits":{"platformWeeklyUsd":0}}""")).Status);
        Assert.Equal(0m, (decimal)(await store.ReadAsync("sample", default))["platform"]!["budgetUsd"]!);
        Assert.Equal(400, (await api.Call("PATCH", "/tenants/sample", """{"limits":{"platformWeeklyUsd":-0.5}}""")).Status);
        Assert.Equal(201, (await api.Call("POST", "/tenants", """{"slug":"custom","limits":{},"grants":{}}""")).Status);
        Assert.Empty((await store.ReadGrantsAsync("custom", default)).AsObject());
        Assert.Equal(1.25m, (decimal)(await store.ReadAsync("custom", default))["platform"]!["budgetUsd"]!);
    }

    [Fact]
    public async Task GrantReadReturnsOnlyNumericQuotaFieldsAndDoesNotEchoMalformedValues()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var root = new TempDirectory();
        await using var op = new PgDatabase(db.OperatorConnectionString, "quota-projection");
        var store = new OperatorStore(
            op,
            KeyEncryptionKey.From(InstanceKeys.OpenOrCreate(Path.Combine(root.Path, "kek")))
        );
        await db.ExecuteOwnerAsync(
            """
            INSERT INTO provider_grants(tenant_id,provider_id,quotas) SELECT tenant_id,'pool','{"execs":0,"extra":{"note":"fixture-extra"}}' FROM tenants
            """
        );
        var quota = (await store.ReadGrantsAsync(PostgresServer.Tenant, default))[
            "pool"
        ]!.AsObject();
        Assert.Equal(4, quota.Count);
        Assert.Equal(10, (int)quota["nodes"]!);
        Assert.Equal(0, (int)quota["execs"]!);
        Assert.Equal(60, (int)quota["lifecycleActionsPerHour"]!);
        Assert.Equal(0, (int)quota["ports"]!);
        await db.ExecuteOwnerAsync(
            "UPDATE provider_grants SET quotas='{\"execs\":0,\"ports\":4}'"
        );
        var nonzero = (await store.ReadGrantsAsync(PostgresServer.Tenant, default))[
            "pool"
        ]!.AsObject();
        Assert.Equal(4, (int)nonzero["ports"]!);
        await db.ExecuteOwnerAsync(
            "UPDATE provider_grants SET quotas='{\"nodes\":\"fixture-invalid\"}'"
        );
        var problem = await Assert.ThrowsAsync<OperatorProblem>(() =>
            store.ReadGrantsAsync(PostgresServer.Tenant, default)
        );
        Assert.Equal(409, problem.Status);
        Assert.DoesNotContain("fixture-invalid", problem.Message);
        await db.ExecuteOwnerAsync("UPDATE provider_grants SET quotas='{\"ports\":-1}'");
        var portProblem = await Assert.ThrowsAsync<OperatorProblem>(() =>
            store.ReadGrantsAsync(PostgresServer.Tenant, default)
        );
        Assert.Equal(409, portProblem.Status);
    }

    [Fact]
    public async Task ARecreatedSlugAndAnOldHeartbeatKeepTheirLiveOwnerButHaveNoCurrentSample()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var root = new TempDirectory();
        await using var op = new PgDatabase(db.OperatorConnectionString, "placement-projection");
        var store = new OperatorStore(
            op,
            KeyEncryptionKey.From(InstanceKeys.OpenOrCreate(Path.Combine(root.Path, "kek")))
        );
        const string slug = "reused",
            boot = "same-boot";
        async Task<LeaseGrant> Create()
        {
            await store.CreateAsync(slug, "hosted", new(slug + ".test"), default);
            var id = await db.TenantIdAsync(slug);
            return new LeaseGrant(id, slug, boot, await db.TakeLeaseAsync(id, boot));
        }
        var original = await Create();
        var registry = new ReplicaRegistry(db.OpenApp());
        Task Beat(int id) =>
            registry.HeartbeatAsync(
                boot,
                default,
                new JsonObject
                {
                    [slug] = new JsonObject
                    {
                        ["tenantId"] = id,
                        ["epoch"] = original.Epoch,
                        ["hot"] = 4,
                        ["busy"] = 1,
                        ["providerProblems"] = new JsonObject { ["pool"] = "describe-failed" },
                    },
                }.ToJsonString()
            );
        async Task<JsonNode> Sample() =>
            (await store.PlacementAsync(default))["tenants"]!
                .AsArray()
                .Single(t => (string?)t!["slug"] == slug)!;
        async Task Unknown()
        {
            var row = await Sample();
            Assert.Equal(boot, (string?)row["owner"]);
            Assert.Equal(original.Epoch, (long)row["epoch"]!);
            Assert.Null(row["hot"]);
            Assert.Null(row["busy"]);
            Assert.Null(row["providerProblems"]);
        }
        await Beat(original.TenantId);
        Assert.Equal("describe-failed", (string?)(await Sample())["providerProblems"]!["pool"]);
        var lease = new TenantLease(db.OpenApp(), slug, 2);
        await lease.ReleaseAsync(original, default);
        await store.SuspendAsync(slug, default);
        await store.DeleteAsync(slug, default);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var worker = store.RunDeletionLoopAsync(stop.Token);
        try
        {
            while (await db.ScalarAsync("SELECT 1 FROM tenants WHERE name=$1", slug) is int)
                await Task.Delay(25, stop.Token);
        }
        finally
        {
            stop.Cancel();
            await worker;
        }
        var next = await Create();
        Assert.NotEqual(original.TenantId, next.TenantId);
        Assert.Equal(original.Epoch, next.Epoch);
        await Unknown();
        await Beat(next.TenantId);
        Assert.Equal(4, (int)(await Sample())["hot"]!);
        await db.ExecuteOwnerAsync("UPDATE replicas SET heartbeat_at=now()-interval '1 hour'");
        await Unknown();
    }
}
