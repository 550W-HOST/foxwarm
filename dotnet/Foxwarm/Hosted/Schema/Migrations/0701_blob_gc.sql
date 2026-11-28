-- reader-floor: 1
ALTER TABLE tenants ADD COLUMN s3_gc_enabled boolean NOT NULL DEFAULT false;

-- Operator bookkeeping, like object deletion receipts. User content remains in the
-- fenced tenant tables. An active tenant need not have a serving lease to record marks.
CREATE TABLE operator_blob_gc (
    tenant_id integer NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    destination text COLLATE "C" NOT NULL,
    store text COLLATE "C" NOT NULL CHECK(store IN ('images','artifacts')),
    key text COLLATE "C" NOT NULL,
    token text COLLATE "C" NOT NULL,
    observed_version text COLLATE "C",
    observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    -- An exact S3 version. A request with an uncertain outcome must be resolved before resume.
    deleting_version text COLLATE "C",
    PRIMARY KEY (tenant_id,destination,store,key)
);
CREATE INDEX operator_blob_gc_tokens ON operator_blob_gc(tenant_id,token);

-- A manifest PUT can complete after its caller or owner has gone away. Keep outgoing
-- references as roots before dispatch; confirmed writes drop their intent. The
-- per-dispatch UUID also travels as object metadata, tying a completion to its own intent.
CREATE TABLE blob_manifest_intents (
    tenant_id integer NOT NULL,
    destination text COLLATE "C" NOT NULL,
    key text COLLATE "C" NOT NULL,
    upload_id uuid NOT NULL,
    tokens text[] COLLATE "C" NOT NULL,
    PRIMARY KEY (tenant_id,upload_id)
);
SELECT foxwarm_tenant_table('blob_manifest_intents','SELECT,INSERT,DELETE');

-- Match durable image hashes and artifact IDs even when carried inside serialized tool
-- arguments or JSON strings. Decode ASCII identifier escapes (including nested JSON).
CREATE FUNCTION foxwarm_blob_tokens(payload text) RETURNS SETOF text LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE escaped text; major text; n integer;
BEGIN
    IF position('\u00' in payload)>0 THEN
        FOR escaped IN SELECT DISTINCT m[1] FROM regexp_matches(payload,'(\\u00[0-7][0-9A-Fa-f])','g') m LOOP
            n := get_byte(decode(right(escaped,2),'hex'),0);
            IF n>0 THEN payload := regexp_replace(payload,'\\+'||substring(escaped from 2),
                CASE WHEN n=92 THEN '\\' ELSE chr(n) END,'g'); END IF;
        END LOOP;
    END IF;
    FOR major IN SELECT m[1] FROM regexp_matches(payload,'(art_[a-f0-9]{32}|[a-f0-9]{64,})','g') m LOOP
        IF length(major)<=64 THEN RETURN NEXT major;
        ELSE FOR n IN 1..length(major)-63 LOOP RETURN NEXT substring(major from n for 64); END LOOP;
        END IF;
    END LOOP;
END $$;

-- Deleted/updated roots can have existed only between two observations. Invalidate marks
-- in the same commit that removes the reference: a later unreferenced scan must start a
-- fresh PITR window. INSERT needs no invalidation because the final scan sees all live roots.
CREATE FUNCTION foxwarm_blob_unlink() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE payload text;
BEGIN
    IF NOT EXISTS(SELECT 1 FROM operator_blob_gc WHERE tenant_id=OLD.tenant_id) THEN RETURN NULL; END IF;
    CASE TG_TABLE_NAME
    WHEN 'session_heads' THEN payload := convert_from(OLD.envelope,'UTF8');
    WHEN 'session_segments' THEN payload := convert_from(OLD.records,'UTF8');
    -- Parts are raw UTF-8 strings and can contain NUL. Escape formatting keeps
    -- identifier ASCII intact and represents every binary byte as valid SQL text.
    WHEN 'session_envelope_parts' THEN payload := encode(OLD.value,'escape');
    ELSE payload := row_to_json(OLD)::text;
    END CASE;
    DELETE FROM operator_blob_gc WHERE tenant_id=OLD.tenant_id AND deleting_version IS NULL
        AND token IN (SELECT foxwarm_blob_tokens(payload));
    RETURN NULL;
END $$;
DO $$ DECLARE t text; BEGIN
    FOREACH t IN ARRAY ARRAY['session_heads','session_segments','session_envelope_parts','session_catalog','archive_messages','archive_blocks','archive_direct_effects','session_identity_pending_move'] LOOP
        EXECUTE format('CREATE TRIGGER foxwarm_blob_unlink AFTER UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION foxwarm_blob_unlink()',t);
    END LOOP;
END $$;

CREATE FUNCTION foxwarm_blob_roots(id integer) RETURNS SETOF text LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM set_config('foxwarm.tenant',id::text,true);
    RETURN QUERY SELECT DISTINCT foxwarm_blob_tokens(payload) FROM (
        SELECT convert_from(envelope,'UTF8') AS payload FROM session_heads
        UNION ALL SELECT convert_from(records,'UTF8') FROM session_segments
        UNION ALL SELECT encode(value,'escape') FROM session_envelope_parts
        UNION ALL SELECT metadata_json FROM session_catalog
        UNION ALL SELECT row_to_json(m)::text FROM archive_messages m
        UNION ALL SELECT row_to_json(b)::text FROM archive_blocks b
        UNION ALL SELECT row_to_json(d)::text FROM archive_direct_effects d
        UNION ALL SELECT record FROM session_identity_pending_move
    ) roots UNION SELECT unnest(tokens) FROM blob_manifest_intents;
