-- reader-floor: 1
-- Private transfer receipts and immutable 1 MiB slots. The tenant relations participate
-- in foxwarm_deletion_tables(); the operator has no direct access to them.
-- An idle, active tenant also needs the operator's ownerless maintenance lease.
-- Keep the serving gate for every runtime and every transition to an actual owner.
-- Only the schema owner's SECURITY DEFINER work may open the in-transaction lease.
DROP TRIGGER foxwarm_require_serving_version ON tenant_leases;
DO $$ BEGIN
    EXECUTE format($ddl$
        CREATE TRIGGER foxwarm_require_serving_version BEFORE UPDATE OF epoch,owner_replica,state ON tenant_leases
        FOR EACH ROW WHEN (NEW.state='active' AND (OLD.epoch<>NEW.epoch OR OLD.state<>NEW.state OR OLD.owner_replica IS DISTINCT FROM NEW.owner_replica)
            AND (NEW.owner_replica IS NOT NULL OR CURRENT_USER<>%L))
        EXECUTE FUNCTION foxwarm_require_serving_version()
    $ddl$,current_user);
END $$;

CREATE TABLE agent_transfer_jobs (
    tenant_id integer NOT NULL,
    id uuid NOT NULL,
    request_id uuid NOT NULL,
    attempt integer NOT NULL CHECK (attempt>0),
    created_ms bigint NOT NULL,
    occupied boolean NOT NULL,
    destination text COLLATE "C" NOT NULL,
    receipt text COLLATE "C" NOT NULL,
    confirmations jsonb NOT NULL DEFAULT '{}',
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,request_id)
);
SELECT foxwarm_tenant_table('agent_transfer_jobs','SELECT, INSERT, UPDATE');
CREATE UNIQUE INDEX agent_transfer_slot ON agent_transfer_jobs(tenant_id) WHERE occupied;
CREATE INDEX agent_transfer_recent ON agent_transfer_jobs(tenant_id,created_ms DESC,id);
CREATE TABLE agent_transfer_parts (
    tenant_id integer NOT NULL,
    job_id uuid NOT NULL,
    attempt integer NOT NULL,
    part integer NOT NULL CHECK (part BETWEEN 0 AND 511),
    bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 1048576),
    digest bytea NOT NULL CHECK (octet_length(digest)=32),
    data bytea CHECK (octet_length(data)=bytes),
    received boolean NOT NULL DEFAULT false,
    PRIMARY KEY(tenant_id,job_id,attempt,part)
);
SELECT foxwarm_tenant_table('agent_transfer_parts','SELECT, INSERT, UPDATE(received)');
CREATE TABLE agent_transfer_details (
    tenant_id integer NOT NULL,
    job_id uuid NOT NULL,
    attempt integer NOT NULL,
    page integer NOT NULL,
    items text COLLATE "C" NOT NULL,
    PRIMARY KEY(tenant_id,job_id,attempt,page)
);
SELECT foxwarm_tenant_table('agent_transfer_details','SELECT, INSERT, DELETE');

-- Only records accepted by the portable reader. Payloads stay in the immutable parts;
-- file and media rows encode a byte range and a verified digest, never the binary body.
CREATE TABLE agent_transfer_stage (
    tenant_id integer NOT NULL,
    job_id uuid NOT NULL,
    ordinal integer NOT NULL,
    batch integer NOT NULL,
    kind text COLLATE "C" NOT NULL,
    identity_key text COLLATE "C" NOT NULL,
    value text COLLATE "C" NOT NULL,
    PRIMARY KEY(tenant_id,job_id,ordinal)
);
SELECT foxwarm_tenant_table('agent_transfer_stage','SELECT, INSERT, DELETE');
CREATE INDEX transfer_stage_batch ON agent_transfer_stage(tenant_id,job_id,batch,ordinal);
CREATE UNIQUE INDEX transfer_stage_titles ON agent_transfer_stage(tenant_id,job_id,identity_key) WHERE kind='presentation';

-- The one occupied transfer reserves its logical bytes in the job. Only successful
-- publication leaves a cumulative charge, independent of the Agent's later lifetime.
CREATE TABLE agent_import_charges (
    tenant_id integer NOT NULL,
    job_id uuid NOT NULL,
    bytes bigint NOT NULL CHECK (bytes>=0),
    PRIMARY KEY(tenant_id,job_id)
);
SELECT foxwarm_tenant_table('agent_import_charges','SELECT, INSERT');

