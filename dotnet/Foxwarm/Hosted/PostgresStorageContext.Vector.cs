using Foxwarm.Hosted.Postgres.Vector;
using Foxwarm.Vector;

namespace Foxwarm.Hosted;

internal sealed partial class PostgresStorageContext : IVectorOwnerFactory
{
    public IVectorOwner OpenVector(VectorConfiguration config, Net.EgressPolicy egress, Func<string, string>? redact) =>
        new PgVectorOwner(Database, Archive, config, VectorRuntime.EmbeddingsClient(egress), redact);
}