END $$;

CREATE FUNCTION foxwarm_blob_inventory(id integer) RETURNS TABLE(store text,key text,created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM set_config('foxwarm.tenant',id::text,true);
    RETURN QUERY SELECT b.store,b.key,b.created_at FROM blob_objects b WHERE b.store IN ('images','artifacts');
END $$;
CREATE FUNCTION foxwarm_gc_manifest(id integer, manifest text) RETURNS SETOF bytea
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM set_config('foxwarm.tenant',id::text,true);
    IF manifest ~ '^art_[a-f0-9]{32}/[1-9][0-9]*\.json$' THEN
        RETURN QUERY SELECT data FROM blob_chunks WHERE store='artifacts' AND key=manifest ORDER BY chunk;
    END IF;
END $$;

-- Called under the tenant and lease locks. Never infer suspension from an expired lease
-- alone. Open an ownerless lease only inside the transaction and close it after the DML.
CREATE FUNCTION foxwarm_blob_gc_begin(id integer, expected bigint) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
    IF NOT EXISTS(SELECT 1 FROM tenants WHERE tenant_id=id AND state='suspended' FOR UPDATE) THEN
        RAISE EXCEPTION 'tenant is not suspended'; END IF;
    PERFORM 1 FROM tenant_leases WHERE tenant_id=id AND epoch=expected AND (state='released' OR expires_at<=clock_timestamp()) FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'tenant owner has not stopped'; END IF;
    UPDATE tenant_leases SET owner_replica=NULL WHERE tenant_id=id;
    PERFORM foxwarm_maintenance_lease(id,expected,true);
END $$;
CREATE FUNCTION foxwarm_blob_gc_pg(id integer, expected bigint, target_store text,target_key text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    IF target_store NOT IN ('images','artifacts') THEN RAISE EXCEPTION 'invalid blob store'; END IF;
    PERFORM foxwarm_blob_gc_begin(id,expected);
    DELETE FROM blob_chunks WHERE store=target_store AND key=target_key;
    DELETE FROM blob_objects WHERE store=target_store AND key=target_key;
    PERFORM foxwarm_maintenance_lease(id,expected,false);
END $$;

CREATE FUNCTION foxwarm_blob_pending(id integer,dest text) RETURNS TABLE(key text,upload_id uuid)
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM set_config('foxwarm.tenant',id::text,true);
    RETURN QUERY SELECT i.key,i.upload_id FROM blob_manifest_intents i WHERE i.destination=dest;
END $$;
CREATE FUNCTION foxwarm_blob_confirm_manifest(id integer,expected bigint,dest text,manifest text,dispatched uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM foxwarm_blob_gc_begin(id,expected);
    DELETE FROM blob_manifest_intents WHERE destination=dest AND key=manifest AND upload_id=dispatched;
    PERFORM foxwarm_maintenance_lease(id,expected,false);
END $$;

-- Used under the caller's tenant control lock by resume and offline export. Expose
-- the predicate without exposing the contents of the operator's claim table.
CREATE FUNCTION foxwarm_blob_gc_has_pending_deletes(id integer) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER AS $$
    SELECT EXISTS(SELECT 1 FROM operator_blob_gc WHERE tenant_id=id AND deleting_version IS NOT NULL)
$$;
CREATE FUNCTION foxwarm_blob_gc_resume() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    IF foxwarm_blob_gc_has_pending_deletes(NEW.tenant_id) THEN
        RAISE EXCEPTION 'Finish the pending blob collection before resuming the tenant.' USING ERRCODE='FW002'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER foxwarm_blob_gc_resume BEFORE UPDATE OF state ON tenants FOR EACH ROW
    WHEN (OLD.state='suspended' AND NEW.state='active') EXECUTE FUNCTION foxwarm_blob_gc_resume();

DO $$ DECLARE op text:=current_setting('foxwarm.operator_role'); fn text; BEGIN
    FOREACH fn IN ARRAY ARRAY['foxwarm_blob_tokens','foxwarm_blob_unlink','foxwarm_blob_pending','foxwarm_blob_confirm_manifest','foxwarm_blob_roots','foxwarm_blob_inventory','foxwarm_gc_manifest','foxwarm_blob_gc_begin','foxwarm_blob_gc_pg','foxwarm_blob_gc_resume','foxwarm_blob_gc_has_pending_deletes'] LOOP
        EXECUTE format('ALTER FUNCTION %I SET search_path TO pg_catalog,%I,pg_temp',fn,current_schema());
        EXECUTE format('REVOKE ALL ON FUNCTION %I FROM PUBLIC',fn);
    END LOOP;
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON operator_blob_gc TO %I',op);
    EXECUTE format('GRANT EXECUTE ON FUNCTION foxwarm_blob_tokens(text) TO %I',current_setting('foxwarm.app_role'));
    EXECUTE format('GRANT EXECUTE ON FUNCTION foxwarm_blob_pending(integer,text),foxwarm_blob_confirm_manifest(integer,bigint,text,text,uuid),foxwarm_blob_inventory(integer),foxwarm_gc_manifest(integer,text),foxwarm_blob_tokens(text),foxwarm_blob_roots(integer),foxwarm_blob_gc_pg(integer,bigint,text,text) TO %I',op);
END $$;