-- Reverse references are checked by incoming Session ID. Creator and legacy goal
-- already lead their own indexes in the task schema.
CREATE INDEX tasks_owner_session ON tasks(tenant_id,"ownerSessionId");
CREATE INDEX tasks_previous_session ON tasks(tenant_id,"previousOwnerSessionId") WHERE "previousOwnerSessionId" IS NOT NULL;
CREATE INDEX tasks_attached_session ON tasks(tenant_id,"attachedSessionId") WHERE "attachedSessionId" IS NOT NULL;
CREATE INDEX task_notes_session ON task_notes(tenant_id,"sessionId");
CREATE INDEX fact_ledger_pending_agent ON fact_ledger(tenant_id,agent) WHERE state='pending';

-- The serving grant can prepare a job's immutable objects before the next grant
-- adopts them. Collection must not retire those claims between the two epochs.
CREATE OR REPLACE FUNCTION foxwarm_agent_gc_next(destination text) RETURNS TABLE(key text, status text)
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE id integer := current_setting('foxwarm.tenant')::integer; epoch bigint := current_setting('foxwarm.epoch')::bigint;
BEGIN
    IF foxwarm_agent_inventory_lock() IS DISTINCT FROM destination THEN RETURN; END IF;
    RETURN QUERY WITH candidate AS (
        SELECT r.content_key FROM agent_blob_reservations r WHERE r.tenant_id=id AND r.state<>'pinned'
            AND r.claim_epoch IS DISTINCT FROM epoch AND NOT EXISTS
            (SELECT 1 FROM agent_files f WHERE f.tenant_id=id AND f.blob_key=r.object_key)
            AND NOT EXISTS (SELECT 1 FROM agent_transfer_jobs j WHERE j.tenant_id=r.tenant_id AND j.occupied
                AND j.id=r.claim)
            ORDER BY r.gc_attempt NULLS FIRST,r.content_key LIMIT 1
    ) UPDATE agent_blob_reservations r SET state=CASE WHEN r.state='pending' THEN 'pending' ELSE 'deleting' END,
        gc_attempt=clock_timestamp() FROM candidate c WHERE r.tenant_id=id AND r.content_key=c.content_key
        RETURNING r.object_key,r.state;
END $$;

