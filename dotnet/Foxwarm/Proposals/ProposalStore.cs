using System.Data.Common;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Foxwarm.Proposals;

internal abstract class ProposalDatabase : IDisposable
{
    internal abstract T Run<T>(bool write, Func<ProposalRows, T> body);

    public virtual void Dispose() { }
}

internal sealed class ProposalRows(Func<string, object?[], DbCommand> command, bool tenant = false)
{
    internal string WatermarkKey => tenant ? "tenant_id,session_id" : "session_id";
    internal string RunId =>
        tenant ? "payload::json ->> 'runId'" : "json_extract(payload,'$.runId')";

    internal int Execute(string sql, params object?[] values)
    {
        using var cmd = command(sql, values);
        return cmd.ExecuteNonQuery();
    }

    internal object? Scalar(string sql, params object?[] values)
    {
        using var cmd = command(sql, values);
        return cmd.ExecuteScalar();
    }

    internal List<T> Query<T>(string sql, Func<DbDataReader, T> project, params object?[] values)
    {
        using var cmd = command(sql, values);
        using var reader = cmd.ExecuteReader();
        var result = new List<T>();
        while (reader.Read())
            result.Add(project(reader));
        return result;
    }
}

// Main-owned state, scoped to one installation or tenant. The database serializes writers;
// duplicate detection and occurrence updates use the same transaction in both modes.
internal sealed partial class ProposalStore(ProposalDatabase database) : IDisposable
{
    internal ProposalStore(string root)
        : this(new SqliteProposalDatabase(root)) { }

    internal Func<long> Clock { get; set; } = () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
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

    private static Proposal? Duplicate(ProposalRows rows, ProposalDraft draft, string source)
    {
        // Direct submissions describe a concrete change. The same reason can explain
        // several revisions, and a rejection does not prevent filing a new draft.
        if (source == "direct")
            return rows.Query(
                    "SELECT payload FROM proposals WHERE target_agent=$1 AND target_key=$2 AND status='open' ORDER BY created_at",
                    reader => reader.GetString(0),
                    draft.Target.Agent,
                    draft.TargetKey
                )
                .Select(Parse)
                .FirstOrDefault(item =>
                    item.Draft.Content == draft.Content
                    && item.Draft.Edits.SequenceEqual(draft.Edits)
                );

        return
            rows.Scalar(
                "SELECT payload FROM proposals WHERE target_key=$1 AND rule_key=$2 AND status IN ('open','stale','rejected') ORDER BY created_at LIMIT 1",
                draft.TargetKey,
                draft.RuleKey
            )
                is string payload
            ? Parse(payload)
            : null;
    }

    internal (Proposal Proposal, bool Created) File(
        ProposalDraft draft,
        string source,
        string sourceAgent,
        string? sourceSessionId,
        string? runId
    )
    {
        var result = database.Run(
            true,
            rows => File(rows, draft, source, sourceAgent, sourceSessionId, runId)
        );
        Notify();
        return result;
    }

