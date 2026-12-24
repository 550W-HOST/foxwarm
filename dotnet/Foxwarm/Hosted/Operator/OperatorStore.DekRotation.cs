using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;

namespace Foxwarm.Hosted.Operator;

internal sealed partial class OperatorStore
{
    internal Task<JsonObject> RotateDekAsync(string slug, CancellationToken token) =>
        database.ClusterAsync(
            async (tx, ct) =>
            {
                var tenant = await LockAsync(tx, slug, ct);
                if (tenant.State != "active")
                    throw new OperatorProblem(
                        409,
                        "Only an active tenant can rotate its data key."
                    );
                var level = await Scalar(tx, "SELECT foxwarm_has_connections($1)", ct, tenant.Id) is true ? 1307 : 1205;
                if (await HasOlderReplicaAsync(tx, ct, level))
                    throw new OperatorProblem(
                        409,
                        "Finish upgrading all live replicas before rotating a tenant data key."
                    );
                var status = (string)
                    (
                        await Scalar(
                            tx,
                            "SELECT foxwarm_dek_status(tenant_id,dek_request) FROM tenants WHERE tenant_id=$1",
                            ct,
                            tenant.Id
                        )
                    )!;
                if (status is "idle" or "complete")
                {
                    await tx.ExecuteAsync(
                        "UPDATE tenants SET dek_request=dek_request+1,settings_revision=settings_revision+1 WHERE tenant_id=$1",
                        ct,
                        tenant.Id
                    );
                    await tx.ExecuteAsync(
                        "UPDATE tenant_leases SET dek_due_at=clock_timestamp() WHERE tenant_id=$1",
                        ct,
                        tenant.Id
                    );
                    status = "requested";
                }
                return new JsonObject { ["slug"] = slug, ["dekRotation"] = status };
            },
            token
        );

    private static async Task<bool> HasOlderReplicaAsync(PgTx tx, CancellationToken ct, int level) =>
        await Scalar(
            tx,
            "SELECT 1 FROM replicas WHERE binary_level<$1 AND heartbeat_at>clock_timestamp()-make_interval(secs=>$2) LIMIT 1",
            ct,
            level,
            Lease.LeaseTimings.Default.Ttl.TotalSeconds
        ) is int
        || await Scalar(tx, IncompatibleServingOwners + " LIMIT 1", ct, level) is int;
}
