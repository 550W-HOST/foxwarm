using System.Data.Common;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Postgres.Authority;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Foxwarm.Transfer;

namespace Foxwarm.Hosted.Transfer;

// A page closes before yielding its rows to the transport. In the second pass every store
// uses the supplied read-only transaction and no object streams are opened.
internal sealed class PgTransferSource(
    PostgresStorageContext stores,
    string agent,
    CancellationToken token,
    PgTx? snapshot = null
) : TransferSource(agent, token)
{
    private T Read<T>(Func<PgTx, T> body) =>
        snapshot == null ? stores.Database.Read(body) : body(snapshot);

    protected override bool PendingMove =>
        Read(tx => tx.Scalar("SELECT 1 FROM session_identity_pending_move") != null);

    protected override bool AgentExists(string name) =>
        Read(tx =>
            tx.Scalar("SELECT 1 FROM agent_files WHERE agent=$1 AND path='' AND kind='dir'", name)
            != null
        );

    protected override string ReservationTable => "session_id_reservations";

    protected override List<T> Query<T>(
        Store store,
        string sql,
        Func<DbDataReader, T> read,
        params object[] parameters
    ) =>
        Read(tx =>
        {
            using var cmd = tx.Command(sql, parameters);
            return Page(cmd, read);
        });

    protected override JsonObject Document(StateDocumentName name) =>
        Read(tx =>
        {
            var raw = tx.Scalar(
                "SELECT text FROM state_documents WHERE name=$1",
                PgStateDocuments.Key(name)
            );
            return raw is string text ? JsonNode.Parse(text)!.AsObject() : new JsonObject();
        });

    protected override Stream OpenImage(string key) => stores.ImageBlobs.OpenRead(key);

    protected override Task<JsonObject> AuthorityAsync(string id, TransferReport report)
    {
        async Task<JsonObject> Load(PgTx tx, CancellationToken cancel)
        {
            // Check the payload and segment count before any head/part/segment is allocated.
            const string sizeSql = """
                SELECT cardinality(segment_ids)<=$2 AND cardinality(segment_counts)<=$2
                  AND octet_length(envelope)::bigint + octet_length(parts::text)
                    + COALESCE((SELECT sum(octet_length(records)) FROM session_segments s WHERE s.lifetime_id=h.lifetime_id),0)
                    + COALESCE((SELECT sum(octet_length(value)) FROM session_envelope_parts p WHERE p.lifetime_id=h.lifetime_id),0) <= $3
                FROM session_heads h WHERE session_id=$1
                """;
            if (
                tx.Scalar(sizeSql, id, PortableBounds.AuthorityTokens, PortableBounds.Authority)
                is not bool fits
            )
                throw new InvalidDataException("Missing Session authority.");
            if (!fits)
                throw SessionRefusal.StateLimit(id);
            var head =
                await PgSessionRows.ReadHeadAsync(tx, id, false, true, cancel)
                ?? throw new InvalidDataException("Missing Session authority.");
            var tokens = PortableBounds.CheckJson(
                head.Envelope,
                PortableBounds.AuthorityTokens,
                id
            );
            var values = await PgSessionRows.ReadPartsAsync(tx, head, true, cancel);
            long expanded = head.Envelope.Length;
            foreach (var part in head.Parts.Values)
            {
                if (!values.TryGetValue(part, out var value))
                    throw new InvalidDataException("Missing Session envelope part.");
                if ((expanded += value.Length) > PortableBounds.Authority)
                    throw SessionRefusal.StateLimit(id);
            }
            var raw = PgSessionEnvelope.Decode(head.Envelope, head.Parts, values);
            var (history, _) = await PgSessionRows.ReadHistoryAsync(
                tx,
                head,
                true,
                cancel,
                segment =>
                {
                    if ((expanded += segment.Length) > PortableBounds.Authority)
                        throw SessionRefusal.StateLimit(id);
                    tokens = PortableBounds.CheckJson(
                        segment,
                        PortableBounds.AuthorityTokens,
                        id,
                        tokens
                    );
                }
            );
            if (!raw.ContainsKey("history") || raw["history"] != null)
                throw new InvalidDataException("Missing Session history position.");
            raw["history"] = history;
            return TransferSelection.SourceAuthority(raw, id, Agent, report);
        }
        return snapshot == null
            ? stores.Database.ReadAsync(Load, snapshot: true, token: Token)
            : Load(snapshot, Token);
    }

    protected override IEnumerable<SelectedFile> Files()
    {
        var after = "";
        while (true)
        {
            var page = Read(tx =>
            {
                using var cmd = tx.Command(
                    "SELECT path,kind,size,sha256,generation,inline,blob_key FROM agent_files WHERE agent=$1 AND path>$2 ORDER BY path LIMIT 16",
                    Agent,
                    after
                );
                return Page(
                    cmd,
                    row =>
                    {
                        var path = row.GetString(0);
                        var directory = row.GetString(1) == "dir";
                        var length = row.GetInt64(2);
                        var digest = directory ? null : row.GetFieldValue<byte[]>(3);
                        var generation = row.GetInt64(4);
                        var inline =
                            Writing && !row.IsDBNull(5) ? row.GetFieldValue<byte[]>(5) : null;
                        var key = row.IsDBNull(6) ? null : row.GetString(6);
                        Stream Open() =>
                            inline != null
                                ? new MemoryStream(inline, false)
                                : new TransferReadStream(
                                    length,
                                    (index, part, ct) =>
                                        stores.AgentFileBlobs is Blobs.S3BlobStore s3
                                            ? s3.ReadIntoAsync(
                                                key!,
                                                (long)index * TransferReadStream.PartBytes,
                                                part,
                                                ct
                                            )
                                            : ((PgBlobStore)stores.AgentFileBlobs).ReadIntoAsync(
                                                key!,
                                                (long)index * TransferReadStream.PartBytes,
                                                part,
                                                ct
                                            )
                                );
                        return new SelectedFile(path, directory, length, digest, generation, Open);
                    }
                );
            });
            if (page.Count == 0)
                yield break;
            foreach (var file in page)
                yield return file;
            after = page[^1].Path;
        }
    }
}
