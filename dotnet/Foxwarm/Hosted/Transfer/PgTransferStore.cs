using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Transfer;
using Npgsql;

namespace Foxwarm.Hosted.Transfer;

internal sealed class PgTransferStore(PostgresStorageContext tenant) : TransferStore
{
    private readonly TenantDb db = tenant.Database;
    internal override bool Enabled => tenant.TransferObjects?.ConditionalWrites != false;
    internal override CancellationToken Lost => tenant.GenerationLost;
    private string Destination => tenant.TransferObjects?.InventoryDestination ?? "postgres";

    private TransferJob? Read(string where, params object[] values) =>
        db.Read(tx =>
            tx.Scalar("SELECT receipt FROM agent_transfer_jobs WHERE " + where, values)
                is string receipt
                ? TransferJob.Parse(receipt)
                : null
        );

    internal override TransferJob? Get(Guid id) => Read("id=$1", id);

    internal override TransferJob? Request(Guid request) => Read("request_id=$1", request);

    internal override TransferJob? Occupied() => Read("occupied");

    internal override TransferJob[] List(int offset, int count) =>
        db.Read(tx =>
        {
            using var cmd = tx.Command(
                "SELECT receipt FROM agent_transfer_jobs ORDER BY created_ms DESC,id LIMIT $1 OFFSET $2",
                count,
                offset
            );
            using var rows = cmd.ExecuteReader();
            var jobs = new List<TransferJob>();
            while (rows.Read())
                jobs.Add(TransferJob.Parse(rows.GetString(0)));
            return jobs.ToArray();
        });

    internal override void Save(TransferJob job)
    {
        try
        {
            var saved = db.Write(tx =>
                tx.Execute(
                    """
                    INSERT INTO agent_transfer_jobs(id,request_id,attempt,created_ms,occupied,destination,receipt)
                    VALUES ($1,$2,$3,$4,$5,$6,$7)
                    ON CONFLICT(tenant_id,id) DO UPDATE SET attempt=$3,occupied=$5,
                        destination=CASE WHEN agent_transfer_jobs.attempt=$3 THEN agent_transfer_jobs.destination ELSE $6 END,receipt=$7
                    WHERE agent_transfer_jobs.attempt=$3 AND agent_transfer_jobs.occupied
                        OR agent_transfer_jobs.attempt=$3-1 AND NOT agent_transfer_jobs.occupied
                    """,
                    job.Id,
                    job.RequestId,
                    job.Attempt,
                    job.CreatedAt,
                    job.Occupied,
                    Destination,
                    job.Serialize()
                )
            );
            if (saved != 1)
                throw TransferError.State();
        }
        catch (PostgresException ex) when (ex.SqlState == "FW013")
        {
            throw TransferError.Capacity();
        }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.UniqueViolation)
        {
            throw new TransferError(409, "job_occupied", "Another transfer occupies this tenant.");
        }
    }

    internal override async Task WritePartAsync(
        TransferJob job,
        int index,
        ReadOnlyMemory<byte> bytes,
        byte[] digest,
        CancellationToken token
    )
    {
        var objects = tenant.TransferObjects;
        var written = await db.WriteAsync(
            (tx, ct) =>
                tx.ExecuteAsync(
                    """
                    INSERT INTO agent_transfer_parts(job_id,attempt,part,bytes,digest,data,received)
                    SELECT $1,$2,$3,$4,$5,$6::bytea,$7 FROM agent_transfer_jobs
                    WHERE id=$1 AND attempt=$2 AND occupied AND receipt::jsonb->>'state'='exporting'
                    """,
                    ct,
                    job.Id,
                    job.Attempt,
                    index,
                    bytes.Length,
                    digest,
                    objects == null ? bytes.ToArray() : null,
                    objects == null
                ),
            token: token
        );
        if (written != 1)
            throw TransferError.State();
        if (objects == null)
            return;
        if (!objects.ConditionalWrites)
            throw new InvalidDataException("Transfer storage requires conditional creation.");
        var key = job.Prefix + index;
        token.ThrowIfCancellationRequested();
        if (!await objects.CreateAsync(key, bytes, keepExisting: true, token))
        {
            var found = await objects.ReadRangeAsync(
                key,
                0,
                TransferReadStream.PartBytes + 1,
                token
            );
            if (!bytes.Span.SequenceEqual(found))
                throw new InvalidDataException("Conflicting transfer object.");
        }
        if (
            await db.WriteAsync(
                (tx, ct) =>
                    tx.ExecuteAsync(
                        "UPDATE agent_transfer_parts SET received=true WHERE job_id=$1 AND attempt=$2 AND part=$3 AND digest=$4",
                        ct,
                        job.Id,
                        job.Attempt,
                        index,
                        digest
                    ),
                token: token
            ) != 1
        )
            throw TransferError.State();
    }

    internal override async Task<byte[]> ReadPartAsync(
        TransferJob job,
        int index,
        CancellationToken token
    )
    {
        var row = await db.ReadAsync(
            async (tx, ct) =>
            {
                using var cmd = tx.Command(
                    """
                    SELECT p.bytes,p.digest,p.data,j.destination FROM agent_transfer_parts p JOIN agent_transfer_jobs j ON j.id=p.job_id AND j.attempt=p.attempt
                    WHERE p.job_id=$1 AND p.attempt=$2 AND p.part=$3 AND p.received AND j.occupied
                    """,
                    job.Id,
                    job.Attempt,
                    index
                );
                await using var reader = await cmd.ExecuteReaderAsync(ct);
                if (!await reader.ReadAsync(ct))
                    throw TransferError.Missing();
                return (
                    Length: reader.GetInt32(0),
                    Digest: reader.GetFieldValue<byte[]>(1),
                    Data: reader.IsDBNull(2) ? null : reader.GetFieldValue<byte[]>(2),
                    Destination: reader.GetString(3)
                );
            },
            token: token
        );
        if (row.Destination != Destination)
            throw TransferError.State();
        var bytes =
            row.Data
            ?? await tenant.TransferObjects!.ReadRangeAsync(
                job.Prefix + index,
                0,
                row.Length + 1,
                token
            );
        if (
            bytes.Length != row.Length
            || !SHA256.HashData(bytes).AsSpan().SequenceEqual(row.Digest)
        )
            throw new InvalidDataException("Transfer part digest mismatch.");
        return bytes;
    }

    internal override void Details(TransferJob job, int page, JsonArray items) =>
        db.Write(tx =>
            tx.Execute(
                "INSERT INTO agent_transfer_details(job_id,attempt,page,items) VALUES($1,$2,$3,$4)",
                job.Id,
                job.Attempt,
                page,
                items.ToJsonString()
            )
        );

    internal override JsonArray DetailPage(TransferJob job, int page) =>
        db.Read(tx =>
            tx.Scalar(
                "SELECT items FROM agent_transfer_details WHERE job_id=$1 AND attempt=$2 AND page=$3",
                job.Id,
                job.Attempt,
                page
            )
                is string items
                ? JsonNode.Parse(items)!.AsArray()
                : throw TransferError.Missing()
        );

    internal override void Maintain() { } // The operator owns maintenance even while the tenant sleeps.
}
