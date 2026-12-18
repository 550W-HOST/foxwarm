using System.Buffers;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Postgres.Archive;
using Foxwarm.Hosted.Postgres.Authority;
using Foxwarm.Sessions;
using Foxwarm.Transfer;

namespace Foxwarm.Hosted.Transfer;

internal sealed record TransferPayload(string Key, long Offset, int Length, string Sha256)
{
    internal async Task ReadAsync(
        TransferReadStream input,
        Memory<byte> bytes,
        CancellationToken token
    )
    {
        input.MoveTo(Offset);
        await input.ReadExactlyAsync(bytes, token);
        if (
            bytes.Length != Length
            || Convert.ToHexStringLower(SHA256.HashData(bytes.Span)) != Sha256
        )
            throw new InvalidDataException("The imported content changed after validation.");
    }
}

internal sealed class TransferContents
{
    internal List<TransferPayload> Files { get; } = [];
    internal List<TransferPayload> Originals { get; } = [];
    internal List<string> Folders { get; } = [];

    internal Dictionary<string, byte[]> Inline { get; } = new(StringComparer.Ordinal);
}

internal sealed partial class PgTransferStore
{
    private static void Require(bool condition)
    {
        if (!condition)
            throw new InvalidDataException("Imported data did not match the confirmed plan.");
    }

    private static List<StagedRow> ReadPage(PgTx tx, Guid job, int batch)
    {
        using var cmd = tx.Command(
            "SELECT kind,identity_key,value FROM agent_transfer_stage WHERE job_id=$1 AND batch=$2 ORDER BY ordinal",
            job,
            batch
        );
        using var reader = cmd.ExecuteReader(System.Data.CommandBehavior.SequentialAccess);
        var rows = new List<StagedRow>();
        while (reader.Read())
            rows.Add(new(reader.GetString(0), reader.GetString(1), reader.GetString(2)));
        return rows;
    }

