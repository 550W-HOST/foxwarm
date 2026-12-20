using System.Text.Json.Nodes;

namespace Foxwarm.Hosted.Operator;

internal sealed partial class OperatorStore
{
    internal Task<JsonNode> ApplicationsAsync(string state, CancellationToken token) => database.ClusterAsync(async (tx, ct) =>
    {
        if (state is not ("" or "pending" or "approved" or "rejected"))
            throw new OperatorProblem(400, "Application state must be pending, approved or rejected.");
        const string sql = """
            SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'account',foxwarm_account_info(account_id),
                'slug',slug,'note',note,'state',state,'createdAt',created_at,'decidedAt',decided_at,'tenantId',tenant_id)
                ORDER BY (state='pending') DESC,created_at DESC),'[]')::text
            FROM account_applications WHERE $1='' OR state=$1
            """;
        return JsonNode.Parse((string)(await Scalar(tx, sql, ct, state))!)!;
    }, token);

    internal Task<JsonObject> DecideAsync(Guid application, bool approve, OperatorListener listener, CancellationToken token) =>
        database.ClusterAsync(async (tx, ct) =>
        {
            string slug;
            Guid account;
            await using (var command = tx.Command("SELECT slug,account_id,state FROM account_applications WHERE id=$1 FOR UPDATE", application))
            await using (var row = await command.ExecuteReaderAsync(ct))
            {
                if (!await row.ReadAsync(ct)) throw new OperatorProblem(404, "Application not found.");
                if (row.GetString(2) != "pending") throw new OperatorProblem(409, "This application has already been decided.");
                slug = row.GetString(0);
                account = row.GetGuid(1);
            }
            int? tenant = null;
            if (approve)
            {
                var settings = listener.Provision(slug, "hosted", ct);
                (tenant, _) = await ProvisionAsync(tx, slug, "hosted", settings, ct);
                await tx.ExecuteAsync("INSERT INTO tenant_members(tenant_id,account_id) VALUES ($1,$2)", ct, tenant, account);
            }
            var state = approve ? "approved" : "rejected";
            await tx.ExecuteAsync("UPDATE account_applications SET state=$2,decided_at=now(),tenant_id=$3 WHERE id=$1", ct, application, state, tenant);
            return new JsonObject { ["id"] = application, ["state"] = state, ["slug"] = slug, ["tenantId"] = tenant };
        }, token);
}
