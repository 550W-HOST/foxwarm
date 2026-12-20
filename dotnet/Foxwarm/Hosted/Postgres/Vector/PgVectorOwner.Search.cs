using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Vector;
using Npgsql;
using static Foxwarm.Vector.VectorText;

namespace Foxwarm.Hosted.Postgres.Vector;

internal sealed partial class PgVectorOwner
{
    // Character trigrams preserve the SQLite index's literal substring behavior for paths,
    // identifiers and normalized prose. The shared synthetic Han terms include two sentinels.
    private static string[] Grams(string text)
    {
        var runes = text.EnumerateRunes().ToArray();
        var grams = new HashSet<string>(StringComparer.Ordinal);
        for (int i = 2; i < runes.Length; ++i)
            grams.Add(string.Concat(runes[i - 2].ToString(), runes[i - 1].ToString(), runes[i].ToString()));
        return grams.ToArray();
    }
    private static void Insert(PgTx tx, string session, string lane, Document doc)
    {
        var row = doc.Row;
        var dense = lane == "dense";
        var kind = Text(row["memory_kind"]);
        var key = dense ? Text(row["id"])[(session.Length + 1)..] : kind + ":" + Text(row["source_key"]);
        var time = kind == "raw" ? SessionWait.Number(row["timestamp"]) : null;
        tx.Execute("""
            INSERT INTO vector_documents (session_id,id,lane,agent,memory_kind,start_seq,end_seq,block_id,start_timestamp,end_timestamp,payload,embedding,tokens,search_text)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::real[]::public.vector,$13,$14)
            ON CONFLICT (tenant_id,session_id,lane,id) DO UPDATE SET agent=excluded.agent,start_seq=excluded.start_seq,
                end_seq=excluded.end_seq,block_id=excluded.block_id,start_timestamp=excluded.start_timestamp,end_timestamp=excluded.end_timestamp,
                payload=excluded.payload,embedding=excluded.embedding,tokens=excluded.tokens,search_text=excluded.search_text
            """, session, key, lane, Text(row["agent"]), kind, VectorRuntime.Integer(row["start_seq"]), VectorRuntime.Integer(row["end_seq"]),
            row["block_id"] is null ? (long?)null : VectorRuntime.Integer(row["block_id"]), SessionWait.Number(row["start_timestamp"]) ?? time,
            SessionWait.Number(row["end_timestamp"]) ?? time, row.ToJsonText(), new NpgsqlParameter<float[]> { TypedValue = doc.Embedding }, doc.Tokens, doc.SearchText);
    }

    private static string Scope(VectorSearchOptions? options, List<object?> args)
    {
        var terms = new List<string>();
        string Bind(object x) { args.Add(x); return "$" + args.Count; }
        // The indexed Agent is historical attribution. session_id cascades on moves.
        if (options?.Agent is { Length: > 0 } agent)
            terms.Add("(CASE WHEN strpos(session_id,'/')=0 THEN 'main' ELSE split_part(session_id,'/',1) END)=" + Bind(agent));
        if (options?.SessionIds is { Length: > 0 } ids) terms.Add($"session_id=ANY({Bind(ids)})");
        if (options?.StartTime is long start) terms.Add("end_timestamp>=" + Bind(start));
        if (options?.EndTime is long end) terms.Add("start_timestamp<" + Bind(end));
        if (options?.LineageSessions is { Count: > 0 } scopes)
        {
            var branches = new List<string>();
            foreach (var group in scopes.GroupBy(s => s.SessionId, StringComparer.Ordinal))
            {
                var session = Bind(group.Key);
                var raw = group.Min(s => s.MaxMessageSeq) is long seq ? " AND start_seq<=" + Bind(seq) : "";
                var block = group.Min(s => s.MaxBlockId) is long cap ? " AND block_id<=" + Bind(cap) : "";
                branches.Add($"(session_id={session} AND ((memory_kind='raw'{raw}) OR (memory_kind<>'raw'{block})))");
            }
            terms.Add("(" + string.Join(" OR ", branches) + ")");
        }
        return terms.Count == 0 ? "" : " AND " + string.Join(" AND ", terms);
    }

    public async Task<VectorSearchResult> SearchAsync(string query, int limit, VectorSearchOptions? options, CancellationToken cancellationToken = default)
    {
        using var search = CancellationTokenSource.CreateLinkedTokenSource(stopping.Token, cancellationToken);
        var token = search.Token;
        var vector = await EmbedAsync(query, true, token);
        // Fuse candidate families before trimming the result page, so a dense tie does
        // not discard a strong lexical match at the page boundary.
        var candidateLimit = config.HybridSearch ? Math.Max(limit, Math.Clamp(limit * 4, 20, 200)) : limit;
        var dense = await VectorRuntime.DenseCandidatesAsync(candidateLimit, options, count => DenseAsync(vector, options, count, token), archive.ForSession, token);
        var meta = new JsonObject
        {
            ["configured"] = config.HybridSearch,
            ["ready"] = config.LexicalIndex,
            ["backfilling"] = !startup.IsCompleted,
            ["errorCode"] = null
        };
        IReadOnlyList<JsonObject> hits = [];
        if (config.HybridSearch)
        {
            try { hits = await LexicalAsync(query, options, candidateLimit, token); }
            catch (Exception error) when (error is not OperationCanceledException)
            { meta["errorCode"] = "LEXICAL_QUERY_FAILED"; }
        }
        return VectorRuntime.Combine(hits.Count == 0 ? dense.Take(limit).ToArray() : dense, new(hits, meta), limit);
    }

