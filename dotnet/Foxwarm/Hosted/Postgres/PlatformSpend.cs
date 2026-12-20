using Foxwarm.Models;

namespace Foxwarm.Hosted.Postgres;

internal static class PlatformSpend
{
    internal static async Task<PlatformBudget> OpenAsync(TenantDb db, decimal budget, TimeProvider clock, CancellationToken token)
    {
        var (created, period, spend) = await db.ReadAsync(async (tx, ct) =>
        {
            await using var cmd = tx.Command("SELECT created_at,period_start,spent_usd FROM tenants CROSS JOIN foxwarm_platform_spend() WHERE tenant_id=$1", db.TenantId);
            await using var row = await cmd.ExecuteReaderAsync(ct);
            if (!await row.ReadAsync(ct)) throw new InvalidDataException("Tenant platform spending record is missing.");
            return (row.GetDateTime(0), row.GetDateTime(1), row.GetDecimal(2));
        }, token: token);
        return new(created, budget, period, spend, (start, cost, batch) => db.WriteAsync(async (tx, ct) =>
            await tx.ExecuteAsync("SELECT foxwarm_add_platform_spend($1,$2,$3)", ct, start, cost, batch)), clock);
    }
}