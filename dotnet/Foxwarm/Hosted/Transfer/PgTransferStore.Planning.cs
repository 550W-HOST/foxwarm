using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;
using Foxwarm.Transfer;

namespace Foxwarm.Hosted.Transfer;

internal sealed partial class PgTransferStore
{
    internal int[] Missing(TransferJob job) =>
        db.Read(tx =>
        {
            var missing = Enumerable.Range(0, job.Import!.PartSha256.Length).ToHashSet();
            using var query = tx.Command(
                "SELECT part FROM agent_transfer_parts WHERE job_id=$1 AND attempt=$2 AND received",
                job.Id,
                job.Attempt
            );
            using var reader = query.ExecuteReader();
            while (reader.Read())
                missing.Remove(reader.GetInt32(0));
            return missing.Order().ToArray();
        });

    private static TransferError Stale() =>
        new(409, "stale_plan", "The destination changed. Create a new preview.");

    private static TransferError Quota() =>
        new(
            409,
            "quota_exceeded",
            "There is not enough transfer or content storage for this Agent."
        );

    private static void Authorize(PgTx tx, ImportApproval proof)
    {
        if (
            tx.Scalar(
                "SELECT foxwarm_transfer_admin($1,$2,$3)",
                proof.CredentialVersion,
                proof.Account,
                proof.Digest
            )
            is not true
        )
            throw new TransferError(
                403,
                "permission_denied",
                "The administrator authorization changed. Confirm with a new preview."
            );
    }

    private TransferJob? Locked(PgTx tx, Guid id) =>
        tx.Scalar(
            "SELECT receipt FROM agent_transfer_jobs WHERE id=$1 AND destination=$2 FOR UPDATE",
            id,
            Destination
        )
            is string row
            ? TransferJob.Parse(row)
            : null;

    private void Replace(PgTx tx, TransferJob job)
    {
        if (Save(tx, job) != 1)
            throw TransferError.State();
    }

    private static string ApprovalKey(Guid? account, string revision, string? displayName) =>
        $"{account}:{(displayName == null ? "keep" : Digest(displayName))}:{revision}";

    // Scope the idempotency key to this job's commit endpoint. Even a rolled-back
    // confirmation remains recognizable after revalidation has issued another plan.
    internal bool AlreadyConfirmed(
        Guid job,
        Guid request,
        string revision,
        Guid? account,
        string? displayName
    )
    {
        var saved =
            db.Read(tx =>
                tx.Scalar(
                    "SELECT confirmations->>$2 FROM agent_transfer_jobs WHERE id=$1",
                    job,
                    request.ToString()
                )
            ) as string;
        if (saved == null)
            return false;
        if (saved != ApprovalKey(account, revision, displayName))
            throw new TransferError(409, "request_conflict", "Request ID already used.");
        return true;
    }

    internal void Confirm(TransferJob confirmed)
    {
        db.Write(
            tx =>
            {
                var locked = Locked(tx, confirmed.Id);
                var import = confirmed.Import!;
                if (
                    locked is not { State: "preview" }
                    || locked.Import?.Revision != import.Revision
                    || locked.ExpiresAt <= TransferJob.Now
                )
                    throw Stale();
                Authorize(tx, import.Approval!);
                if (Scope(tx) != import.Scope)
                    throw Stale();
                var choices = ImportKeys.Read(tx, confirmed.Id, import.Destination!);
                if (choices.Conflicts(tx).Count != 0)
                    throw Stale();
                var approval = import.Approval!;
                tx.Execute(
                    "UPDATE agent_transfer_jobs SET confirmations=confirmations||jsonb_build_object($2::text,$3::text) WHERE id=$1",
                    confirmed.Id,
                    approval.RequestId.ToString(),
                    ApprovalKey(approval.Account, approval.Revision, approval.DisplayName)
                );
                Replace(tx, confirmed);
                return true;
            },
            new(Verify: tx =>
                tx.Scalar(
                    "SELECT 1 FROM agent_transfer_jobs WHERE id=$1 AND receipt::jsonb->'import'->'approval'->>'requestId'=$2",
                    confirmed.Id,
                    confirmed.Import!.Approval!.RequestId.ToString()
                ) != null
            )
        );
    }

    internal void PreparationProgress(TransferJob job, int records) =>
        db.Write(tx =>
        {
            var current = Locked(tx, job.Id);
            if (
                current is not { State: "confirmed", Progress.Phase: "preparing" }
                || current.Import?.Approval?.RequestId != job.Import!.Approval!.RequestId
                || Lapsed(current)
            )
                throw Stale();
            Replace(
                tx,
                current with
                {
                    UpdatedAt = TransferJob.Now,
                    Progress = new("preparing", Records: records),
                }
            );
            return true;
        });

    internal static string Digest(string value) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

