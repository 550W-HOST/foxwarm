using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Transfer;

namespace Foxwarm.Hosted.Transfer;

internal sealed partial class PgTransferStore
{
    // The stage is fixed after validation. Only destination choices change on a
    // refresh. Keep a positive list bounded by the tenant's own catalog, including
    // only keys actually requested by this Agent.
    private sealed class ModelChoices(HostModels models)
    {
        internal HashSet<string> Available { get; } = new(StringComparer.Ordinal);
        private int selected;
        private int fallback;

        internal void Include(string name)
        {
            if (models.Contains(name))
            {
                Available.Add(name);
                selected++;
            }
            else
                fallback++;
        }

        internal void Apply(JsonObject report)
        {
            report["defaultModel"] = models.DefaultKey;
            var totals = report["totals"]!.AsObject();
            totals.Remove("model");
            totals.Remove("modelFallback");
            if (selected > 0)
                totals["model"] = selected;
            if (fallback > 0)
                totals["modelFallback"] = fallback;
            ApplyDetails(report["details"]!.AsArray(), Available);
        }

        internal static void ApplyDetails(JsonArray rows, HashSet<string> available)
        {
            foreach (var row in rows.OfType<JsonObject>())
                if ((string?)row["kind"] is "model" or "modelFallback")
                    row["kind"] = available.Contains((string)row["name"]!)
                        ? "model"
                        : "modelFallback";
        }

        internal static JsonObject Resolve(JsonObject row, HashSet<string> available)
        {
            void Choose(string model, string effort)
            {
                if ((string?)row[model] is { } key && !available.Contains(key))
                {
                    row.Remove(model);
                    row.Remove(effort);
                }
            }
            Choose("model", "effort");
            Choose("childModelDefault", "childEffortDefault");
            return row;
        }
    }

    private static string? Revision(
        Guid id,
        string sha,
        string digest,
        string destination,
        string scope,
        List<ImportConflict> conflicts
    ) =>
        conflicts.Count != 0
            ? null
            : Digest($"v1:{id}:{sha}:{digest}:{destination}:{scope}:{Guid.NewGuid()}");

    private static JsonObject ConflictDetail(ImportConflict item) =>
        new() { ["kind"] = item.Json()["code"]!.ToString(), ["name"] = item.Name };

    private static void SetDestination(
        JsonObject report,
        TransferImport upload,
        SessionManager manager,
        List<ImportConflict> conflicts,
        ModelChoices? models
    )
    {
        report["requiresName"] = conflicts.Any(x =>
            x.Code == "requires_name" || x.Kind == "agent" && x.Code != "policy"
        );
        report["conflicts"] = new JsonArray(
            conflicts.Take(100).Select(x => (JsonNode?)x.Json()).ToArray()
        );
        report["conflictCount"] = conflicts.Count;
        report["detailCount"] = (int)report["detailCount"]! + Math.Max(0, conflicts.Count - 100);
        if (report["requiresName"]!.GetValue<bool>())
            report["importAs"] = upload.ImportAs;
        models?.Apply(report);
        report["vector"] = manager.Vector.Configuration.Enabled
            ? manager.Vector.Configuration.Source == "platform"
                ? "platform"
                : "configured"
            : "off";
    }

    private static TransferJob ReturnToPreview(
        PgTx tx,
        TransferJob job,
        SessionManager manager,
        string scope,
        List<ImportConflict> conflicts,
        ModelChoices? choices
    )
    {
        var plan = job.Import!;
        var report = job.Report!;
        var stale = choices != null || conflicts.Count != 0;
        if (stale)
        {
            // Only a conflict-free plan can have reached confirmation. Its detail
            // pages contain source notices and remaps, no previous conflict tail.
            if (
                choices != null
                && (
                    report["totals"]!["model"] != null || report["totals"]!["modelFallback"] != null
                )
            )
            {
                using var command = tx.Command(
                    """
                    SELECT item->>'name' FROM agent_transfer_details d,
                        json_array_elements(d.items::json) item
                    WHERE job_id=$1 AND attempt=$2 AND item->>'kind'='model'
                    """,
                    job.Id,
                    job.Attempt
                );
                using var reader = command.ExecuteReader();
                while (reader.Read())
                    choices.Include(reader.GetString(0));
            }
            var bytes = plan.StagedBytes;
            if (conflicts.Count > 100)
                bytes += AppendConflictDetails(
                    tx,
                    job,
                    (int)report["detailCount"]!,
                    conflicts.Skip(100)
                );
            SetDestination(report, plan, manager, conflicts, choices);
            plan = plan with
            {
                AvailableModels = choices?.Available.ToArray() ?? plan.AvailableModels,
                StagedBytes = bytes,
            };
        }
        var error = stale
            ? new TransferError(
                409,
                "stale_plan",
                "The destination changed. Review the updated plan before importing."
            )
            : new TransferError(
                409,
                "busy",
                "Wait for ongoing work to finish before importing.",
                manager.TransferBusySessions()
            );
        return job with
        {
            State = "preview",
            Progress = new("preview", job.Bytes!.Value, plan.StagedRows, job.Bytes),
            UpdatedAt = TransferJob.Now,
            Report = report,
            Error = error.Body(),
            Import = plan with
            {
                Approval = null,
                Scope = scope,
                Revision = Revision(
                    job.Id,
                    job.Sha256!,
                    plan.StagedDigest!,
                    plan.Destination!,
                    scope,
                    conflicts
                ),
            },
        };
    }

    private static long AppendConflictDetails(
        PgTx tx,
        TransferJob job,
        int count,
        IEnumerable<ImportConflict> conflicts
    )
    {
        int page = count / 100;
        long bytes = 0;
        var items = new JsonArray();
        if (count % 100 != 0)
        {
            var last = (string)
                tx.Scalar(
                    "DELETE FROM agent_transfer_details WHERE job_id=$1 AND attempt=$2 AND page=$3 RETURNING items",
                    job.Id,
                    job.Attempt,
                    page
                )!;
            items = JsonNode.Parse(last)!.AsArray();
            bytes -= Encoding.UTF8.GetByteCount(last);
        }
        void Flush()
        {
            var text = items.ToJsonString();
            bytes += Encoding.UTF8.GetByteCount(text);
            if (job.Import!.StagedBytes + bytes > PortableBounds.Structured)
                throw Quota();
            tx.Execute(
                "INSERT INTO agent_transfer_details(job_id,attempt,page,items) VALUES($1,$2,$3,$4)",
                job.Id,
                job.Attempt,
                page++,
                text
            );
            items = [];
        }
        foreach (var conflict in conflicts)
        {
            items.Add(ConflictDetail(conflict));
            if (items.Count == 100)
                Flush();
        }
        if (items.Count > 0)
            Flush();
        return bytes;
    }
}
