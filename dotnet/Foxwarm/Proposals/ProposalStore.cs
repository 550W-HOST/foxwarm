using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Proposals;

// One fact occurrence: a memory fact of one level-1 block. Hash is the Vector fact identity hash
// (kind and normalized text), so the same wording in two Sessions has one hash.
internal sealed record FactOccurrence(
    string SessionId,
    string Agent,
    long BlockId,
    string Hash,
    string Kind,
    string Text,
    string? Context,
    string AttributedTo,
    long CreatedAt,
    string State = FactStates.Pending,
    string? StateRef = null
);

internal static class FactStates
{
    internal const string Pending = "pending";
    internal const string Promoted = "promoted";
    internal const string Covered = "covered";
    internal const string Dropped = "dropped";
}

// One review or fact-promotion run, as the ledger records it.
internal sealed record ReviewRun(
    string Id,
    string Kind,
    string Agent,
    string? SessionId,
    long StartedAt,
    long? FinishedAt,
    string Status,
    string? Detail,
    int Proposals
);

// Main-owned, Agent-level proposal state: proposals, the run ledger, per-Session review
// watermarks and the fact ledger. It lives under state/, outside Agent folders, and never
// hydrates Sessions.
internal sealed class ProposalStore : IDisposable
{
    private readonly string path;
    private readonly object gate = new();
    private SqliteConnection? connection;

    internal ProposalStore(string root) =>
        path = System.IO.Path.Combine(root, "state", "proposals.sqlite");

    internal Func<long> Clock { get; set; } = () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    // Called after a proposal or run row changes, outside the store lock. The WebUI turns it
    // into a data-free realtime notice and rereads through its routes.
    internal Action? Changed { get; set; }

    private void Notify()
    {
        try
        {
            Changed?.Invoke();
        }
        catch (Exception error)
        {
            MainLog.Diagnostic("Proposal change notice failed: " + MainLog.SafeFailure(error));
        }
    }