    internal static string Scope(PgTx tx) =>
        Digest(
            "portable-import-v1:"
                + (string)
                    tx.Scalar(
                        """
                        SELECT jsonb_build_array(t.settings_revision,t.profile,t.limits,t.settings,
                            (SELECT jsonb_agg(jsonb_build_array(scope,name,generation,updated_at) ORDER BY scope,name) FROM operator_documents WHERE tenant_id IS NULL OR tenant_id=t.tenant_id),
                            (SELECT jsonb_agg(jsonb_build_array(name,generation,encode(sha256,'hex')) ORDER BY name) FROM config_documents),
                            (SELECT jsonb_agg(jsonb_build_array(name,generation) ORDER BY name) FROM state_documents WHERE name IN ('agents','installation')),
                            (SELECT min_reader_version FROM tenant_leases WHERE tenant_id=t.tenant_id))::text
                        FROM tenants t WHERE t.tenant_id=$1 AND t.state='active' AND t.profile='hosted'
                        """,
                        tx.TenantId
                    )!
        );

    private void ClearPreview(TransferJob job, CancellationToken token)
    {
        // Previous pages are private as soon as the queued validation is durable.
        foreach (
            var sql in new[]
            {
                "DELETE FROM agent_transfer_stage WHERE ctid IN (SELECT ctid FROM agent_transfer_stage WHERE job_id=$1 LIMIT 1024)",
                "DELETE FROM agent_transfer_details WHERE ctid IN (SELECT ctid FROM agent_transfer_details WHERE job_id=$1 LIMIT 64)",
            }
        )
            while (true)
            {
                token.ThrowIfCancellationRequested();
                if (db.Write(tx => tx.Execute(sql, job.Id)) == 0)
                    break;
            }
    }

