using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Hosted.Operator;

internal sealed partial class OperatorStore
{
    private sealed record ProviderNamespace(int TenantId, string ProviderId, string Destination);

    // Do not hold a database connection while a driver runs, or make SQL, S3 or suspensions
    // wait for it. Concurrent workers and a restart after a lost reply may repeat retirement.
    private async Task RecoverProviderNamespacesAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                var page = await database.ClusterAsync(async (tx, token) =>
                {
                    var rows = new List<ProviderNamespace>();
                    await using var cmd = tx.Command("""
                        SELECT n.tenant_id,n.provider_id,n.resource_namespace FROM operator_provider_namespaces n
                        JOIN tenants t USING(tenant_id) JOIN operator_deletions d USING(tenant_id)
                        JOIN tenant_leases l USING(tenant_id) WHERE t.state='deleting' AND l.epoch=d.deletion_epoch
                            AND l.deletion_epoch=d.deletion_epoch AND d.sql_done AND NOT d.objects_pending
                            AND (retry_after IS NULL OR retry_after<=clock_timestamp())
                        ORDER BY retry_after NULLS FIRST,n.tenant_id,n.provider_id,n.resource_namespace LIMIT 4
                        """);
                    await using var reader = await cmd.ExecuteReaderAsync(token);
                    while (await reader.ReadAsync(token))
                        rows.Add(new(reader.GetInt32(0), reader.GetString(1), reader.GetString(2)));
                    return rows;
                }, ct);
                await Task.WhenAll(page.Select(row => RetireProviderAsync(row, ct)));
                if (page.Count == 4) continue;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (Exception error) when (!ct.IsCancellationRequested)
            {
                Console.Error.WriteLine($"[operator] Cannot advance Provider cleanup: {error.Message}");
            }
            try { await Task.Delay(TimeSpan.FromSeconds(1), ct); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
        }
    }

    private async Task RetireProviderAsync(ProviderNamespace row, CancellationToken ct)
    {
        string? problem = null;
        if (deployment?.Root["nodeProviders"]?[row.ProviderId] is not JsonObject definition
            || SessionWait.Text(definition["tenancy"]) != "per-tenant")
            problem = "providerUnavailable";
        else
        {
            var driver = new ExecutableNodeProvider(row.ProviderId, definition) { TenantId = row.TenantId };
            try
            {
                await driver.DescribeAsync(ct);
                if (driver.ResourceNamespace != row.Destination)
                    problem = "namespaceMismatch";
                else
                {
                    var result = await driver.RunAsync("retire-tenant", null, ct);
                    if (result is not JsonObject receipt || receipt.Count != 1 || receipt["retired"] is not JsonValue value
                        || !value.TryGetValue<bool>(out var retired) || !retired)
                        problem = "cleanupUnconfirmed";
                }
            }
            catch (Exception error) when (error is IOException or InvalidOperationException or JsonException)
            {
                ct.ThrowIfCancellationRequested();
                // The public status contains neither driver output nor executable configuration.
                problem = error is NodeProviderException { Code: "NODE_PROVIDER_NAMESPACE_MISMATCH" }
                    ? "namespaceMismatch" : "cleanupUnconfirmed";
            }
        }

        const string key = " WHERE tenant_id=$1 AND provider_id=$2 AND resource_namespace=$3";
        await database.ClusterAsync((tx, token) => problem is null
            ? tx.ExecuteAsync("DELETE FROM operator_provider_namespaces" + key, token, row.TenantId, row.ProviderId, row.Destination)
            : tx.ExecuteAsync("UPDATE operator_provider_namespaces SET last_problem=$4,retry_after=clock_timestamp()+interval '30 seconds'" + key,
                token, row.TenantId, row.ProviderId, row.Destination, problem), ct);
    }
}