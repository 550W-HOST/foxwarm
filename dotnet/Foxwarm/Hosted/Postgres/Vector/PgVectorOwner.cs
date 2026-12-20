using System.Text.Json.Nodes;
using Foxwarm.Hosted.Metrics;
using Foxwarm.Sessions;
using Foxwarm.Vector;
using static Foxwarm.Vector.VectorText;

namespace Foxwarm.Hosted.Postgres.Vector;

/// <summary>The tenant-local scheduler owns no persistent state. Archive provides the work,
/// and each SQL batch publishes its derived rows and progress together under the owner epoch.</summary>
internal sealed partial class PgVectorOwner(TenantDb database, IArchiveStore archive, VectorConfiguration config,
    HttpClient embeddings, Func<string, string>? redact, TimeProvider? time = null) : IVectorOwner
{
    private readonly SemaphoreSlim writer = new(1, 1);
    private readonly object gate = new();
    private readonly TimeProvider clock = time ?? TimeProvider.System;
    private sealed class Hint(long seq, long block)
    {
        internal long Seq = seq;
        internal long Block = block;
        internal long Tokens;
        internal bool Ready;
        internal ITimer? Timer;
        internal long? Deadline;
    }
    private readonly Dictionary<string, Hint> hints = new(StringComparer.Ordinal);
    private readonly CancellationTokenSource stopping = new();
    private CancellationTokenRegistration lifetime;
    private Task scheduled = Task.CompletedTask;
    private Task startup = Task.CompletedTask;
    private bool draining;
    private volatile bool started;
    private volatile string? lexicalError;

    public Task StartAsync(CancellationToken token)
    {
        lifetime = token.Register(stopping.Cancel);
        database.Read(tx => tx.Scalar("SELECT 1 FROM vector_documents LIMIT 1"));
        started = true;
        startup = Task.Run(BackfillAsync);
        return Task.CompletedTask;
    }

    public Task WaitForStartupAsync() => startup;

    private async Task BackfillAsync()
    {
        // Keyset page the branch inventory; new writes also send ordinary scheduling hints.
        string after = "";
        while (!stopping.IsCancellationRequested)
        {
            var page = database.Read(tx =>
            {
                var ids = new List<string>();
                using var cmd = tx.Command("SELECT session_id FROM archive_branches WHERE session_id>$1 ORDER BY session_id LIMIT 128", after);
                using var reader = cmd.ExecuteReader();
                while (reader.Read()) ids.Add(reader.GetString(0));
                return ids;
            });
            if (page.Count == 0) return;
            foreach (var id in page)
            {
                stopping.Token.ThrowIfCancellationRequested();
                try
                {
                    var target = Maxima(id);
                    await ForceAsync(id, target.Seq, target.Block);
                }
                catch (Exception error) when (error is not OperationCanceledException and not TenantFencedException)
                {
                    Console.Error.WriteLine("Vector Archive backfill failed: " + MainLog.SafeFailure(error));
                }
            }
            after = page[^1];
        }
    }

    public void Schedule(string id, long seq, int tokens, long block)
    {
        var checkpoint = Checkpoint(id, "dense");
        if (seq <= checkpoint.Seq && block <= checkpoint.Block)
            return;
        lock (gate)
        {
            if (stopping.IsCancellationRequested) return;
            if (!hints.TryGetValue(id, out var hint))
                hints[id] = hint = new Hint(checkpoint.Seq, checkpoint.Block);
            if (seq == hint.Seq + 1 && tokens > 0)
                hint.Tokens += tokens;
            hint.Seq = Math.Max(seq, hint.Seq);
            hint.Block = Math.Max(block, hint.Block);
            if (hint.Ready) return;
            if (VectorRuntime.BatchDue(hint.Seq - checkpoint.Seq, hint.Tokens, hint.Block > checkpoint.Block))
                Queue(hint);
            else if (hint.Timer is null)
            {
                hint.Deadline = (clock.GetUtcNow() + VectorRuntime.MaxBatchLatency).ToUnixTimeMilliseconds();
                hint.Timer = clock.CreateTimer(_ =>
                {
                    lock (gate)
                        if (!stopping.IsCancellationRequested && hints.GetValueOrDefault(id) == hint)
                            Queue(hint);
                }, null, VectorRuntime.MaxBatchLatency, Timeout.InfiniteTimeSpan);
            }
        }
    }

    // Called under gate. The timer and immediate thresholds enter the same serialized path.
    private void Queue(Hint hint)
    {
        hint.Timer?.Dispose();
        hint.Timer = null;
        hint.Deadline = null;
        hint.Ready = true;
        if (draining) return;
        draining = true;
        scheduled = Task.Run(DrainHintsAsync);
    }

    private void RemoveHint(string id)
    {
        if (hints.Remove(id, out var hint)) hint.Timer?.Dispose();
    }

    private async Task DrainHintsAsync()
    {
        while (true)
        {
            KeyValuePair<string, Hint> next;
            lock (gate)
            {
                next = hints.FirstOrDefault(pair => pair.Value.Ready);
                if (next.Value is null || stopping.IsCancellationRequested)
                {
                    draining = false;
                    return;
                }
                hints.Remove(next.Key);
            }
            try { await ForceAsync(next.Key, next.Value.Seq, next.Value.Block); }
            catch (Exception error) { Console.Error.WriteLine("Vector Archive indexing failed: " + MainLog.SafeFailure(error)); }
        }
    }

    private (long Seq, long Block) Maxima(string id) => database.Read(tx =>
    {
        using var cmd = tx.Command("SELECT coalesce((SELECT max(seq) FROM archive_messages WHERE session_id=$1),0), coalesce((SELECT max(id) FROM archive_blocks WHERE session_id=$1),0)", id);
        using var reader = cmd.ExecuteReader();
        reader.Read();
        return (reader.GetInt64(0), reader.GetInt64(1));
    });

    private sealed record Progress(long Seq, long Tail, long Block);
    private Progress Checkpoint(string id, string lane) => database.Read(tx =>
    {
        using var cmd = tx.Command("SELECT raw_seq,raw_tail,block_id FROM vector_checkpoints WHERE session_id=$1 AND lane=$2", id, lane);
        using var reader = cmd.ExecuteReader();
        return reader.Read() ? new Progress(reader.GetInt64(0), reader.GetInt64(1), reader.GetInt64(2)) : new Progress(0, 0, 0);
    });

    public JsonObject Status(string id)
    {
        var target = Maxima(id);
        JsonObject Lane(Progress p) => new()
        {
            ["lastIndexedSeq"] = p.Seq,
            ["rawLastIndexedSeq"] = p.Seq,
            ["tailStartSeq"] = p.Tail,
            ["lastIndexedBlockId"] = p.Block,
            ["latestLocalMessageSeq"] = target.Seq,
            ["latestLocalBlockId"] = target.Block,
            ["pendingMessageCount"] = Math.Max(0, target.Seq - p.Seq),
            ["pendingBlockCount"] = Math.Max(0, target.Block - p.Block),
        };
        var result = Lane(Checkpoint(id, "dense"));
        lock (gate) result["maxLatencyDeadline"] = hints.GetValueOrDefault(id)?.Deadline;
        if (config.LexicalIndex)
        {
            var lexical = Lane(Checkpoint(id, "lexical"));
            lexical["ready"] = true;
            lexical["lastErrorCode"] = lexicalError;
            lexical["backfilling"] = !startup.IsCompleted;
            result["lexical"] = lexical;
        }
        return result;
    }

    public async Task<long> ForceAsync(string id, long seq, long block)
    {
        lock (gate)
            if (hints.TryGetValue(id, out var hint) && seq >= hint.Seq && block >= hint.Block)
                RemoveHint(id);
        await writer.WaitAsync(stopping.Token);
        try
        {
            var source = archive.ForSession(id);
            if (source.CanonicalSessionId != id || source.ReadBranch() is not { } branch) return 0;
            if (config.LexicalIndex)
            {
                try { await IndexAsync(source, branch, "lexical", seq, block); }
                catch (Exception error) when (error is not OperationCanceledException and not TenantFencedException)
                {
                    lexicalError = "LEXICAL_INDEX_FAILED";
                    Console.Error.WriteLine("Vector lexical indexing failed: " + MainLog.SafeFailure(error));
                }
            }
            return await IndexAsync(source, branch, "dense", seq, block);
        }
        finally { writer.Release(); }
    }

    private async Task<long> IndexAsync(IArchiveSession source, ArchiveBranch branch, string lane, long seq, long block)
    {
        var id = source.SessionId;
        var p = Checkpoint(id, lane);
        var dense = lane == "dense";
        if (branch.ParentSessionId is not null && (p.Seq < branch.MessageCap || p.Block < branch.BlockCap))
        {
            p = new(Math.Max(p.Seq, branch.MessageCap), p.Tail, Math.Max(p.Block, branch.BlockCap));
            Commit(id, lane, [], p);
        }
        while (p.Seq < seq)
        {
            stopping.Token.ThrowIfCancellationRequested();
            var suffix = source.ReadMessagesNumericRange(p.Seq + 1, seq, 128);
            if (suffix.Count == 0 || suffix.Any(r => r.SessionId != id)) break;
            var rows = new List<JsonObject>();
            var tail = p.Tail;
            var rewind = 0L;
            if (dense)
            {
                if (suffix.Any(record => Message(record.Message).Length != 0))
                {
                    rewind = p.Tail;
                    var segments = VectorRows.Segments(TailMessages(source, p).Concat(suffix));
                    rows.AddRange(segments.SelectMany(VectorRows.Raw));
                    tail = segments[^1].StartSeq;
                }
            }
            else
                foreach (var record in suffix)
                {
                    var text = Message(record.Message, rolePrefix: false, substantive: true, toolLimit: 0);
                    if (text.Length != 0) rows.Add(VectorLexicalRuntime.RawDocument(record, text));
                }
            var next = p with { Seq = suffix[^1].Seq, Tail = tail };
            Commit(id, lane, await PrepareAsync(rows, dense), next, rewind);
            p = next;
        }
        while (p.Block < block)
        {
            stopping.Token.ThrowIfCancellationRequested();
            var blocks = source.ReadBlocksNumericRange(p.Block + 1, block, 16);
            if (blocks.Count == 0 || blocks.Any(b => b.SessionId != id)) break;
            var rows = new List<JsonObject>();
            foreach (var record in blocks)
            {
                var hydrated = ArchiveContextReader.HydrateBlock(source, record);
                if (dense)
                {
                    if (VectorRows.Block(hydrated, source) is { } row) rows.Add(row);
                    rows.AddRange(VectorRows.Facts(hydrated));
                }
                else
                {
                    var documents = VectorLexicalRuntime.BlockDocuments(hydrated);
                    rows.Add(documents.Block);
                    rows.AddRange(documents.Facts);
                }
            }
            p = p with { Block = blocks[^1].Id };
            Commit(id, lane, await PrepareAsync(rows, dense), p);
        }
        return p.Seq;
    }

    // The previous segment is bounded by its substantive text, but its sequence range can
    // span arbitrarily many invisible records. Never materialize that whole Archive range.
    private IEnumerable<ArchiveMessageRecord> TailMessages(IArchiveSession source, Progress p)
    {
        for (var seq = p.Tail; seq > 0 && seq <= p.Seq;)
        {
            stopping.Token.ThrowIfCancellationRequested();
            var page = source.ReadMessagesNumericRange(seq, p.Seq, 128);
            if (page.Count == 0) yield break;
            foreach (var record in page)
                if (Message(record.Message).Length > 0) yield return record;
            seq = page[^1].Seq + 1;
        }
    }

    private sealed record Document(JsonObject Row, float[]? Embedding, string? SearchText, string[]? Tokens);
    private async Task<List<Document>> PrepareAsync(List<JsonObject> rows, bool dense)
    {
        var result = new List<Document>();
        foreach (var row in rows)
        {
            stopping.Token.ThrowIfCancellationRequested();
            if (dense) result.Add(new(row, await EmbedAsync(Text(row["chunk_text"]), false, stopping.Token), null, null));
            else
            {
                var text = ArchiveSearchText.IndexText(Text(row["text"])).Replace('\0', ' ');
                row.Remove("text");
                result.Add(new(row, null, text, Grams(text)));
            }
        }
        return result;
    }

    private async Task<float[]> EmbedAsync(string input, bool query, CancellationToken token)
    {
        var vector = await VectorRuntime.RequestEmbeddingAsync(embeddings, config, redact, input, query, token);
        if (vector.Length != 1024 || vector.Any(v => !float.IsFinite(v)))
            throw new InvalidDataException("Expected 1024 finite embedding components.");
        return vector;
    }

    private void Commit(string id, string lane, List<Document> docs, Progress p, long rewind = 0)
    {
        database.Write(tx =>
        {
            if (rewind > 0) tx.Execute("DELETE FROM vector_documents WHERE session_id=$1 AND lane=$2 AND memory_kind='raw' AND start_seq>=$3", id, lane, rewind);
            foreach (var doc in docs) Insert(tx, id, lane, doc);
            return tx.Execute("INSERT INTO vector_checkpoints(session_id,lane,raw_seq,raw_tail,block_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT (tenant_id,session_id,lane) DO UPDATE SET raw_seq=excluded.raw_seq,raw_tail=excluded.raw_tail,block_id=excluded.block_id", id, lane, p.Seq, p.Tail, p.Block);
        });
        HostedMetrics.IndexedRecords(docs.Count);
    }

    // Bulk identity changes and failed creation already cascade from the branch to both SQL
    // tables. Reads reconstruct current IDs from the branch rather than stored JSON identities.
    public Task RenameAsync(string oldId, string newId)
    {
        // A source may already be embedding outside SQL when the physical branch moves.
        // Re-read its committed maxima at the destination, including work the startup scan
        // has passed, without making an identity move wait for an embedding provider.
        if (!started) return Task.CompletedTask; // Identity recovery precedes the initial Archive scan.
        var target = Maxima(newId);
        lock (gate)
        {
            RemoveHint(oldId);
            if (!stopping.IsCancellationRequested && (target.Seq != 0 || target.Block != 0))
            {
                if (!hints.TryGetValue(newId, out var hint)) hints[newId] = hint = new Hint(0, 0);
                hint.Seq = Math.Max(hint.Seq, target.Seq);
                hint.Block = Math.Max(hint.Block, target.Block);
                Queue(hint);
            }
        }
        return Task.CompletedTask;
    }
    public Task ForkAsync(string id) => ForceAsync(id, 0, 0);
    public async Task ResetAsync(string id)
    {
        lock (gate) RemoveHint(id);
        await writer.WaitAsync(stopping.Token);
        try { database.Write(tx => { tx.Execute("DELETE FROM vector_documents WHERE session_id=$1", id); return tx.Execute("DELETE FROM vector_checkpoints WHERE session_id=$1", id); }); }
        finally { writer.Release(); }
    }

    // Facts live in the immutable block. Its ordinary checkpoint covers facts and summary
    // together, so a lost post-commit callback and an explicit fact hint recover identically.
    public async Task<int> IndexFactsAsync(ArchiveBlockRecord block)
    {
        await ForceAsync(block.SessionId, 0, block.Id);
        return VectorRows.Facts(block).Count;
    }

    public async ValueTask DisposeAsync()
    {
        stopping.Cancel();
        Task drain;
        lock (gate)
        {
            foreach (var hint in hints.Values) hint.Timer?.Dispose();
            hints.Clear();
            drain = scheduled;
        }
        try { await Task.WhenAll(startup, drain); }
        catch (OperationCanceledException) { }
        finally { lifetime.Dispose(); embeddings.Dispose(); writer.Dispose(); stopping.Dispose(); }
    }
}