    private (Proposal Proposal, bool Created) File(
        ProposalRows rows,
        ProposalDraft draft,
        string source,
        string sourceAgent,
        string? sourceSessionId,
        string? runId
    )
    {
        if (Duplicate(rows, draft, source) is { } existing)
        {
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
                rows.Execute(
                    "UPDATE proposals SET payload=$1,updated_at=$2 WHERE id=$3",
                    Serialize(existing).ToJsonText(),
                    existing.UpdatedAt,
                    existing.Id
                );
            }
            return (existing, false);
        }
        var now = Clock();
        var proposal = new Proposal(
            NewId("prop_"),
            ProposalStatuses.Open,
            source,
            sourceAgent,
            sourceSessionId,
            runId,
            draft,
            now,
            now
        );
        rows.Execute(
            "INSERT INTO proposals(id,target_agent,status,source,target_key,rule_key,created_at,updated_at,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$7,$8)",
            proposal.Id,
            proposal.TargetAgent,
            proposal.Status,
            source,
            draft.TargetKey,
            draft.RuleKey,
            now,
            Serialize(proposal).ToJsonText()
        );
        return (proposal, true);
    }

    // A committed batch survives cancellation, a later provider failure or a restart. Scope
    // status changes to the occurrences actually reviewed, including across Agent families.
    internal (int Created, int Matched, int Decided) SaveFactBatch(
        ReviewRun run,
        ProposalAnswer answer,
        IReadOnlyDictionary<string, IReadOnlyList<FactOccurrence>> shown
    )
    {
        var result = database.Run(
            true,
            rows =>
            {
                var created = 0;
                var matched = 0;
                var decided = 0;
                // Another family member may have committed while this reviewer was reading.
                var pending = Ledger(rows, shown.Values.SelectMany(group => group).ToList(), false)
                    .Where(f => f.State == FactStates.Pending)
                    .Select(f => f.Hash)
                    .ToHashSet(StringComparer.Ordinal);
                var now = Clock();
                void Mark(string hash, string state, string? reason)
                {
                    var changed = 0;
                    foreach (var fact in shown[hash].Where(f => f.State == FactStates.Pending))
                        changed += rows.Execute(
                            "UPDATE fact_ledger SET state=$1,state_ref=$2,updated_at=$3 WHERE session_id=$4 AND block_id=$5 AND hash=$6 AND state='pending'",
                            state,
                            reason,
                            now,
                            fact.SessionId,
                            fact.BlockId,
                            hash
                        );
                    if (changed > 0)
                        decided++;
                }
                foreach (var draft in answer.Proposals)
                {
                    if (!draft.Evidence.Any(locator => pending.Contains(locator[5..])))
                        continue;
                    var (item, added) = File(
                        rows,
                        draft,
                        "facts",
                        run.Agent,
                        run.SessionId,
                        run.Id
                    );
                    if (added)
                        created++;
                    else
                        matched++;
                    var rejected = item.Status == ProposalStatuses.Rejected;
                    foreach (var locator in draft.Evidence)
                        Mark(
                            locator[5..],
                            rejected ? FactStates.Dropped : FactStates.Promoted,
                            rejected ? "rejected:" + item.Id : item.Id
                        );
                }
                foreach (
                    var (entries, state, key) in new[]
                    {
                        (answer.Covered, FactStates.Covered, "where"),
                        (answer.Dropped, FactStates.Dropped, "reason"),
                    }
                )
                foreach (var entry in entries.OfType<JsonObject>())
                foreach (var hash in FactPromotion.Hashes(entry))
                {
                    var reason = entry[key]!.GetValue<string>();
                    Mark(hash, state, reason.Length <= 300 ? reason : reason[..297] + "...");
                }
                rows.Execute(
                    "UPDATE review_runs SET proposals=proposals+$1 WHERE id=$2",
                    created,
                    run.Id
                );
                return (created, matched, decided);
            }
        );
        Notify();
        return result;
    }

    private static string NewId(string prefix) =>
        prefix + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(6));

    internal Proposal? Get(string id) =>
        database.Run(
            false,
            rows =>
                rows.Scalar("SELECT payload FROM proposals WHERE id=$1", id) is string payload
                    ? Parse(payload)
                    : null
        );

    // Filters use bound parameters in both dialects. Empty sets match no rows.
    private static string Bind(List<object?> values, object? value)
    {
        values.Add(value);
        return "$" + values.Count;
    }

    private static string In(List<object?> values, string column, IEnumerable<string> items)
    {
        var names = items.Select(item => Bind(values, item)).ToList();
        return names.Count == 0 ? "FALSE" : $"{column} IN ({string.Join(',', names)})";
    }

    internal IReadOnlyList<Proposal> List(
        IReadOnlyCollection<string>? agents,
        IReadOnlyCollection<string>? statuses,
        int limit = 50,
        long? since = null
    ) =>
        database.Run(
            false,
            rows =>
            {
                var values = new List<object?>();
                var conditions = new List<string>();
                if (agents != null)
                    conditions.Add(In(values, "target_agent", agents));
                if (statuses != null)
                    conditions.Add(In(values, "status", statuses));
                if (since != null)
                    conditions.Add("updated_at>=" + Bind(values, since));
                return rows.Query(
                    "SELECT payload FROM proposals"
                        + Where(conditions)
                        + " ORDER BY created_at DESC,id LIMIT "
                        + Bind(values, limit),
                    reader => Parse(reader.GetString(0)),
                    values.ToArray()
                );
            }
        );

    private static string Where(List<string> conditions) =>
        conditions.Count == 0 ? "" : " WHERE " + string.Join(" AND ", conditions);

    internal IReadOnlyList<Proposal> ByRuns(IEnumerable<string> runIds) =>
        database.Run(
            false,
            rows =>
            {
                var values = new List<object?>();
                return rows.Query(
                    "SELECT payload FROM proposals WHERE "
                        + In(values, rows.RunId, runIds.Distinct())
                        + " ORDER BY created_at",
                    reader => Parse(reader.GetString(0)),
                    values.ToArray()
                );
            }
        );

    internal bool Update(Proposal proposal, params string[] expected)
    {
        proposal = proposal with { UpdatedAt = Clock() };
        var values = new List<object?>
        {
            proposal.Status,
            proposal.UpdatedAt,
            Serialize(proposal).ToJsonText(),
            proposal.Id,
        };
        var condition = In(values, "status", expected);
        var updated =
            database.Run(
                true,
                rows =>
                    rows.Execute(
                        "UPDATE proposals SET status=$1,updated_at=$2,payload=$3 WHERE id=$4 AND "
                            + condition,
                        values.ToArray()
                    )
            ) != 0;
        if (updated)
            Notify();
        return updated;
    }

    internal int Count(string status) =>
        database.Run(
            false,
            rows =>
                Convert.ToInt32(
                    rows.Scalar("SELECT count(*) FROM proposals WHERE status=$1", status)
                )
        );

    internal ReviewRun StartRun(string kind, string agent, string? sessionId)
    {
        var run = new ReviewRun(
            NewId("run_"),
            kind,
            agent,
            sessionId,
            Clock(),
            null,
            "running",
            null,
            0
        );
        database.Run(
            true,
            rows =>
                rows.Execute(
                    "INSERT INTO review_runs(id,kind,agent,session_id,started_at,status) VALUES($1,$2,$3,$4,$5,'running')",
                    run.Id,
                    kind,
                    agent,
                    sessionId,
                    run.StartedAt
                )
        );
        Notify();
        return run;
    }

    internal void FinishRun(
        string id,
        string status,
        string? detail,
        int proposals,
        ReviewOutcome? outcome = null
    )
    {
        database.Run(
            true,
            rows =>
                rows.Execute(
                    "UPDATE review_runs SET finished_at=$1,status=$2,detail=$3,proposals=$4 WHERE id=$5",
                    Clock(),
                    status,
                    outcome?.Encode(detail) ?? detail,
                    proposals,
                    id
                )
        );
        Notify();
    }

    internal ReviewRun? LastRun(string kind, string agent) =>
        Runs(agent, null, kind, 1).FirstOrDefault();

    private static string? Text(DbDataReader reader, int ordinal) =>
        reader.IsDBNull(ordinal) ? null : reader.GetString(ordinal);

    internal ReviewRun? Run(string id) => Runs(null, null, null, 1, id: id).FirstOrDefault();

    internal IReadOnlyList<ReviewRun> Runs(
        string? agent,
        string? sessionId,
        string? kind,
        int limit,
        long? before = null,
        string? id = null
    ) =>
        database.Run(
            false,
            rows =>
            {
                var values = new List<object?>();
                var conditions = new List<string>();
                if (agent != null)
                    conditions.Add("agent=" + Bind(values, agent));
                if (sessionId != null)
                    conditions.Add("session_id=" + Bind(values, sessionId));
                if (kind != null)
                    conditions.Add("kind=" + Bind(values, kind));
                if (before != null)
                    conditions.Add("started_at<" + Bind(values, before));
                if (id != null)
                    conditions.Add("id=" + Bind(values, id));
                return rows.Query(
                    "SELECT id,kind,agent,session_id,started_at,finished_at,status,detail,proposals FROM review_runs"
                        + Where(conditions)
                        + " ORDER BY started_at DESC,id LIMIT "
                        + Bind(values, limit),
                    r =>
                        ReadRun(
                            new ReviewRun(
                                r.GetString(0),
                                r.GetString(1),
                                r.GetString(2),
                                Text(r, 3),
                                r.GetInt64(4),
                                r.IsDBNull(5) ? null : r.GetInt64(5),
                                r.GetString(6),
                                Text(r, 7),
                                r.GetInt32(8)
                            )
                        ),
                    values.ToArray()
                );
            }
        );

    private static ReviewRun ReadRun(ReviewRun run)
    {
        if (run.Detail?.StartsWith(ReviewOutcome.Prefix, StringComparison.Ordinal) == true)
        {
            try
            {
                if (
                    JsonNode.Parse(run.Detail[ReviewOutcome.Prefix.Length..]) is JsonObject data
                    && data["reason"] is JsonValue
                )
                {
                    var detail = data["detail"]?.ToString();
                    data.Remove("detail");
                    return run with { Detail = detail, Outcome = data };
                }
            }
            catch (System.Text.Json.JsonException) { } // Legacy details are unrestricted text.
        }
        return run;
    }

    internal void AbandonRunning() =>
        database.Run(
            true,
            rows =>
                rows.Execute(
                    "UPDATE review_runs SET status='cancelled',detail=$2,finished_at=$1 WHERE status='running'",
                    Clock(),
                    new ReviewOutcome("interrupted").Encode("Main server stopped during the run.")
                )
        );

    internal long? ReviewedThrough(string sessionId) =>
        database.Run(
            false,
            rows =>
                rows.Scalar(
                    "SELECT reviewed_through FROM review_watermarks WHERE session_id=$1",
                    sessionId
                ) as long?
        );

    internal void SetReviewedThrough(string sessionId, long seq) =>
        database.Run(
            true,
            rows =>
                rows.Execute(
                    $"INSERT INTO review_watermarks(session_id,reviewed_through,updated_at) VALUES($1,$2,$3) ON CONFLICT({rows.WatermarkKey}) DO UPDATE SET reviewed_through=CASE WHEN review_watermarks.reviewed_through>excluded.reviewed_through THEN review_watermarks.reviewed_through ELSE excluded.reviewed_through END,updated_at=excluded.updated_at",
                    sessionId,
                    seq,
                    Clock()
                )
        );

    // Load states by indexed hash in bounded queries. Match the exact archive occurrence:
    // unrelated Sessions can have the same hash. Later batches only refresh the snapshot.
    internal IReadOnlyList<FactOccurrence> Ledger(
        IReadOnlyList<FactOccurrence> occurrences,
        bool register = true
    ) => database.Run(register, rows => Ledger(rows, occurrences, register));

    private IReadOnlyList<FactOccurrence> Ledger(
        ProposalRows rows,
        IReadOnlyList<FactOccurrence> occurrences,
        bool register
    )
    {
        var states = new Dictionary<(string, long, string), (string State, string? Reference)>();
        foreach (var hashes in occurrences.Select(f => f.Hash).Distinct().Chunk(500))
        {
            var parameters = new List<object?>();
            var filter = In(parameters, "hash", hashes);
            foreach (
                var row in rows.Query(
                    "SELECT session_id,block_id,hash,state,state_ref FROM fact_ledger WHERE "
                        + filter,
                    r =>
                        (
                            Key: (r.GetString(0), r.GetInt64(1), r.GetString(2)),
                            State: (r.GetString(3), Text(r, 4))
                        ),
                    parameters.ToArray()
                )
            )
                states[row.Key] = row.State;
        }
        var result = new List<FactOccurrence>(occurrences.Count);
        var now = Clock();
        foreach (var f in occurrences)
        {
            if (states.TryGetValue((f.SessionId, f.BlockId, f.Hash), out var saved))
                result.Add(f with { State = saved.State, StateRef = saved.Reference });
            else if (register)
            {
                rows.Execute(
                    "INSERT INTO fact_ledger(session_id,block_id,hash,agent,kind,text,context,attributed_to,created_at,state,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10) ON CONFLICT DO NOTHING",
                    f.SessionId,
                    f.BlockId,
                    f.Hash,
                    f.Agent,
                    f.Kind,
                    f.Text,
                    f.Context,
                    f.AttributedTo,
                    f.CreatedAt,
                    now
                );
                result.Add(f with { State = FactStates.Pending, StateRef = null });
            }
        }
        return result;
    }

    internal int MarkFacts(
        IEnumerable<string> hashes,
        string state,
        string? stateRef,
        params string[] from
    ) =>
        database.Run(
            true,
            rows =>
            {
                var changed = 0;
                foreach (var batch in hashes.Distinct().Chunk(500))
                {
                    var values = new List<object?> { state, stateRef, Clock() };
                    var where =
                        In(values, "hash", batch)
                        + (from.Length == 0 ? "" : " AND " + In(values, "state", from));
                    changed += rows.Execute(
                        "UPDATE fact_ledger SET state=$1,state_ref=$2,updated_at=$3 WHERE " + where,
                        values.ToArray()
                    );
                }
                return changed;
            }
        );

    internal IReadOnlyList<(string SessionId, long BlockId, string Kind, string Text)> FactSources(
        string hash
    ) =>
        database.Run(
            false,
            rows =>
                rows.Query(
                    "SELECT session_id,block_id,kind,text FROM fact_ledger WHERE hash=$1 ORDER BY created_at LIMIT 20",
                    r => (r.GetString(0), r.GetInt64(1), r.GetString(2), r.GetString(3)),
                    hash
                )
        );

    internal IReadOnlyList<(string State, string? StateRef)> FactStatesOf(string hash) =>
        database.Run(
            false,
            rows =>
                rows.Query(
                    "SELECT state,state_ref FROM fact_ledger WHERE hash=$1",
                    r => (r.GetString(0), Text(r, 1)),
                    hash
                )
        );

    public void Dispose() => database.Dispose();
}
