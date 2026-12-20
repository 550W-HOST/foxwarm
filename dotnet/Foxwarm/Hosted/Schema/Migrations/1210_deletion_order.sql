-- reader-floor: 1202
-- The sweep deletes at most a chunk at a time. Empty Archive derivatives before
-- their parent messages/branches; cascading through a single branch could otherwise
-- delete all of a large Session's documents inside one chunk.
CREATE OR REPLACE FUNCTION foxwarm_deletion_tables() RETURNS SETOF name LANGUAGE sql STABLE AS $$
    SELECT c.relname FROM pg_catalog.pg_class c WHERE c.relnamespace=(SELECT pronamespace FROM pg_catalog.pg_proc WHERE oid='foxwarm_deletion_tables'::regproc)
    AND c.relkind='r' AND (
        c.relname IN ('operator_blob_gc','provider_grants','operator_documents','tenant_hostnames','tenant_wakeups')
        OR (c.relforcerowsecurity AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
            WHERE t.tgrelid=c.oid AND t.tgfoid='foxwarm_fence'::regproc AND t.tgname='foxwarm_fence')))
    -- Drain GC marks before deleting rows whose unlink triggers can invalidate many marks.
    ORDER BY CASE c.relname
        WHEN 'operator_blob_gc' THEN -3
        WHEN 'archive_tool_effects' THEN -2 WHEN 'archive_effects_metadata' THEN -1
        WHEN 'vector_documents' THEN -1 WHEN 'vector_checkpoints' THEN -1
        WHEN 'task_notes' THEN 0 WHEN 'blob_chunks' THEN 0 WHEN 'session_alias' THEN 0
        WHEN 'session_catalog' THEN 1 WHEN 'tenant_keys' THEN 3 ELSE 2 END,c.relname
$$;

DO $$ BEGIN
    EXECUTE format('ALTER FUNCTION foxwarm_deletion_tables() SET search_path TO pg_catalog,%I,pg_temp', current_schema());
END $$;
