using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;
using Foxwarm.Transfer;
using Npgsql;

namespace Foxwarm.Hosted.Transfer;

internal sealed partial class PgTransferStore(PostgresStorageContext tenant) : TransferStore
{
    internal override bool CanImport => tenant.RestartForTransfer != null;
    internal PostgresStorageContext Storage => tenant;
    private readonly TenantDb db = tenant.Database;
    internal override bool Enabled => tenant.TransferObjects?.ConditionalWrites != false;
    internal override CancellationToken Lost => tenant.GenerationLost;
    private string Destination => tenant.TransferObjects?.InventoryDestination ?? "postgres";

    internal override TransferSource OpenSource(AgentCatalog catalog, string agent, CancellationToken token) =>
        new PgTransferSource(tenant, agent, token);

    internal override Task<byte[]> RepeatSelectionAsync(
        AgentCatalog catalog,
        string agent,
        int globalRuleCount,
        CancellationToken token
    ) => db.ReadAsync(
        async (tx, ct) =>
        {
            using var check = new PgTransferSource(tenant, agent, ct, tx);
            return await check.CaptureAsync(null, globalRuleCount);
        },
        snapshot: true,
        token: token
    );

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
            {
                // Interrupted validation may have written only a prefix, or none. Keep
                // charging its private rows while returning unused staging capacity.
                if (job is { State: "failed", Import: { StagedDigest: null } upload })
                {
                    var bytes = (long)
                        tx.Scalar(
                            """
                            SELECT coalesce((SELECT sum(octet_length(kind)+octet_length(identity_key)+octet_length(value))
                                FROM agent_transfer_stage WHERE job_id=$1),0)
                                +coalesce((SELECT sum(octet_length(items)) FROM agent_transfer_details WHERE job_id=$1),0)
                            """,
                            job.Id
                        )!;
                    job = job with { Import = upload with { StagedBytes = bytes } };
                }
                return Save(tx, job);
            });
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

    internal int Save(PgTx tx, TransferJob job) =>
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
        );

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
                    WHERE id=$1 AND attempt=$2 AND occupied AND destination=$8 AND
                        (receipt::jsonb->>'state'='exporting' OR receipt::jsonb->>'state'='receiving'
                        AND (receipt::jsonb->>'expiresAt')::bigint>extract(epoch FROM clock_timestamp())*1000)
                    ON CONFLICT DO NOTHING
                    """,
                    ct,
                    job.Id,
                    job.Attempt,
                    index,
                    bytes.Length,
                    digest,
                    objects == null
                        ? new NpgsqlParameter<ReadOnlyMemory<byte>> { TypedValue = bytes }
                        : null,
                    objects == null,
                    Destination
                ),
            token: token
        );
        if (written != 1)
        {
            var received = await db.ReadAsync(
                async (tx, ct) =>
                {
                    await using var cmd = tx.Command(
                        """
                        SELECT p.received FROM agent_transfer_parts p JOIN agent_transfer_jobs j ON p.job_id=j.id AND p.attempt=j.attempt
                        WHERE p.job_id=$1 AND p.attempt=$2 AND p.part=$3 AND p.bytes=$4 AND p.digest=$5 AND j.destination=$6
                          AND j.receipt::jsonb->>'state'='receiving' AND (j.receipt::jsonb->>'expiresAt')::bigint>extract(epoch FROM clock_timestamp())*1000
                        """,
                        job.Id,
                        job.Attempt,
                        index,
                        bytes.Length,
                        digest,
                        Destination
                    );
                    return await cmd.ExecuteScalarAsync(ct);
                },
                token: token
            );
            if (received is true)
                return;
            if (received is not false || objects == null)
                throw TransferError.State();
        }
        if (objects == null)
            return;
        if (!objects.ConditionalWrites)
            throw new InvalidDataException("Transfer storage requires conditional creation.");
        var key = job.Prefix + index;
        token.ThrowIfCancellationRequested();
        if (!await objects.CreateAsync(key, bytes, keepExisting: true, token))
        {
            using var rental = System.Buffers.MemoryPool<byte>.Shared.Rent(bytes.Length);
            var found = rental.Memory[..bytes.Length];
            if (
                await objects.ReadIntoAsync(key, null, found, token) != bytes.Length
                || !bytes.Span.SequenceEqual(found.Span)
            )
                throw new InvalidDataException("Conflicting transfer object.");
        }
        if (
            await db.WriteAsync(
                (tx, ct) =>
                    tx.ExecuteAsync(
                        """
                        UPDATE agent_transfer_parts SET received=true WHERE job_id=$1 AND attempt=$2 AND part=$3 AND digest=$4
                        AND EXISTS(SELECT FROM agent_transfer_jobs WHERE id=$1 AND attempt=$2 AND occupied AND
                            (receipt::jsonb->>'state'='exporting' OR receipt::jsonb->>'state'='receiving'
                              AND (receipt::jsonb->>'expiresAt')::bigint>extract(epoch FROM clock_timestamp())*1000))
                        """,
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

    internal override Task<int> ReadPartAsync(
        TransferJob job,
        int index,
        Memory<byte> buffer,
        CancellationToken token
    ) => ReadPartAsync(null, job, index, buffer, token);

    private async Task<int> ReadPartAsync(
        PgTx? publication,
        TransferJob job,
        int index,
        Memory<byte> buffer,
        CancellationToken token
    )
    {
        async Task<(int Length, byte[] Digest, bool Inline)> Load(PgTx tx, CancellationToken ct)
        {
            using var cmd = tx.Command(
                """
                SELECT p.bytes,p.digest,j.destination,p.data FROM agent_transfer_parts p JOIN agent_transfer_jobs j ON j.id=p.job_id AND j.attempt=p.attempt
                WHERE p.job_id=$1 AND p.attempt=$2 AND p.part=$3 AND p.received AND j.occupied
                """,
                job.Id,
                job.Attempt,
                index
            );
            await using var reader = await cmd.ExecuteReaderAsync(
                System.Data.CommandBehavior.SequentialAccess,
                ct
            );
            if (!await reader.ReadAsync(ct))
                throw TransferError.Missing();
            var length = reader.GetInt32(0);
            var digest = reader.GetFieldValue<byte[]>(1);
            if (length > buffer.Length || reader.GetString(2) != Destination)
                throw TransferError.State();
            var inline = !await reader.IsDBNullAsync(3, ct);
            if (inline)
            {
                await using var stream = reader.GetStream(3);
                await stream.ReadExactlyAsync(buffer[..length], ct);
            }
            return (Length: length, Digest: digest, Inline: inline);
        }
        var row = publication is null
            ? await db.ReadAsync(Load, token: token)
            : await Load(publication, token);
        if (publication != null && !row.Inline)
            throw TransferError.State();
        var bytes = buffer[..row.Length];
        if (
            !row.Inline
                && await tenant.TransferObjects!.ReadIntoAsync(
                    job.Prefix + index,
                    null,
                    bytes,
                    token
                ) != row.Length
            || !SHA256.HashData(bytes.Span).AsSpan().SequenceEqual(row.Digest)
        )
            throw new InvalidDataException("Transfer part digest mismatch.");
        return row.Length;
    }

    internal override void Details(TransferJob job, int page, JsonArray items) =>
        WriteDetails(job, page, items.ToJsonString());

    private void WriteDetails(TransferJob job, int page, string items) =>
        db.Write(tx =>
            tx.Execute(
                "INSERT INTO agent_transfer_details(job_id,attempt,page,items) VALUES($1,$2,$3,$4)",
                job.Id,
                job.Attempt,
                page,
                items
            )
        );

    internal override JsonArray DetailPage(TransferJob job, int page)
    {
        var rows = db.Read(tx =>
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
        if (job.Import?.AvailableModels is { } available)
            ModelChoices.ApplyDetails(rows, available.ToHashSet(StringComparer.Ordinal));
        return rows;
    }

    internal override void Maintain() { } // The operator owns maintenance even while the tenant sleeps.
}
