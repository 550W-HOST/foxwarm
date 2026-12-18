using Foxwarm.Proposals;

namespace Foxwarm.Hosted.Postgres;

internal sealed class PgProposalDatabase(TenantDb database) : ProposalDatabase
{
    internal override T Run<T>(bool write, Func<ProposalRows, T> body)
    {
        T Run(PgTx tx) => body(new ProposalRows(tx.Command, tenant: true));
        if (!write)
            return database.Read(Run);
        return database.Write(tx =>
        {
            // Serialize proposal writers inside this tenant, including a simultaneous filing
            // for which there is not yet a row to lock.
            tx.Scalar("SELECT pg_advisory_xact_lock($1, 402)", tx.TenantId);
            return Run(tx);
        });
    }
}