-- Unlinked originals can already have an old GC mark when an import adopts
-- them. Protect their digests if the operator suspends and sweeps at hand-off.
CREATE OR REPLACE FUNCTION foxwarm_blob_roots(id integer) RETURNS SETOF text LANGUAGE plpgsql SECURITY DEFINER AS $$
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
        UNION ALL SELECT identity_key FROM agent_transfer_stage WHERE kind='media' AND job_id IN
            (SELECT j.id FROM agent_transfer_jobs j WHERE j.occupied AND (j.receipt::jsonb->>'state' IN ('confirmed','applying')
                OR j.receipt::jsonb#>>'{import,preparedEpoch}' IS NOT NULL))
    ) roots UNION SELECT unnest(tokens) FROM blob_manifest_intents;
END $$;
DO $$ BEGIN
    EXECUTE format('ALTER FUNCTION foxwarm_agent_gc_next SET search_path TO pg_catalog,%I,pg_temp',current_schema());
    EXECUTE format('ALTER FUNCTION foxwarm_blob_roots SET search_path TO pg_catalog,%I,pg_temp',current_schema());
END $$;

-- Order membership removal before login deletion, as foxwarm_remove_member does.
-- The runtime has no direct membership grant or right to lock tenant settings. Do
-- not wait on a lifecycle transition already holding the tenant row before the lease.
CREATE FUNCTION foxwarm_transfer_admin(credential bigint, actor uuid, proof bytea) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer:=current_setting('foxwarm.tenant')::integer;
BEGIN
    PERFORM foxwarm_require_lease();
    PERFORM 1 FROM tenants WHERE tenant_id=t AND state='active' AND profile='hosted'
        AND credential_version=credential FOR SHARE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    IF actor IS NULL THEN RETURN proof IS NULL; END IF;
    PERFORM 1 FROM tenant_members WHERE tenant_id=t AND account_id=actor AND role='admin' FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM 1 FROM tenant_login_tokens WHERE tenant_id=t AND account_id=actor AND digest=proof
        AND last_used_at>clock_timestamp()-interval '90 days' FOR SHARE;
    RETURN FOUND;
END $$;

-- Sparse work queue for the operator and the deployment-wide reservation. No package,
-- user identity or report crosses the RLS boundary. Old attempts are never reused.
CREATE TABLE operator_transfers (
    tenant_id integer NOT NULL,
    job_id uuid NOT NULL,
    attempt integer NOT NULL,
    destination text COLLATE "C" NOT NULL,
    reserved bigint NOT NULL CHECK (reserved BETWEEN 0 AND 805306368),
    owner_epoch bigint,
    due timestamptz NOT NULL,
    retired boolean NOT NULL DEFAULT false,
    late boolean NOT NULL DEFAULT false,
    PRIMARY KEY(tenant_id,job_id,attempt)
);
CREATE INDEX operator_transfer_due ON operator_transfers(due);

-- Replicas may sample only deployment totals. Completed receipts and late verification
-- sweeps have released their staging reservation and contribute no cleanup debt.
CREATE FUNCTION foxwarm_transfer_usage() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $$
    SELECT jsonb_build_object('reservedBytes',coalesce(sum(reserved),0),
        'overdueJobs',count(*) FILTER (WHERE due<=now()),
        'oldestOverdueSeconds',greatest(0,floor(extract(epoch FROM now()-min(due))))::bigint)
    FROM operator_transfers WHERE reserved>0
$$;

CREATE FUNCTION foxwarm_transfer_charge() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE body jsonb; amount bigint; running boolean; deadline timestamptz; importing boolean;
BEGIN
    IF TG_OP='DELETE' THEN
        -- During tenant deletion the whole-namespace sweep also covers late writes.
        DELETE FROM operator_transfers WHERE tenant_id=OLD.tenant_id AND job_id=OLD.id
            AND (NOT late OR EXISTS (SELECT FROM tenants WHERE tenant_id=OLD.tenant_id AND state='deleting'));
        RETURN NULL;
    END IF;
    body := NEW.receipt::jsonb;
    IF NOT NEW.occupied THEN
        UPDATE operator_transfers SET reserved=0,owner_epoch=NULL,retired=false,
            due=clock_timestamp()+interval '7 days'
        WHERE tenant_id=NEW.tenant_id AND job_id=NEW.id AND attempt=NEW.attempt;
        RETURN NULL;
    END IF;
    importing := body ? 'import';
    running := body->>'state' IN ('queued','exporting','validating','applying');
    IF importing AND TG_OP='UPDATE' AND body->>'state' IN ('failed','expired','cancelled','validating')
        AND (OLD.receipt::jsonb->>'state' IN ('confirmed','applying')
            OR OLD.receipt::jsonb#>>'{import,preparedEpoch}' IS NOT NULL) THEN
        PERFORM 1 FROM agent_file_usage WHERE tenant_id=NEW.tenant_id FOR UPDATE;
        UPDATE agent_blob_reservations SET claim=NULL,claim_epoch=NULL
            WHERE tenant_id=NEW.tenant_id AND claim=NEW.id;
    END IF;
    amount := CASE WHEN importing THEN (body->>'bytes')::bigint + (body->'import'->>'stagedBytes')::bigint
        WHEN body->>'state'='ready' THEN (body->>'bytes')::bigint ELSE 536870912 END;
    deadline := CASE WHEN (body->>'cleanupPending')::boolean THEN clock_timestamp()
        WHEN body->>'state'='confirmed' THEN least(to_timestamp((body->>'expiresAt')::bigint/1000.0),
            to_timestamp((body#>>'{import,approval,startBy}')::bigint/1000.0))
        WHEN importing THEN to_timestamp((body->>'expiresAt')::bigint/1000.0)
        WHEN running THEN clock_timestamp()+interval '10 minutes'
        ELSE to_timestamp((body->>'expiresAt')::bigint/1000.0) END;
    IF TG_OP='INSERT' OR OLD.attempt<>NEW.attempt OR (importing AND amount>(SELECT reserved FROM operator_transfers
        WHERE tenant_id=NEW.tenant_id AND job_id=NEW.id AND attempt=NEW.attempt)) THEN
        -- READ COMMITTED: the query after this lock sees all earlier reservations.
        PERFORM pg_advisory_xact_lock(136421,1303);
        IF (SELECT coalesce(sum(reserved),0) FROM operator_transfers WHERE (tenant_id,job_id,attempt)<>
            (NEW.tenant_id,NEW.id,NEW.attempt))+amount>2147483648 THEN
            RAISE EXCEPTION 'transfer staging capacity reached' USING ERRCODE='FW013';
        END IF;
    END IF;
    IF TG_OP='INSERT' OR OLD.attempt<>NEW.attempt THEN
        INSERT INTO operator_transfers(tenant_id,job_id,attempt,destination,reserved,owner_epoch,due)
            VALUES(NEW.tenant_id,NEW.id,NEW.attempt,NEW.destination,amount,
                CASE WHEN running THEN current_setting('foxwarm.epoch')::bigint END,deadline);
    ELSE
        UPDATE operator_transfers SET reserved=CASE WHEN importing THEN amount ELSE least(reserved,amount) END,
            owner_epoch=CASE WHEN running THEN current_setting('foxwarm.epoch')::bigint ELSE NULL END,
            due=CASE WHEN running OR (body->>'cleanupPending')::boolean THEN least(due,deadline) ELSE deadline END,
            retired=(body->>'cleanupPending')::boolean
        WHERE tenant_id=NEW.tenant_id AND job_id=NEW.id AND attempt=NEW.attempt AND NOT late;
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER agent_transfer_charge AFTER INSERT OR UPDATE OR DELETE ON agent_transfer_jobs
    FOR EACH ROW EXECUTE FUNCTION foxwarm_transfer_charge();

-- One SQL page or a single retired object prefix per call. Network cleanup is always
-- outside the transaction. A confirmed empty prefix becomes an independent late check.
CREATE FUNCTION foxwarm_transfer_maintenance(t integer,j uuid,a integer,empty_prefix boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE e bigint; live boolean; maintenance boolean; work operator_transfers%ROWTYPE;
    body jsonb; now_ms bigint; receipt_attempt integer; removed integer;
BEGIN
    IF NOT EXISTS (SELECT FROM tenants WHERE tenant_id=t AND state<>'deleting' FOR KEY SHARE) THEN RETURN NULL; END IF;
    -- An expired active lease is a crash recovery signal. Only a lease already
    -- released can be borrowed and closed by maintenance.
    SELECT epoch,state='active' INTO e,live
        FROM tenant_leases WHERE tenant_id=t AND (state='released' OR expires_at>clock_timestamp()) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM set_config('foxwarm.tenant',t::text,true),set_config('foxwarm.epoch',e::text,true);
    SELECT receipt::jsonb,attempt INTO body,receipt_attempt FROM agent_transfer_jobs WHERE id=j FOR UPDATE;
    SELECT * INTO work FROM operator_transfers WHERE tenant_id=t AND job_id=j AND attempt=a FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF work.late THEN
        IF work.due>clock_timestamp() THEN RETURN NULL; END IF;
        IF NOT empty_prefix THEN RETURN work.destination; END IF;
        IF receipt_attempt=a THEN
            UPDATE operator_transfers SET late=false,due=to_timestamp((body->>'updatedAt')::bigint/1000.0)+interval '7 days'
                WHERE tenant_id=t AND job_id=j AND attempt=a;
        ELSE
            DELETE FROM operator_transfers WHERE tenant_id=t AND job_id=j AND attempt=a;
        END IF;
        RETURN NULL;
    END IF;
    IF work.owner_epoch=e AND live OR work.owner_epoch IS NULL AND work.due>clock_timestamp() THEN RETURN NULL; END IF;
    IF body->>'state'='applying' THEN RETURN NULL; END IF;
    IF body ? 'import' AND work.due>clock_timestamp() THEN RETURN NULL; END IF;
    IF work.owner_epoch IS NOT NULL AND work.owner_epoch<>e AND work.due>clock_timestamp() AND NOT live THEN RETURN NULL; END IF;
    maintenance:=NOT live;
    IF maintenance THEN
        UPDATE tenant_leases SET owner_replica=NULL WHERE tenant_id=t;
        PERFORM foxwarm_maintenance_lease(t,e,true);
    END IF;
    now_ms:=floor(extract(epoch FROM clock_timestamp())*1000);
    IF receipt_attempt=a AND body->>'state'='confirmed' AND (body->>'expiresAt')::bigint>now_ms THEN
        -- A prior binary may have started normally without claiming this job. Keep
        -- the sealed upload available for an explicit retry or cancellation.
        body := (body #- '{import,approval}' #- '{import,revision}' #- '{import,omittedSecrets}'
            #- '{import,preparedEpoch}' #- '{import,availableModels}')
            || jsonb_build_object('state','failed','updatedAt',now_ms,'report',NULL,
                'progress',(body->'progress') || '{"phase":"failed"}'::jsonb,
                'error',jsonb_build_object('code','interrupted','error','The import was interrupted. Review a fresh preview to retry.'));
        UPDATE agent_transfer_jobs SET receipt=body::text WHERE id=j;
    ELSIF work.reserved=0 THEN
        IF receipt_attempt=a THEN DELETE FROM agent_transfer_jobs WHERE id=j AND NOT occupied; END IF;
        DELETE FROM operator_transfers WHERE tenant_id=t AND job_id=j AND attempt=a;
    ELSIF receipt_attempt=a THEN
        IF NOT work.retired THEN
            IF body ? 'import' THEN
                body:=jsonb_set(body,'{import,partSha256}','[]') #- '{import,approval,digest}' #- '{import,omittedSecrets}'
                    #- '{import,preparedEpoch}' #- '{import,availableModels}';
                work.owner_epoch:=NULL;
            END IF;
            body:=body || jsonb_build_object('cleanupPending',true,'report',NULL,'updatedAt',now_ms,
                'progress',(body->'progress') || jsonb_build_object('phase',CASE WHEN work.owner_epoch IS NULL THEN 'expired' ELSE 'failed' END),
                'state',CASE WHEN work.owner_epoch IS NULL THEN 'expired' ELSE 'failed' END,
                'error',CASE WHEN work.owner_epoch IS NOT NULL THEN jsonb_build_object('code','interrupted','error','The export was interrupted.') END);
            UPDATE agent_transfer_jobs SET receipt=body::text WHERE id=j;
        END IF;
        DELETE FROM agent_transfer_parts WHERE ctid IN (SELECT ctid FROM agent_transfer_parts
            WHERE job_id=j AND attempt=a LIMIT 16);
        GET DIAGNOSTICS removed = ROW_COUNT;
        DELETE FROM agent_transfer_details WHERE ctid IN (SELECT ctid FROM agent_transfer_details
            WHERE job_id=j AND attempt=a LIMIT 64);
        IF FOUND THEN removed:=removed+1; END IF;
        DELETE FROM agent_transfer_stage WHERE ctid IN (SELECT ctid FROM agent_transfer_stage
            WHERE job_id=j LIMIT 1024);
        IF removed=0 AND NOT FOUND THEN
            IF work.destination='postgres' OR empty_prefix THEN
                UPDATE agent_transfer_jobs SET occupied=false,receipt=(body || '{"cleanupPending":false}'::jsonb)::text WHERE id=j;
                IF work.destination<>'postgres' THEN
                    UPDATE operator_transfers SET late=true,due=clock_timestamp()+interval '24 hours' WHERE tenant_id=t AND job_id=j AND attempt=a;
                END IF;
            ELSE
                IF maintenance THEN PERFORM foxwarm_maintenance_lease(t,e,false); END IF;
                RETURN work.destination;
            END IF;
        END IF;
    END IF;
    IF maintenance THEN PERFORM foxwarm_maintenance_lease(t,e,false); END IF;
    RETURN NULL;
END $$;
DO $$
DECLARE fn text;
BEGIN
    FOREACH fn IN ARRAY ARRAY['foxwarm_transfer_charge','foxwarm_transfer_maintenance','foxwarm_transfer_admin','foxwarm_transfer_usage'] LOOP
        EXECUTE format('ALTER FUNCTION %I SET search_path TO pg_catalog,%I,pg_temp',fn,current_schema());
        EXECUTE format('REVOKE ALL ON FUNCTION %I FROM PUBLIC',fn);
    END LOOP;
    EXECUTE format('GRANT SELECT ON operator_transfers TO %I',current_setting('foxwarm.operator_role'));
    EXECUTE format('GRANT EXECUTE ON FUNCTION foxwarm_transfer_usage TO %I,%I',current_setting('foxwarm.operator_role'),current_setting('foxwarm.app_role'));
    EXECUTE format('GRANT EXECUTE ON FUNCTION foxwarm_transfer_admin TO %I',current_setting('foxwarm.app_role'));
    EXECUTE format('GRANT EXECUTE ON FUNCTION foxwarm_transfer_maintenance TO %I',current_setting('foxwarm.operator_role'));
END $$;