    private Task<IReadOnlyList<JsonObject>> DenseAsync(float[] vector, VectorSearchOptions? options, int count, CancellationToken token) =>
        database.ReadAsync<IReadOnlyList<JsonObject>>(async (tx, cancel) =>
        {
            await tx.ExecuteAsync("SET LOCAL hnsw.iterative_scan = strict_order", cancel);
            var args = new List<object?> { new NpgsqlParameter<float[]> { TypedValue = vector }, count };
            // LanceDB's L2 distance is squared Euclidean; order on the direct operator so
            // PostgreSQL can use HNSW, and expose squared distance to shared family ranking.
            var distance = "embedding OPERATOR(public.<->) $1::real[]::public.vector";
            using var command = tx.Command($"SELECT session_id,id,payload,{distance} FROM vector_documents WHERE lane='dense' AND embedding IS NOT NULL" + Scope(options, args) + $" ORDER BY {distance} LIMIT $2", args.ToArray());
            await using var reader = await command.ExecuteReaderAsync(cancel);
            var rows = new List<JsonObject>();
            while (await reader.ReadAsync(cancel))
            {
                var row = JsonNode.Parse(reader.GetString(2))!.AsObject();
                var session = reader.GetString(0);
                var old = Text(row["session_id"]);
                row["id"] = session + ":" + reader.GetString(1);
                row["message_id"] = session + Text(row["message_id"])[old.Length..];
                row["session_id"] = session;
                var d = reader.GetDouble(3);
                row["_distance"] = d * d;
                rows.Add(row);
            }
            return rows;
        }, token: token);

    private Task<IReadOnlyList<JsonObject>> LexicalAsync(string query, VectorSearchOptions? options, int count, CancellationToken token)
    {
        var compiled = ArchiveSearchText.Compile(query);
        return database.ReadAsync<IReadOnlyList<JsonObject>>(async (tx, cancel) =>
        {
            var rows = new List<JsonObject>();
            foreach (var (lane, terms) in new[] { ("identifier", compiled.Identifiers), ("prose", compiled.ProseTerms) })
            {
                if (terms.Length == 0) continue;
                var args = new List<object?> { count };
                var scope = Scope(options, args);
                var predicates = new List<string>();
                var ranks = new List<string>();
                foreach (var term in terms)
                {
                    var literal = term.Replace('\0', ' ');
                    args.Add(Grams(literal));
                    var gram = "$" + args.Count;
                    args.Add(literal);
                    var position = $"strpos(search_text,${args.Count})";
                    predicates.Add($"(tokens @> {gram} AND {position}>0)");
                    // Count literal, non-overlapping occurrences; rank shorter matching
                    // documents higher without changing identifier or Han substring semantics.
                    ranks.Add($"(length(search_text)-length(replace(search_text,${args.Count},'')))::double precision / length(${args.Count})");
                }
                using var command = tx.Command("SELECT session_id,payload FROM vector_documents WHERE lane='lexical' AND tokens IS NOT NULL" + scope + " AND (" +
                    string.Join(lane == "identifier" ? " OR " : " AND ", predicates) + ") ORDER BY (" + string.Join('+', ranks) + ") / sqrt(greatest(length(search_text),1)) DESC,session_id,id LIMIT $1", args.ToArray());
                await using var reader = await command.ExecuteReaderAsync(cancel);
                var rank = 0;
                var seen = new HashSet<string>(StringComparer.Ordinal);
                while (await reader.ReadAsync(cancel))
                {
                    var row = JsonNode.Parse(reader.GetString(1))!.AsObject();
                    var session = reader.GetString(0);
                    var old = Text(row["session_id"]);
                    string family = session + Text(row["source_family"])[old.Length..];
                    row.Remove("text");
                    row["session_id"] = session;
                    row["id"] = $"fts:{Text(row["memory_kind"])}:{session}:{Text(row["source_key"])}";
                    row["kind"] = Text(row["memory_kind"]) == "raw" ? "raw" : "block";
                    row["source_family"] = family;
                    row["lexical_lane"] = lane;
                    row["lexical_rank"] = rank;
                    row["lexical_score"] = Math.Max(1, 999 - rank++);
                    if (seen.Add(family)) rows.Add(row);
                }
            }
            return rows;
        }, snapshot: true, token: token);
    }
}