    internal async Task<TransferJob> ValidateAsync(
        TransferJob job,
        SessionManager manager,
        Action<TransferProgress> progress,
        CancellationToken token
    )
    {
        var upload = job.Import!;
        var length = job.Bytes!.Value;
        var scope = db.Read(Scope);
        var models = manager.Models.Capture();
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        ClearPreview(job, token);
        var total = 0L;
        using var input = new TransferReadStream(
            length,
            async (index, bytes, ct) =>
            {
                var count = await ReadPartAsync(job, index, bytes, ct);
                if (
                    Convert.ToHexStringLower(SHA256.HashData(bytes.Span[..count]))
                    != upload.PartSha256[index]
                )
                    throw new InvalidDataException("Part declaration mismatch.");
                hash.AppendData(bytes.Span[..count]);
                total += count;
                progress(new("validating", total, 0, length));
                return count;
            }
        );
        var conflicts = new List<ImportConflict>();
        var name = upload.ImportAs;
        if (name != null)
            try
            {
                AgentCatalog.ValidateName(name);
                AgentCatalog.ValidateNewName(name);
                PortableBounds.Component(name);
            }
            catch (Exception error) when (error is ArgumentException or InvalidDataException)
            {
                conflicts.Add(new("agent", name, "invalid_name"));
                name = null;
            }
        var target = new TransferTarget(
            name,
            (_, _) => false,
            models.Contains,
            BlockedName: code =>
            {
                if (conflicts.Count == 0)
                    conflicts.Add(new("agent", name ?? "main", code));
            }
        );
        using var stage = new PgTransferStage(db, job.Id, input, token);
        var detailPage = new JsonArray();
        var omittedSecrets = new List<string>();
        var number = 0;
        void Flush()
        {
            if (detailPage.Count == 0)
                return;
            var text = detailPage.ToJsonString();
            stage.IncludeDetails(text);
            WriteDetails(job, number++, text);
            detailPage = [];
        }
        void Detail(PortableNotice row)
        {
            if (row.Kind == "secret")
            {
                Foxwarm.Secrets.SecretStore.ValidateName(row.Name);
                if (omittedSecrets.Count < 100)
                    omittedSecrets.Add(row.Name);
            }
            detailPage.Add(TransferReports.Detail(row));
            if (detailPage.Count == 100)
                Flush();
        }
        var plan = await PortablePackage.InspectAsync(
            input,
            target,
            manager.Images.Decoder,
            token,
            stage,
            Detail
        );
        if (total != length || plan.Inventory.Bytes != length)
            throw new InvalidDataException("Upload length mismatch.");
        var sha = Convert.ToHexStringLower(hash.GetHashAndReset());
        if (job.Sha256 != null && job.Sha256 != sha)
            throw new InvalidDataException("Sealed upload changed.");
        var stagedDigest = stage.Complete(plan);
        ReadStage(job.Id, stage.Rows, stagedDigest, token);
        var destination = plan.Identity.Destination;
        var logical = stage.Bytes + stage.FileBytes + stage.Originals.Sum(x => x.Bytes);
        progress(new("planning", length, stage.Rows, length));
        if (plan.Identity.Renamed)
            foreach (var (source, mapped) in plan.Identity.Map)
                Detail(new("remap", source, mapped));
        var values = await db.ReadAsync(
            (tx, ct) =>
            {
                if (Scope(tx) != scope)
                    throw Stale();
                var keys = new ImportKeys(destination, stage.Sessions, stage.Tasks, stage.Timers);
                if (conflicts.Count == 0)
                    conflicts.AddRange(keys.Conflicts(tx));
                var limits = ImportKeys.Limits(tx);
                var usage = ImportKeys.Usage(tx);
                if (
                    stage.FileBytes > limits.AgentStore.TotalBytes - usage.Bytes
                    || stage.FileCount + stage.EmptyDirectories.Count
                        > limits.AgentStore.Files - usage.Entries
                    || stage.Largest > limits.AgentStore.FileBytes
                )
                    conflicts.Add(new("quota", "agentStore", "quota_exceeded"));
                if (ImportKeys.Charged(tx) + logical > limits.AgentImportBytes)
                    conflicts.Add(new("quota", "agentImportBytes", "quota_exceeded"));
                return Task.FromResult(limits);
            },
            snapshot: true,
            token: token
        );
        if (stage.Originals.Count > 0)
        {
            var stored = await tenant.StoredBlobBytesAsync(token);
            foreach (var (id, bytes) in stage.Originals)
                if (!await tenant.ImageBlobs.ExistsAsync(id, token))
                    stored += bytes;
            if (stored > values.BlobBytes)
                conflicts.Add(new("quota", "blobBytes", "quota_exceeded"));
        }
        var report = TransferReports.Summary(plan);
        if (plan.Metadata["displayName"] is { } displayName)
            report["sourceDisplayName"] = displayName.DeepClone();
        report["requiresName"] = conflicts.Any(x =>
            x.Code == "requires_name" || x.Kind == "agent" && x.Code != "policy"
        );
        report["conflicts"] = new JsonArray(
            conflicts.Take(100).Select(x => (JsonNode?)x.Json()).ToArray()
        );
        report["conflictCount"] = conflicts.Count;
        if (report["requiresName"]!.GetValue<bool>())
            report["importAs"] = upload.ImportAs;
        report["review"] = Review(stage, plan);
        report["defaultModel"] = models.DefaultKey;
        report["vector"] = manager.Vector.Configuration.Enabled
            ? manager.Vector.Configuration.Source == "platform"
                ? "platform"
                : "configured"
            : "off";
        foreach (var item in conflicts.Skip(100))
        {
            detailPage.Add(
                new JsonObject { ["kind"] = item.Json()["code"]!.ToString(), ["name"] = item.Name }
            );
            if (detailPage.Count == 100)
                Flush();
        }
        report["detailCount"] = (int)report["detailCount"]! + Math.Max(0, conflicts.Count - 100);
        Flush();
        var revision =
            conflicts.Count != 0
                ? null
                : Digest(
                    $"v1:{job.Id}:{sha}:{stagedDigest}:{destination}:{scope}:{Guid.NewGuid()}"
                );
        return job with
        {
            State = "preview",
            Agent = plan.Identity.Source,
            Sha256 = sha,
            UpdatedAt = TransferJob.Now,
            Report = report,
            Progress = new("preview", length, stage.Rows, length),
            Import = upload with
            {
                Destination = destination,
                Revision = revision,
                Scope = scope,
                LogicalBytes = logical,
                StagedBytes = stage.ReservedBytes,
                StagedRows = stage.Rows,
                StagedDigest = stagedDigest,
                RequiredReader = plan.RequiredReader,
                OmittedSecrets = omittedSecrets.ToArray(),
            },
        };
    }

    private JsonObject Review(PgTransferStage stage, TransferPlan plan)
    {
        var paths = db.Read(tx =>
        {
            using var cmd = tx.Command(
                "SELECT identity_key,kind FROM agent_transfer_stage WHERE job_id=$1 AND kind IN ('file','folder') ORDER BY ordinal",
                stage.JobId
            );
            using var reader = cmd.ExecuteReader();
            var memory = new List<string>();
            var skills = new HashSet<string>(StringComparer.Ordinal);
            while (reader.Read())
            {
                var path = reader.GetString(0);
                var parts = path.Split('/');
                if (
                    reader.GetString(1) == "file"
                    && parts is ["memory", var file]
                    && file.EndsWith(".md", StringComparison.OrdinalIgnoreCase)
                )
                    memory.Add(path);
                if (
                    parts is ["skills", var skill, ..]
                    && (parts.Length > 2 || reader.GetString(1) == "folder")
                )
                    skills.Add(skill);
            }
            return (memory, skills);
        });
        return new()
        {
            ["localRules"] = plan.Metadata["rules"]?.AsArray().Count ?? 0,
            ["memoryCount"] = paths.memory.Count,
            ["skillCount"] = paths.skills.Count,
            ["memory"] = new JsonArray(paths.memory.Take(100).Select(s => (JsonNode?)s).ToArray()),
            ["skills"] = new JsonArray(paths.skills.Take(100).Select(s => (JsonNode?)s).ToArray()),
        };
    }
}
