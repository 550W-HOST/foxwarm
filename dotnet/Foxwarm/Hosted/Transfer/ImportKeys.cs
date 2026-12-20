using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Limits;
using Foxwarm.Secrets;
using Foxwarm.Transfer;

namespace Foxwarm.Hosted.Transfer;

internal sealed record ImportConflict(string Kind, string Name, string Code)
{
    internal JsonObject Json()
    {
        var (code, message) = Code switch
        {
            "requires_name" => ("name_required", "Choose a new Agent name for this import."),
            "invalid_name" => ("invalid_agent", "Choose a valid Agent name."),
            "policy" => (
                "policy_conflict",
                "An Agent with local rules must keep its original name."
            ),
            "quota_exceeded" => (Code, "The destination has insufficient storage for this Agent."),
            "occupied" => (Kind + "_conflict", "This name or ID is already in use."),
            "reserved_or_referenced" => (
                "session_conflict",
                "This Session ID is reserved or already referenced."
            ),
            _ => (
                "reference_conflict",
                "An existing reference would resolve to the new Agent or Session."
            ),
        };
        return new()
        {
            ["name"] = Name,
            ["code"] = code,
            ["error"] = message,
        };
    }
}

internal sealed record ImportKeys(
    string Destination,
    HashSet<string> Sessions,
    HashSet<string> Tasks,
    HashSet<string> Timers
)
{
    internal static ImportKeys Read(PgTx tx, Guid id, string destination)
    {
        var keys = new ImportKeys(
            destination,
            new(StringComparer.Ordinal),
            new(StringComparer.Ordinal),
            new(StringComparer.Ordinal)
        );
        using var command = tx.Command(
            """
            SELECT kind,identity_key,CASE WHEN kind='reservation' THEN value END FROM agent_transfer_stage
            WHERE job_id=$1 AND kind IN ('presentation','reservation','Task','timer')
            """,
            id
        );
        using var reader = command.ExecuteReader();
        while (reader.Read())
        {
            var name = reader.GetString(1);
            switch (reader.GetString(0))
            {
                case "Task":
                    keys.Tasks.Add(name);
                    break;
                case "timer":
                    keys.Timers.Add(name);
                    break;
                case "reservation":
                    keys.Sessions.Add(reader.GetString(2));
                    goto default;
                default:
                    keys.Sessions.Add(name);
                    break;
            }
        }
        return keys;
    }

    internal static JsonObject Document(PgTx tx, string key) =>
        tx.Scalar("SELECT text FROM state_documents WHERE name=$1", key) is string text
            ? JsonNode.Parse(text)!.AsObject()
            : new();

    internal static TenantLimits Limits(PgTx tx) =>
        TenantLimits.Parse(
            JsonNode
                .Parse(
                    (string)
                        tx.Scalar(
                            "SELECT limits::text FROM tenants WHERE tenant_id=$1",
                            tx.TenantId
                        )!
                )!
                .AsObject()
        );

    internal static (long Bytes, long Entries) Usage(PgTx tx)
    {
        using var query = tx.Command("SELECT bytes,entries FROM agent_file_usage");
        using var reader = query.ExecuteReader();
        return reader.Read() ? (reader.GetInt64(0), reader.GetInt64(1)) : (0, 0);
    }

    internal static long Charged(PgTx tx) =>
        (long)tx.Scalar("SELECT coalesce(sum(bytes),0)::bigint FROM agent_import_charges")!;

    internal List<ImportConflict> Conflicts(PgTx tx)
    {
        var blocked = new HashSet<ImportConflict>();
        void Agent(string? name, string code)
        {
            if (name == Destination)
                blocked.Add(new("agent", Destination, code));
        }
        void Session(string? name, string code)
        {
            if (name != null && Sessions.Contains(name))
                blocked.Add(new("session", name, code));
        }
        var agents = Document(tx, "agents");
        // A retained or occupied name blocks the whole namespace. Replan under a free
        // name before reporting collisions on the derived Session and reference keys.
        if (
            agents.ContainsKey(Destination)
            || tx.Scalar("SELECT 1 FROM agent_files WHERE agent=$1 LIMIT 1", Destination) != null
            || tx.Scalar("SELECT 1 FROM session_catalog WHERE agent=$1 LIMIT 1", Destination)
                != null
        )
            return [new("agent", Destination, "occupied")];
        if (tx.Scalar("SELECT 1 FROM session_identity_pending_move LIMIT 1") != null)
            Agent(Destination, "pending_move");
        if (
            tx.Scalar(
                "SELECT 1 FROM proposals WHERE target_agent=$1 AND status IN ('open','stale') LIMIT 1",
                Destination
            ) != null
            || tx.Scalar(
                "SELECT 1 FROM fact_ledger WHERE agent=$1 AND state='pending' LIMIT 1",
                Destination
            ) != null
        )
            Agent(Destination, "pending_review");
        foreach (var (_, meta) in agents)
        {
            Agent((string?)meta?["inherit"], "inherit");
            Agent((string?)meta?["createdBy"], "creator");
        }
        if (Document(tx, "secrets")["entries"] is JsonObject secrets)
            foreach (var (_, value) in secrets)
                if (value is JsonObject entry)
                    Agent(SecretStore.OwnerOf(entry), "secret_owner");
        if (Document(tx, "channels")["channels"] is JsonObject bindings)
            foreach (var (_, value) in bindings)
                Session(
                    Foxwarm.Sessions.SessionWait.Text(
                        value is JsonObject b ? b["sessionId"] : value
                    ),
                    "binding"
                );
        if (Document(tx, "timers")["timers"] is JsonArray timers)
            foreach (var row in timers.OfType<JsonObject>())
            {
                if ((string?)row["id"] is { } id && Timers.Contains(id))
                    blocked.Add(new("timer", id, "occupied"));
                Session((string?)row["sessionId"], "timer");
                Agent((string?)row["agentName"], "timer");
            }
        if (tx.Scalar("SELECT text FROM config_documents WHERE name='config'") is string text)
        {
            var app = ConfigurationYaml.Parse(text, "config");
            foreach (var identity in new AccessConfiguration(app).Snapshot.Values)
            {
                foreach (var binding in identity.Sessions)
                {
                    Agent(AccessConfiguration.ScopeAgent(binding), "access");
                    Session(binding, "access");
                }
                Session(identity.Webhook?.Session, "webhook");
            }
        }
        foreach (var page in Sessions.Chunk(2048))
        {
            using var query = tx.Command(
                """
                SELECT session_id FROM session_catalog WHERE session_id=ANY($1)
                UNION SELECT parent_reference FROM session_catalog WHERE parent_reference=ANY($1)
                UNION SELECT alias FROM session_alias WHERE alias=ANY($1)
                UNION SELECT session_id FROM session_heads WHERE session_id=ANY($1)
                UNION SELECT session_id FROM session_id_reservations WHERE session_id=ANY($1)
                UNION SELECT canonical_session_id FROM session_id_reservations WHERE canonical_session_id=ANY($1)
                UNION SELECT session_id FROM archive_branches WHERE session_id=ANY($1)
                UNION SELECT parent_session_id FROM archive_branches WHERE parent_session_id=ANY($1)
                UNION SELECT DISTINCT session_id FROM archive_blocks WHERE session_id=ANY($1)
                UNION SELECT DISTINCT session_id FROM archive_messages WHERE session_id=ANY($1)
                UNION SELECT "createdBySessionId" FROM tasks WHERE "createdBySessionId"=ANY($1)
                UNION SELECT "ownerSessionId" FROM tasks WHERE "ownerSessionId"=ANY($1)
                UNION SELECT "previousOwnerSessionId" FROM tasks WHERE "previousOwnerSessionId"=ANY($1)
                UNION SELECT "legacyGoalSessionId" FROM tasks WHERE "legacyGoalSessionId"=ANY($1)
                UNION SELECT "attachedSessionId" FROM tasks WHERE "attachedSessionId"=ANY($1)
                UNION SELECT "sessionId" FROM task_notes WHERE "sessionId"=ANY($1)
                UNION SELECT owner FROM toolscript_runs WHERE owner=ANY($1)
                UNION SELECT grant_runner FROM toolscript_runs WHERE grant_runner=ANY($1)
                UNION SELECT session_id FROM review_watermarks WHERE session_id=ANY($1)
                """,
                [page]
            );
            using var reader = query.ExecuteReader();
            while (reader.Read())
                Session(reader.GetString(0), "reserved_or_referenced");
        }
        foreach (var page in Tasks.Chunk(2048))
        {
            using var query = tx.Command("SELECT id FROM tasks WHERE id=ANY($1)", [page]);
            using var reader = query.ExecuteReader();
            while (reader.Read())
                blocked.Add(new("task", reader.GetString(0), "occupied"));
        }
        return blocked
            .DistinctBy(row => (row.Kind, row.Name))
            .OrderBy(row => row.Kind, StringComparer.Ordinal)
            .ThenBy(row => row.Name, StringComparer.Ordinal)
            .ToList();
    }
}
