using Foxwarm.Hosted.Postgres;
using Npgsql;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class TenantTableIsolationTests
{
    private sealed record Row(string Table, string Columns, string Values)
    {
        internal string Insert => $"INSERT INTO {Table} (tenant_id, {Columns}) VALUES ($1, {Values})";
    }

    // One valid insert per migrated tenant relation, in dependency order. In particular,
    // inserting session_catalog updates the existing count rows through its real triggers.
    private static readonly Row[] Rows =
    [
        new("tenant_member_scopes", "scope_id, sessions", "gen_random_uuid(), ARRAY['team/*']"),
        new("tenant_member_settings", "template", "'assistant'"),
        new("tenant_login_tokens", "digest, account_id", "decode('01','hex'), gen_random_uuid()"),
        new("tenant_logs", "sequence, end_offset, recorded_ms, line", "1, 1, 0, decode('0a','hex')"),
        new("agent_transfer_jobs", "id,request_id,attempt,created_ms,occupied,destination,receipt", "gen_random_uuid(),gen_random_uuid(),1,0,false,'postgres','{}'"),
        new("agent_transfer_parts", "job_id,attempt,part,bytes,digest,data", "gen_random_uuid(),1,0,1,sha256('x'::bytea),'x'"),
        new("agent_transfer_details", "job_id,attempt,page,items", "gen_random_uuid(),1,0,'[]'"),
        new("agent_transfer_stage", "job_id,ordinal,batch,kind,identity_key,value", "gen_random_uuid(),0,0,'file','f','{}'"),
        new("agent_import_charges", "job_id,bytes", "gen_random_uuid(),1"),
        new("state_documents", "name, text", "'agents', '{}'"),
        new("session_heads", "session_id, lifetime_id, doc_version, commit_id, envelope, parts, segment_ids, segment_counts",
            "'s', gen_random_uuid(), 1, gen_random_uuid(), '{}', '{}', '{}', '{}'"),
        new("session_segments", "lifetime_id, segment_id, record_count, byte_length, codec, records", "gen_random_uuid(), 1, 0, 2, 0, '[]'"),
        new("session_envelope_parts", "lifetime_id, sha256, value", "gen_random_uuid(), 'digest', 'part'"),
        new("catalog_count", "session_count, busy_count, queued_count, managed_count, cached_tokens, input_tokens, output_tokens, cost, cost_count, positive_cost_count",
            "0, 0, 0, 0, 0, 0, 0, 0, 0, 0"),
        new("catalog_agent_count", "agent, session_count", "'main', 0"),
        new("catalog_parent_count", "parent_key, session_count, unpinned_session_count", "'', 0, 0"),
        new("catalog_parent_agent_count", "parent_key, agent, session_count", "'', 'main', 0"),
        new("catalog_node_count", "current_node, session_count, root_count", "'node', 0, 0"),
        new("catalog_revision", "revision", "1"),
        new("session_catalog", "session_id, agent, archived, pinned, last_message_time, message_count, busy, queue_length, managed_pending_count, current_node, cached_tokens, input_tokens, output_tokens, metadata_json, wait_present",
            "'s', 'main', 0, 0, 0, 0, 0, 0, 0, 'node', 0, 0, 0, '{}', false"),
        new("session_alias", "alias, session_id, ordinal", "'alias', 's', 0"),
        new("archive_messages", "session_id, seq, agent, timestamp, role, message_json, sequence_data", "'s', 1, 'main', 0, 'user', '{}', '{}'"),
        new("archive_blocks", "session_id, id, agent, level, source_kind, source_start, source_end, raw_start_seq, raw_end_seq, summary, created_at",
            "'s', 1, 'main', 1, 'message', 1, 1, 1, 1, 'summary', 0"),
        new("archive_branches", "session_id, created_at, updated_at", "'s', 0, 0"),
        new("session_id_reservations", "session_id, canonical_session_id, created_at, updated_at", "'s', 's', 0, 0"),
        new("archive_direct_effects", "session_id, started_at, origin, tool, outcome", "'s', 0, 'session', 'read', 'success'"),
        new("archive_effects_metadata", "session_id, seq", "'s', 1"),
        new("archive_tool_effects", "session_id, seq, part, sub, started_at, origin, tool, outcome", "'s', 1, 0, 0, 0, 'model', 'read', 'ok'"),
        new("session_identity_pending_move", "record", "'{}'"),
        new("tasks", "id, title, status, \"createdAt\", \"updatedAt\"", "'task', 'fixture', 'open', 0, 0"),
        new("task_notes", "\"taskId\", text, \"createdAt\"", "'task', 'note', 0"),
        new("proposals", "id,target_agent,status,source,target_key,rule_key,created_at,updated_at,payload", "'p','main','open','review','k','r',0,0,'{}'"),
        new("review_runs", "id,kind,agent,started_at,status", "'r','review','main',0,'done'"),
        new("review_watermarks", "session_id,reviewed_through,updated_at", "'s',1,0"),
        new("fact_ledger", "session_id,block_id,hash,agent,kind,text,attributed_to,created_at,state,updated_at", "'s',1,'h','main','fact','text','user',0,'pending',0"),
        new("toolscript_runs", "run_id, updated_at, record", "'run', 0, '{}'"),
        new("llm_journal_metadata", "key, value", "'key', 'value'"),
        new("llm_journal_objects", "object_id, object_kind, payload, created_at", "'object', 'prompt', '{}', 0"),
        new("llm_journal_requests", "request_id, purpose, iteration, created_at, prompt_object_id, tool_schema_object_id, requested_model_key, prompt_cache_key_hash, message_count, delta_depth",
            "'request', 'turn', 0, 0, 'object', 'object', 'model', 'cache', 0, 0"),
        new("llm_journal_request_objects", "request_id, object_id", "'request', 'object'"),
        new("llm_journal_attempt_starts", "event_id, request_id, attempt, started_at, concrete_model_id, provider_type, semantic_payload_sha256",
            "'start', 'request', 1, 0, 'model', 'provider', 'digest'"),
        new("llm_journal_attempt_results", "event_id, request_id, attempt, completed_at, outcome", "'finish', 'request', 1, 0, 'ok'"),
        new("llm_usage", "request_id, attempt, completed_at, purpose, model_key, provider_key, provider_type", "'request', 1, 0, 'turn', 'model', 'provider', 'fixture'"),
        new("llm_redaction", "request_id, attempt, completed_at, purpose, model_key, provider_key, provider_type, detected, literal, detected_labels, literal_labels, slots, detected_slots, cached_slots, detector_calls, detection_ms, omitted",
            "'request', 1, 0, 'turn', 'model', 'provider', 'fixture', 0, 0, '[]', '[]', 0, 0, 0, 0, 0, 0"),
        new("text_redaction_meta", "key, value", "'key', 'value'"),
        new("text_redaction_slots", "identity, slot, data, used", "'identity', 'slot', 'data', 1"),
        new("text_redaction_known", "id, data, seq", "'id', 'data', 1"),
        new("config_documents", "name, text, sha256", "'config', '{}', sha256('{}'::bytea)"),
        new("tenant_keys", "key_id, kek_id, nonce, wrapped", "'key', 'kek', repeat('x', 12)::bytea, repeat('x', 48)::bytea"),
        new("tenant_connections", "id, provider, key_id, data", "gen_random_uuid(), 'cloudflare', 'key', 'ciphertext'"),
        new("instance_credentials", "name, nonce, value", "'http-token', repeat('x', 12)::bytea, 'fixture'"),
        new("blob_objects", "store, key, byte_length, chunk_count, sha256", "'images', 'key', 1, 1, sha256('x'::bytea)"),
        new("blob_manifest_intents", "destination,key,tokens,upload_id", "'test','key',ARRAY['root'],gen_random_uuid()"),
        new("blob_chunks", "store, key, chunk, data", "'images', 'key', 0, 'x'"),
        new("vector_documents", "session_id, id, lane, agent, memory_kind, start_seq, end_seq, payload", "'s', 'raw:1', 'lexical', 'main', 'raw', 1, 1, '{}'"),
        new("vector_checkpoints", "session_id, lane, raw_seq, raw_tail, block_id", "'s', 'lexical', 1, 0, 0"),
        new("agent_file_usage", "entries", "0"),
        new("agent_files", "agent, path, kind, generation", "'main', '', 'dir', 1"),
        new("agent_blob_reservations", "content_key, object_key, byte_length, state", "'content', 'object', 1, 'stored'"),
    ];

    [Fact]
    public async Task EveryTenantTableRequiresTheOwningTenantAndACurrentWriteLease()
    {
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var tables = (string[])(await database.ScalarAsync("""
            SELECT array_agg(relname::text ORDER BY relname COLLATE "C")
            FROM pg_class WHERE relnamespace = current_schema()::regnamespace
              AND relkind IN ('r', 'p') AND relname <> ALL ($1)
            """, (object)SchemaLint.ClusterTables))!;
        Assert.Equal(tables, Rows.Select(row => row.Table).Order(StringComparer.Ordinal));

        await database.ExecuteOwnerAsync("""
            WITH t AS (INSERT INTO tenants(name) VALUES ('other') RETURNING tenant_id)
            INSERT INTO tenant_leases(tenant_id) SELECT tenant_id FROM t
            """);
        var app = database.OpenApp();
        var ownerId = await database.TenantIdAsync();
        var epoch = await database.TakeLeaseAsync(ownerId);
        var owner = new TenantDb(app, ownerId, epoch);
        var otherId = await database.TenantIdAsync("other");
        var other = new TenantDb(app, otherId, await database.TakeLeaseAsync(otherId));
        foreach (var row in Rows)
            Assert.Equal(1, owner.Write(tx => tx.Execute(row.Insert, ownerId)));

        await database.TakeLeaseAsync(ownerId, "successor");
        await Assert.AllAsync(Rows, async row =>
        {
            var count = $"SELECT count(*) FROM {row.Table}";
            Assert.Equal(0L, other.Read(tx => (long)tx.Scalar(count)!));
            var wrongTenant = Assert.Throws<PostgresException>(() => other.Write(tx => tx.Execute(row.Insert, ownerId)));
            Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, wrongTenant.SqlState);

            // Run as the application role without TenantDb.Write's preflight: the table's
            // own statement fence must reject a former owner, even for an append-only store.
            var stale = await Assert.ThrowsAsync<PostgresException>(() => app.ClusterAsync(async (tx, ct) =>
            {
                await tx.ExecuteAsync("SELECT set_config('foxwarm.tenant', $1, true), set_config('foxwarm.epoch', $2, true)", ct,
                    ownerId.ToString(System.Globalization.CultureInfo.InvariantCulture), epoch.ToString(System.Globalization.CultureInfo.InvariantCulture));
                return await tx.ExecuteAsync(row.Insert, ct, ownerId);
            }, default));
            Assert.Equal(TenantDb.FenceSqlState, stale.SqlState);
            Assert.Equal(1L, owner.Read(tx => (long)tx.Scalar(count)!));
        });
    }
}