    private IEnumerable<List<StagedRow>> StagePages(
        PgTx? publication,
        Guid id,
        int count,
        string digest,
        CancellationToken token
    )
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        int seen = 0;
        for (int n = 0; seen < count; n++)
        {
            token.ThrowIfCancellationRequested();
            var page =
                publication == null
                    ? db.Read(tx => ReadPage(tx, id, n))
                    : ReadPage(publication, id, n);
            Require(page.Count > 0);
            foreach (var row in page)
                row.Append(hash);
            seen += page.Count;
            yield return page;
        }
        Require(seen == count && Convert.ToHexStringLower(hash.GetHashAndReset()) == digest);
        long Total(PgTx tx) =>
            (long)tx.Scalar("SELECT count(*) FROM agent_transfer_stage WHERE job_id=$1", id)!;
        Require((publication == null ? db.Read(Total) : Total(publication)) == count);
    }

    private TransferContents ReadStage(Guid id, int count, string digest, CancellationToken token)
    {
        var result = new TransferContents();
        foreach (var page in StagePages(null, id, count, digest, token))
        foreach (var row in page)
        {
            if (row.Kind == "folder")
                result.Folders.Add(row.Key);
            if (row.Kind == "session")
            {
                var root = row.Object();
                SessionAuthorityDocument.Validate(root, row.Key, (string)root["agent"]!);
                _ = SessionCatalog.Project(root);
            }
            if (row.Kind is not ("media" or "file"))
                continue;
            var value = row.Object();
            var payload = new TransferPayload(
                row.Key,
                (long)value["offset"]!,
                (int)value["length"]!,
                (string)value["sha256"]!
            );
            (row.Kind == "media" ? result.Originals : result.Files).Add(payload);
        }
        return result;
    }

    private static async Task SessionAsync(
        PgTx tx,
        StagedRow row,
        JsonObject presentation,
        HashSet<string> models,
        CancellationToken token
    )
    {
        var root = ModelChoices.Resolve(row.Object(), models);
        var id = row.Key;
        var history = root["history"]!.AsArray();
        root["history"] = null;
        var pieces = SessionSegmentPlanner.Cut(
            0,
            history.Count,
            (writer, i) => history[i]!.WriteTo(writer)
        );
        await PgSessionRows.CommitAsync(
            tx,
            id,
            null,
            0,
            pieces,
            PgSessionEnvelope.Encode(root),
            Guid.NewGuid(),
            true,
            token
        );
        root["history"] = history;
        var head = await PgSessionRows.ReadHeadAsync(tx, id, false, true, token) ?? throw Stale();
        var stored = (await PgSessionRows.AssembleAsync(tx, head, true, token)).Document;
        Require(JsonNode.DeepEquals(root, stored));
        SessionAuthorityDocument.Validate(stored, id, (string)root["agent"]!);
        var projected = SessionCatalog.Project(stored);
        foreach (var (key, value) in presentation)
            if (value != null)
                projected[key] = value.DeepClone();
        PgSessionCatalog.Insert(tx, projected, createOnly: true);
    }

    private static ArchiveBlockRecord Restore(PortableBlock block) =>
        new(
            block.SessionId,
            block.Agent,
            block.Id,
            block.Level,
            block.SourceKind,
            block.SourceStart,
            block.SourceEnd,
            block.SourceBlockIds,
            block.RawStartSeq,
            block.RawEndSeq,
            block.RawStartTimestamp,
            block.RawEndTimestamp,
            block.Summary,
            block.MemoryFacts,
            block.CreatedAt,
            block.FrictionScore
        );

    private static async Task ArchiveAsync(
        PgTx tx,
        IEnumerable<StagedRow> rows,
        CancellationToken token
    )
    {
        foreach (var group in rows.Where(r => r.Kind is "Message" or "Block").GroupBy(r => r.Key))
        {
            var messages = group
                .Where(r => r.Kind == "Message")
                .Select(row =>
                {
                    var m = row.Read<PortableMessage>(PortableTag.Message);
                    return ArchiveMessageRecord.FromStored(
                        m.SessionId,
                        m.Agent,
                        m.Seq,
                        m.Timestamp,
                        m.Role,
                        EcmaJson.Stringify(m.Message)
                    );
                })
                .ToArray();
            var blocks = group
                .Where(r => r.Kind == "Block")
                .Select(row => Restore(row.Read<PortableBlock>(PortableTag.Block)))
                .ToArray();
            var batch = PgArchiveBatch.Import(group.Key, blocks, messages);
            var added = await PgArchiveRows.InsertAsync(tx, batch, token);
            Require(
                added.Blocks.Count == blocks.Length
                    && added.Messages.Count == messages.Length
                    && PgArchiveRows.Stored(tx, group.Key, added)
            );
        }
    }

    private static void Append(PgTx tx, string key, Action<JsonObject> change)
    {
        var generation =
            tx.Scalar("SELECT generation FROM state_documents WHERE name=$1 FOR UPDATE", key)
            as long?;
        var doc = ImportKeys.Document(tx, key);
        change(doc);
        var text = doc.ToJsonText();
        var written =
            generation == null
                ? tx.Execute("INSERT INTO state_documents(name,text) VALUES($1,$2)", key, text)
                : tx.Execute(
                    "UPDATE state_documents SET text=$2,generation=generation+1,updated_at=now() WHERE name=$1 AND generation=$3",
                    key,
                    text,
                    generation
                );
        Require(written == 1 && JsonNode.DeepEquals(doc, ImportKeys.Document(tx, key)));
    }

    private static void Work(PgTx tx, Guid job, int tasks, int notes)
    {
        if (tasks == 0)
            return;
        // One statement satisfies the immediate parent FK even for child-first source order.
        const string columns = """
            id,title,description,status,"parentTaskId","createdByKind","createdBySessionId","ownerSessionId","attachedSessionId",result,
            "createdAt","updatedAt","completedAt","cancelledAt"
            """;
        const string records = """
            FROM agent_transfer_stage s CROSS JOIN LATERAL json_populate_record(NULL::tasks,s.value::json) r
            WHERE s.job_id=$1 AND s.kind='Task'
            """;
        Require(
            tx.Execute($"INSERT INTO tasks({columns}) SELECT {columns} {records}", job) == tasks
        );
        Require(
            (long)
                tx.Scalar(
                    $"""
                    SELECT count(*) FROM (SELECT {columns} {records} INTERSECT SELECT {columns} FROM tasks
                        WHERE id IN (SELECT identity_key FROM agent_transfer_stage WHERE job_id=$1 AND kind='Task')) matching
                    """,
                    job
                )! == tasks
        );
        if (notes == 0)
            return;
        const string noteFields = """
            "taskId","authorKind","sessionId",text,"createdAt"
            """;
        const string noteRecords = """
            FROM agent_transfer_stage s CROSS JOIN LATERAL json_populate_record(NULL::task_notes,s.value::json) r
            WHERE s.job_id=$1 AND s.kind='Note'
            """;
        Require(
            tx.Execute(
                $"INSERT INTO task_notes({noteFields}) SELECT {noteFields} {noteRecords} ORDER BY s.ordinal",
                job
            ) == notes
        );
        Require(
            (long)
                tx.Scalar(
                    $"""
                    SELECT count(*) FROM (SELECT {noteFields},(s.value::json->>'index')::int AS idx {noteRecords}
                        INTERSECT SELECT {noteFields},row_number() OVER(PARTITION BY "taskId" ORDER BY id)-1
                        FROM task_notes WHERE "taskId" IN (SELECT identity_key FROM agent_transfer_stage WHERE job_id=$1 AND kind='Task')) matching
                    """,
                    job
                )! == notes
        );
    }

    private async Task InstallAsync(PgTx tx, TransferJob job, CancellationToken token)
    {
        var plan = job.Import!;
        var agent = plan.Destination!;
        var models = plan.AvailableModels!.ToHashSet(StringComparer.Ordinal);
        var timers = new JsonArray();
        var tasks = 0;
        var notes = 0;
        var sessions = 0;
        foreach (var page in StagePages(tx, job.Id, plan.StagedRows, plan.StagedDigest!, token))
        {
            await ArchiveAsync(tx, page, token);
            var reservations = page.Where(r => r.Kind == "reservation").ToArray();
            if (reservations.Length > 0)
            {
                var ids = reservations.Select(r => r.Key).ToArray();
                var targets = reservations.Select(r => r.Value).ToArray();
                Require(
                    tx.Execute(
                        """
                        INSERT INTO session_id_reservations(session_id,canonical_session_id,created_at,updated_at)
                        SELECT id,target,$3,$3 FROM unnest($1::text[],$2::text[]) r(id,target)
                        """,
                        ids,
                        targets,
                        job.CreatedAt
                    ) == ids.Length
                );
                Require(
                    (long)
                        tx.Scalar(
                            """
                            SELECT count(*) FROM session_id_reservations s JOIN unnest($1::text[],$2::text[]) r(id,target)
                            ON s.session_id=r.id AND s.canonical_session_id=r.target AND s.created_at=$3 AND s.updated_at=$3
                            """,
                            ids,
                            targets,
                            job.CreatedAt
                        )! == ids.Length
                );
            }
            foreach (var row in page)
            {
                token.ThrowIfCancellationRequested();
                switch (row.Kind)
                {
                    case "agent":
                        Require(row.Key == agent);
                        var metadata = row.Object();
                        if (plan.Approval!.DisplayName is { } display)
                        {
                            if (display.Length == 0)
                                metadata.Remove("displayName");
                            else
                                metadata["displayName"] = display;
                        }
                        Append(tx, "agents", doc => doc.Add(agent, metadata));
                        break;
                    case "Branch":
                        var b = row.Read<PortableBranch>(PortableTag.Branch);
                        tx.Execute(
                            "INSERT INTO archive_branches(session_id,parent_session_id,fork_message_seq,fork_block_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6)",
                            b.SessionId,
                            b.ParentSessionId,
                            b.MessageCap,
                            b.BlockCap,
                            b.CreatedAt,
                            b.UpdatedAt
                        );
                        Require(
                            PgArchiveReads.Branch(tx, b.SessionId)
                                == new ArchiveBranch(
                                    b.SessionId,
                                    b.ParentSessionId,
                                    b.MessageCap,
                                    b.BlockCap,
                                    b.CreatedAt,
                                    b.UpdatedAt
                                )
                        );
                        break;
                    case "session":
                        var title = (string)
                            tx.Scalar(
                                "SELECT value FROM agent_transfer_stage WHERE job_id=$1 AND kind='presentation' AND identity_key=$2",
                                job.Id,
                                row.Key
                            )!;
                        await SessionAsync(
                            tx,
                            row,
                            JsonNode.Parse(title)!.AsObject(),
                            models,
                            token
                        );
                        sessions++;
                        break;
                    case "Task":
                        tasks++;
                        break;
                    case "Note":
                        notes++;
                        break;
                    case "timer":
                        timers.Add(ModelChoices.Resolve(row.Object(), models));
                        break;
                }
            }
        }
        if (sessions > 0)
            tx.Execute(
                "INSERT INTO catalog_revision AS r(revision) VALUES(1) ON CONFLICT(tenant_id) DO UPDATE SET revision=r.revision+1"
            );
        Work(tx, job.Id, tasks, notes);
        if (timers.Count > 0)
            Append(
                tx,
                "timers",
                doc =>
                {
                    var all = (doc["timers"] ??= new JsonArray()).AsArray();
                    foreach (var timer in timers)
                        all.Add(timer!.DeepClone());
                }
            );
        Append(
            tx,
            "installation",
            doc =>
            {
                var level = Math.Max(
                    (int?)doc["minimumReaderVersion"] ?? 1,
                    plan.RequiredReader!.Value
                );
                doc["minimumReaderVersion"] = level;
                tx.Scalar("SELECT foxwarm_raise_reader_version($1)", level);
            }
        );
    }
}
