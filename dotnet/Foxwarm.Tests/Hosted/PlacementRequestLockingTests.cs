using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Storage;
using Xunit;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class PlacementRequestLockingTests
{
    [Fact]
    public async Task InstallationWriterCanRaiseItsFloorWhileTheOperatorHoldsTheTenantLock()
    {
        await using var test = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await test.TenantIdAsync();
        var tenant = new TenantDb(test.OpenApp(), id, await test.TakeLeaseAsync(id));
        await using var op = new PgDatabase(test.OperatorConnectionString, "operator");
        await op.ClusterAsync(async (tx, ct) =>
        {
            await tx.ExecuteAsync("SELECT 1 FROM tenants WHERE tenant_id=$1 FOR UPDATE", ct, id);
            var document = new PgStateDocuments(tenant).Open(StateDocumentName.Installation);
            await Task.Run(() => document.ReplaceText("{\"minimumReaderVersion\":2}", ct)).WaitAsync(TimeSpan.FromSeconds(5));
            return true;
        }, default);
        Assert.Equal(2, await test.ScalarAsync("SELECT min_reader_version FROM tenant_leases WHERE tenant_id=$1", id));
    }

    [Fact]
    public async Task AnIdenticalRequestWhoseLeaseExpiredDuringTheLockWaitIsStale()
    {
        await using var test = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await using var op = new PgDatabase(test.OperatorConnectionString, "placement-duplicate-expiry");
        var id = await test.TenantIdAsync(PostgresServer.Tenant);
        await test.RegisterBootsAsync("source");
        var epoch = await test.TakeLeaseAsync(id,"source");
        var requests = new ReplicaPlacementRequests(op,LeaseTimings.Default);
        Task<PlacementRequestResult> Request() => requests.RequestTenantAsync(PostgresServer.Tenant,id,"source",epoch,PlacementAction.Release,default);
        Assert.Equal(PlacementRequestResult.Accepted,await Request());
        await test.ExecuteOwnerAsync("UPDATE tenant_leases SET expires_at=clock_timestamp()+interval '1 second' WHERE state='active'");
        await using var holder = new Npgsql.NpgsqlConnection(test.OwnerConnectionString);
        await holder.OpenAsync();
        await using var tx = await holder.BeginTransactionAsync();
        await using var locking = new Npgsql.NpgsqlCommand("SELECT 1 FROM tenant_leases WHERE tenant_id=$1 FOR NO KEY UPDATE",holder,tx);
        locking.Parameters.Add(PgTx.Parameter(id));
        await locking.ExecuteScalarAsync();
        var retry = Request();
        await WaitUntilWaitingOrDone(test,retry,"placement-duplicate-expiry");
        Assert.False(retry.IsCompleted);
        while (!Equals(await test.ScalarAsync("SELECT clock_timestamp()>=expires_at FROM tenant_leases WHERE tenant_id=$1",id),true)) await Task.Delay(15);
        await tx.RollbackAsync();
        Assert.Equal(PlacementRequestResult.Stale, await retry);
    }

    private static async Task WaitUntilWaitingOrDone(HostedTestDatabase test, Task request, string applicationName)
    {
        using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (!request.IsCompleted && !Equals(await test.ScalarAsync("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock')",applicationName),true))
            await Task.Delay(10,bound.Token);
    }

}