    private SqliteConnection Open()
    {
        if (connection is not null)
            return connection;
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path)!);
        connection = new SqliteConnection(
            new SqliteConnectionStringBuilder
            {
                DataSource = path,
                Cache = SqliteCacheMode.Shared,
                Pooling = false,
            }.ToString()
        );
        connection.Open();
        connection.ExecuteNonQuery(
            "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; "
                + "CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,target_agent TEXT NOT NULL,status TEXT NOT NULL,source TEXT NOT NULL,target_key TEXT NOT NULL,rule_key TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,payload TEXT NOT NULL); "
                + "CREATE INDEX IF NOT EXISTS proposals_agent ON proposals(target_agent,status); "
                + "CREATE TABLE IF NOT EXISTS review_runs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,agent TEXT NOT NULL,session_id TEXT,started_at INTEGER NOT NULL,finished_at INTEGER,status TEXT NOT NULL,detail TEXT,proposals INTEGER NOT NULL DEFAULT 0); "
                + "CREATE INDEX IF NOT EXISTS review_runs_agent ON review_runs(agent,kind,started_at); "
                + "CREATE TABLE IF NOT EXISTS review_watermarks(session_id TEXT PRIMARY KEY,reviewed_through INTEGER NOT NULL,updated_at INTEGER NOT NULL); "
                + "CREATE TABLE IF NOT EXISTS fact_ledger(session_id TEXT NOT NULL,block_id INTEGER NOT NULL,hash TEXT NOT NULL,agent TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,context TEXT,attributed_to TEXT NOT NULL,created_at INTEGER NOT NULL,state TEXT NOT NULL,state_ref TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(session_id,block_id,hash)); "
                + "CREATE INDEX IF NOT EXISTS fact_ledger_hash ON fact_ledger(hash);"
        );
        return connection;
    }

    // Files a validated proposal. An exact-normalized duplicate of an open, stale or rejected
    // proposal for the same target is not stored: an open one gains the evidence as an
    // occurrence, a rejected one is left alone. Returns the stored or matched proposal and
    // whether it was new.
    internal (Proposal Proposal, bool Created) File(
        ProposalDraft draft,
        string source,
        string sourceAgent,
        string? sourceSessionId,
        string? runId
    )
    {
        var filed = FileLocked(draft, source, sourceAgent, sourceSessionId, runId);
        Notify();
        return filed;
    }

    private (Proposal Proposal, bool Created) FileLocked(
        ProposalDraft draft,
        string source,
        string sourceAgent,
        string? sourceSessionId,
        string? runId
    )
    {
        lock (gate)
        {
            var db = Open();
            using var tx = db.BeginTransaction();
            using (var find = db.CreateCommand())
            {
                find.Transaction = tx;
                find.CommandText =
                    "SELECT payload FROM proposals WHERE target_key=$target AND rule_key=$rule AND status IN ('open','stale','rejected') ORDER BY created_at LIMIT 1";
                find.Parameters.AddWithValue("$target", draft.TargetKey);
                find.Parameters.AddWithValue("$rule", draft.RuleKey);
                if (find.ExecuteScalar() is string existingPayload)
                {
                    var existing = Parse(existingPayload);
                    if (existing.Status is ProposalStatuses.Open or ProposalStatuses.Stale)
                    {
                        var occurrences = (existing.Occurrences ?? []).ToList();
                        occurrences.Add(
                            new JsonObject
                            {
                                ["at"] = Clock(),
                                ["source"] = source,
                                ["sessionId"] = sourceSessionId,
                                ["evidence"] = new JsonArray(
                                    draft.Evidence.Select(item => (JsonNode?)item).ToArray()
                                ),
                            }
                        );
                        existing = existing with { Occurrences = occurrences, UpdatedAt = Clock() };
                        Write(db, tx, existing);
                    }
                    tx.Commit();
                    return (existing, false);
                }
            }
            var now = Clock();
            var proposal = new Proposal(
                "prop_" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(6)),
                ProposalStatuses.Open,
                source,
                sourceAgent,
                sourceSessionId,
                runId,
                draft,
                now,
                now
            );
            Write(db, tx, proposal);
            tx.Commit();
            return (proposal, true);
        }
    }

    internal Proposal? Get(string id)
    {
        lock (gate)
        {
            using var command = Open().CreateCommand();
            command.CommandText = "SELECT payload FROM proposals WHERE id=$id";
            command.Parameters.AddWithValue("$id", id);
            return command.ExecuteScalar() is string payload ? Parse(payload) : null;
        }
    }

    // Newest first. Null agent or status lists every one.
    internal IReadOnlyList<Proposal> List(
        IReadOnlyCollection<string>? agents,
        IReadOnlyCollection<string>? statuses,
        int limit = 50,
        long? since = null
    )
    {
        lock (gate)
        {
            using var command = Open().CreateCommand();
            var where = new List<string>();
            if (agents is not null)
                where.Add(InList(command, "target_agent", "$a", agents));
            if (statuses is not null)
                where.Add(InList(command, "status", "$s", statuses));
            if (since is not null)
            {
                where.Add("updated_at>=$since");
                command.Parameters.AddWithValue("$since", since.Value);
            }
            command.CommandText =
                "SELECT payload FROM proposals"
                + (where.Count == 0 ? "" : " WHERE " + string.Join(" AND ", where))
                + " ORDER BY created_at DESC,id LIMIT $limit";
            command.Parameters.AddWithValue("$limit", limit);
            var result = new List<Proposal>();
            using var reader = command.ExecuteReader();
            while (reader.Read())
                result.Add(Parse(reader.GetString(0)));
            return result;
        }
    }

    // Proposals filed by these runs (their own new proposals, not later occurrences).
    internal IReadOnlyList<Proposal> ByRuns(IEnumerable<string> runIds)
    {
        lock (gate)
        {
            using var command = Open().CreateCommand();
            var ids = runIds.Distinct(StringComparer.Ordinal).ToArray();
            if (ids.Length == 0)
                return [];
            command.CommandText =
                "SELECT payload FROM proposals WHERE "
                + InList(command, "json_extract(payload,'$.runId')", "$r", ids)
                + " ORDER BY created_at";
            var result = new List<Proposal>();
            using var reader = command.ExecuteReader();
            while (reader.Read())
                result.Add(Parse(reader.GetString(0)));
            return result;
        }
    }

    // Replaces a stored proposal when its status is still `expected`; false when another
    // decision got there first.
    internal bool Update(Proposal proposal, params string[] expected)
    {
        lock (gate)
        {
            var db = Open();
            using var tx = db.BeginTransaction();
            using var read = db.CreateCommand();
            read.Transaction = tx;
            read.CommandText = "SELECT status FROM proposals WHERE id=$id";
            read.Parameters.AddWithValue("$id", proposal.Id);
            if (read.ExecuteScalar() is not string status || !expected.Contains(status))
                return false;
            Write(db, tx, proposal with { UpdatedAt = Clock() });
            tx.Commit();
        }
        Notify();
        return true;
    }

    // How many proposals have this status, for the WebUI's open count.
    internal int Count(string status)
    {
        lock (gate)
        {
            using var command = Open().CreateCommand();
            command.CommandText = "SELECT COUNT(*) FROM proposals WHERE status=$status";
            command.Parameters.AddWithValue("$status", status);
            return Convert.ToInt32(command.ExecuteScalar());
        }
    }

    private static void Write(SqliteConnection db, SqliteTransaction tx, Proposal proposal)
    {
        using var command = db.CreateCommand();
        command.Transaction = tx;
        command.CommandText =
            "INSERT INTO proposals(id,target_agent,status,source,target_key,rule_key,created_at,updated_at,payload) VALUES($id,$agent,$status,$source,$target,$rule,$created,$updated,$payload) "
            + "ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,payload=excluded.payload";
        command.Parameters.AddWithValue("$id", proposal.Id);
        command.Parameters.AddWithValue("$agent", proposal.TargetAgent);
        command.Parameters.AddWithValue("$status", proposal.Status);
        command.Parameters.AddWithValue("$source", proposal.Source);
        command.Parameters.AddWithValue("$target", proposal.Draft.TargetKey);
        command.Parameters.AddWithValue("$rule", proposal.Draft.RuleKey);
        command.Parameters.AddWithValue("$created", proposal.CreatedAt);
        command.Parameters.AddWithValue("$updated", proposal.UpdatedAt);
        command.Parameters.AddWithValue("$payload", Serialize(proposal).ToJsonText());
        command.ExecuteNonQuery();
    }

    internal static JsonObject Serialize(Proposal proposal)
    {
        var draft = proposal.Draft;
        var result = new JsonObject
        {
            ["id"] = proposal.Id,
            ["status"] = proposal.Status,
            ["source"] = proposal.Source,
            ["sourceAgent"] = proposal.SourceAgent,
            ["sourceSessionId"] = proposal.SourceSessionId,
            ["runId"] = proposal.RunId,
            ["kind"] = draft.Kind,
            ["target"] = draft.Target.ToJson(),
            ["rule"] = draft.Rule,
            ["reason"] = draft.Reason,
            ["edits"] = new JsonArray(
                draft.Edits.Select(edit => (JsonNode?)edit.ToJson()).ToArray()
            ),
            ["content"] = draft.Content,
            ["details"] = draft.Details,
            ["confidence"] = draft.Confidence,
            ["evidence"] = new JsonArray(draft.Evidence.Select(item => (JsonNode?)item).ToArray()),
            ["baseSha256"] = draft.BaseSha256,
            ["createdAt"] = proposal.CreatedAt,
            ["updatedAt"] = proposal.UpdatedAt,
            ["decidedAt"] = proposal.DecidedAt,
            ["decidedBy"] = proposal.DecidedBy,
            ["decisionNote"] = proposal.DecisionNote,
            ["handoff"] = proposal.Handoff?.DeepClone(),
            ["occurrences"] = new JsonArray(
                (proposal.Occurrences ?? []).Select(item => (JsonNode?)item.DeepClone()).ToArray()
            ),
        };
        if (proposal.AppliedEdits is { } applied)
            result["appliedEdits"] = new JsonArray(
                applied.Select(edit => (JsonNode?)edit.ToJson()).ToArray()
            );
        if (proposal.AppliedContent is { } appliedContent)
            result["appliedContent"] = appliedContent;
        return result;
    }

    internal static Proposal Parse(string payload)
    {
        var value = JsonNode.Parse(payload)!.AsObject();
        string? Text(string key) => SessionWait.Text(value[key]);
        long? Number(string key) => value[key] is JsonValue number ? number.GetValue<long>() : null;
        var draft = new ProposalDraft(
            Text("kind")!,
            ProposalTarget.FromJson(value["target"]!.AsObject()),
            Text("rule") ?? "",
            Text("reason") ?? "",
            Edits(value["edits"] as JsonArray ?? []),
            Text("content"),
            Text("confidence"),
            (value["evidence"] as JsonArray ?? [])
                .Select(SessionWait.Text)
                .OfType<string>()
                .ToArray(),
            Text("baseSha256"),
            Text("details")
        );
        return new Proposal(
            Text("id")!,
            Text("status")!,
            Text("source")!,
            Text("sourceAgent") ?? draft.Target.Agent,
            Text("sourceSessionId"),
            Text("runId"),
            draft,
            Number("createdAt") ?? 0,
            Number("updatedAt") ?? 0,
            Number("decidedAt"),
            Text("decidedBy"),
            Text("decisionNote"),
            value["handoff"] as JsonObject is { } handoff ? (JsonObject)handoff.DeepClone() : null,
            (value["occurrences"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Select(item => (JsonObject)item.DeepClone())
                .ToArray(),
            value["appliedEdits"] is JsonArray applied ? Edits(applied) : null,
            Text("appliedContent")
        );
    }

    private static ProposalEdit[] Edits(JsonArray value) =>
        value
            .OfType<JsonObject>()
            .Select(edit => new ProposalEdit(
                SessionWait.Text(edit["oldText"]) ?? "",
                SessionWait.Text(edit["newText"]) ?? ""
            ))
            .ToArray();

    // ---- Run ledger ----

    internal ReviewRun StartRun(string kind, string agent, string? sessionId)
    {
        var run = new ReviewRun(
            "run_" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(6)),
            kind,
            agent,
            sessionId,
            Clock(),
            null,
            "running",
            null,
            0
        );
        lock (gate)
        {
            using var command = Open().CreateCommand();
            command.CommandText =
                "INSERT INTO review_runs(id,kind,agent,session_id,started_at,status) VALUES($id,$kind,$agent,$session,$at,'running')";
            command.Parameters.AddWithValue("$id", run.Id);
            command.Parameters.AddWithValue("$kind", kind);
            command.Parameters.AddWithValue("$agent", agent);
            command.Parameters.AddWithValue("$session", (object?)sessionId ?? DBNull.Value);
            command.Parameters.AddWithValue("$at", run.StartedAt);
            command.ExecuteNonQuery();
        }
        Notify();
        return run;
    }

    internal void FinishRun(string id, string status, string? detail, int proposals)
    {
        lock (gate)
        {
            using var command = Open().CreateCommand();
            command.CommandText =
                "UPDATE review_runs SET finished_at=$at,status=$status,detail=$detail,proposals=$count WHERE id=$id";
            command.Parameters.AddWithValue("$id", id);
            command.Parameters.AddWithValue("$at", Clock());
            command.Parameters.AddWithValue("$status", status);
            command.Parameters.AddWithValue("$detail", (object?)detail ?? DBNull.Value);
            command.Parameters.AddWithValue("$count", proposals);
            command.ExecuteNonQuery();
        }
        Notify();
    }

    // The newest run of a kind for an Agent, or null.
    internal ReviewRun? LastRun(string kind, string agent) =>
        Runs(agent, null, kind, 1).FirstOrDefault();

    // Runs newest first, of one Agent or one Session, optionally of one kind.
    internal IReadOnlyList<ReviewRun> Runs(
        string? agent,
        string? sessionId,
        string? kind,
        int limit
    )
    {
        lock (gate)
        {
            using var command = Open().CreateCommand();
            var where = new List<string>();
            if (agent is not null)
            {
                where.Add("agent=$agent");
                command.Parameters.AddWithValue("$agent", agent);
            }
            if (sessionId is not null)
            {
                where.Add("session_id=$session");
                command.Parameters.AddWithValue("$session", sessionId);
            }
            if (kind is not null)
            {
                where.Add("kind=$kind");
                command.Parameters.AddWithValue("$kind", kind);
            }
            command.CommandText =
                "SELECT id,kind,agent,session_id,started_at,finished_at,status,detail,proposals FROM review_runs"
                + (where.Count == 0 ? "" : " WHERE " + string.Join(" AND ", where))
                + " ORDER BY started_at DESC,id LIMIT $limit";
            command.Parameters.AddWithValue("$limit", limit);
            using var reader = command.ExecuteReader();
            var result = new List<ReviewRun>();
            while (reader.Read())
                result.Add(
                    new ReviewRun(
                        reader.GetString(0),
                        reader.GetString(1),
                        reader.GetString(2),
                        reader.IsDBNull(3) ? null : reader.GetString(3),
                        reader.GetInt64(4),
                        reader.IsDBNull(5) ? null : reader.GetInt64(5),
                        reader.GetString(6),
                        reader.IsDBNull(7) ? null : reader.GetString(7),
                        reader.GetInt32(8)
                    )
                );
            return result;
        }
    }

    // Runs left `running` by a process that ended: nothing resumes after a restart.
    internal void AbandonRunning()
    {
        lock (gate)
        {
            using var command = Open().CreateCommand();
            command.CommandText =
                "UPDATE review_runs SET status='cancelled',detail='Main server stopped during the run.',finished_at=$at WHERE status='running'";
            command.Parameters.AddWithValue("$at", Clock());
            command.ExecuteNonQuery();
        }
    }

    // ---- Review watermarks ----

    internal long? ReviewedThrough(string sessionId)
    {
        lock (gate)
        {
            using var command = Open().CreateCommand();
            command.CommandText =
                "SELECT reviewed_through FROM review_watermarks WHERE session_id=$id";
            command.Parameters.AddWithValue("$id", sessionId);
            return command.ExecuteScalar() is long value ? value : null;
        }
    }

    internal void SetReviewedThrough(string sessionId, long seq)
    {
        lock (gate)
        {
            using var command = Open().CreateCommand();
            command.CommandText =
                "INSERT INTO review_watermarks(session_id,reviewed_through,updated_at) VALUES($id,$seq,$at) "
                + "ON CONFLICT(session_id) DO UPDATE SET reviewed_through=MAX(reviewed_through,excluded.reviewed_through),updated_at=excluded.updated_at";
            command.Parameters.AddWithValue("$id", sessionId);
            command.Parameters.AddWithValue("$seq", seq);
            command.Parameters.AddWithValue("$at", Clock());
            command.ExecuteNonQuery();
        }
    }

    // ---- Fact ledger ----

    // Records occurrences not yet in the ledger as pending; existing entries keep their state.
    // Returns every given occurrence with its ledger state.
    internal IReadOnlyList<FactOccurrence> Ledger(IReadOnlyList<FactOccurrence> occurrences)
    {
        lock (gate)
        {
            var db = Open();
            using var tx = db.BeginTransaction();
            var now = Clock();
            var result = new List<FactOccurrence>(occurrences.Count);
            foreach (var fact in occurrences)
            {
                using (var insert = db.CreateCommand())
                {
                    insert.Transaction = tx;
                    insert.CommandText =
                        "INSERT OR IGNORE INTO fact_ledger(session_id,block_id,hash,agent,kind,text,context,attributed_to,created_at,state,updated_at) VALUES($s,$b,$h,$agent,$kind,$text,$context,$attr,$created,'pending',$now)";
                    insert.Parameters.AddWithValue("$s", fact.SessionId);
                    insert.Parameters.AddWithValue("$b", fact.BlockId);
                    insert.Parameters.AddWithValue("$h", fact.Hash);
                    insert.Parameters.AddWithValue("$agent", fact.Agent);
                    insert.Parameters.AddWithValue("$kind", fact.Kind);
                    insert.Parameters.AddWithValue("$text", fact.Text);
                    insert.Parameters.AddWithValue(
                        "$context",
                        (object?)fact.Context ?? DBNull.Value
                    );
                    insert.Parameters.AddWithValue("$attr", fact.AttributedTo);
                    insert.Parameters.AddWithValue("$created", fact.CreatedAt);
                    insert.Parameters.AddWithValue("$now", now);
                    insert.ExecuteNonQuery();
                }
                using var read = db.CreateCommand();
                read.Transaction = tx;
                read.CommandText =
                    "SELECT state,state_ref FROM fact_ledger WHERE session_id=$s AND block_id=$b AND hash=$h";
                read.Parameters.AddWithValue("$s", fact.SessionId);
                read.Parameters.AddWithValue("$b", fact.BlockId);
                read.Parameters.AddWithValue("$h", fact.Hash);
                using var reader = read.ExecuteReader();
                reader.Read();
                result.Add(
                    fact with
                    {
                        State = reader.GetString(0),
                        StateRef = reader.IsDBNull(1) ? null : reader.GetString(1),
                    }
                );
            }
            tx.Commit();
            return result;
        }
    }

    // Sets the state of every occurrence of the given hashes, optionally only those still in
    // one of `from`. Returns how many occurrences changed.
    internal int MarkFacts(
        IEnumerable<string> hashes,
        string state,
        string? stateRef,
        params string[] from
    )
    {
        lock (gate)
        {
            var db = Open();
            using var tx = db.BeginTransaction();
            var changed = 0;
            foreach (var hash in hashes.Distinct(StringComparer.Ordinal))
            {
                using var command = db.CreateCommand();
                command.Transaction = tx;
                command.CommandText =
                    "UPDATE fact_ledger SET state=$state,state_ref=$ref,updated_at=$now WHERE hash=$h"
                    + (from.Length == 0 ? "" : " AND " + InList(command, "state", "$from", from));
                command.Parameters.AddWithValue("$state", state);
                command.Parameters.AddWithValue("$ref", (object?)stateRef ?? DBNull.Value);
                command.Parameters.AddWithValue("$now", Clock());
                command.Parameters.AddWithValue("$h", hash);
                changed += command.ExecuteNonQuery();
            }
            tx.Commit();
            return changed;
        }
    }

    // Where a fact was recorded: each Session and block of its occurrences, for evidence links.
    internal IReadOnlyList<(string SessionId, long BlockId, string Kind, string Text)> FactSources(
        string hash
    )
    {
        lock (gate)
        {
            using var command = Open().CreateCommand();
            command.CommandText =
                "SELECT session_id,block_id,kind,text FROM fact_ledger WHERE hash=$h ORDER BY created_at LIMIT 20";
            command.Parameters.AddWithValue("$h", hash);
            var result = new List<(string, long, string, string)>();
            using var reader = command.ExecuteReader();
            while (reader.Read())
                result.Add(
                    (
                        reader.GetString(0),
                        reader.GetInt64(1),
                        reader.GetString(2),
                        reader.GetString(3)
                    )
                );
            return result;
        }
    }

    internal IReadOnlyList<(string State, string? StateRef)> FactStatesOf(string hash)
    {
        lock (gate)
        {
            using var command = Open().CreateCommand();
            command.CommandText = "SELECT state,state_ref FROM fact_ledger WHERE hash=$h";
            command.Parameters.AddWithValue("$h", hash);
            var result = new List<(string, string?)>();
            using var reader = command.ExecuteReader();
            while (reader.Read())
                result.Add((reader.GetString(0), reader.IsDBNull(1) ? null : reader.GetString(1)));
            return result;
        }
    }

    private static string InList(
        SqliteCommand command,
        string column,
        string prefix,
        IEnumerable<string> values
    )
    {
        var names = new List<string>();
        foreach (var value in values)
        {
            var name = prefix + names.Count;
            names.Add(name);
            command.Parameters.AddWithValue(name, value);
        }
        return names.Count == 0 ? "0" : $"{column} IN ({string.Join(',', names)})";
    }

    public void Dispose()
    {
        lock (gate)
        {
            connection?.Dispose();
            connection = null;
        }
    }
}
