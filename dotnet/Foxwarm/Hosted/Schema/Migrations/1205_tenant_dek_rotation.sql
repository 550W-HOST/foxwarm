-- reader-floor: 1202
-- A requested rotation changes only this tenant's serving floor. No P2 owner can
-- open the new secrets or read a cache of mixed ciphertext generations.
ALTER TABLE tenants ADD COLUMN dek_request bigint NOT NULL DEFAULT 0;
ALTER TABLE tenant_leases ADD COLUMN dek_due_at timestamptz,
    ADD COLUMN requires_crypto_reader boolean NOT NULL DEFAULT false,
    ADD COLUMN min_reader_version integer NOT NULL DEFAULT 0 CHECK (min_reader_version >= 0);
ALTER TABLE tenant_keys ADD COLUMN generation bigint NOT NULL DEFAULT 0,
    ADD COLUMN previous_dek bytea,
    ADD COLUMN origin_fingerprint bytea CHECK (octet_length(origin_fingerprint)=32);
ALTER TABLE text_redaction_slots ADD COLUMN dek_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE text_redaction_known ADD COLUMN dek_generation bigint NOT NULL DEFAULT 0;
CREATE INDEX text_redaction_slots_generation ON text_redaction_slots(tenant_id,dek_generation);
CREATE INDEX text_redaction_known_generation ON text_redaction_known(tenant_id,dek_generation);
CREATE TRIGGER foxwarm_notify_dek AFTER UPDATE OF dek_request ON tenants
    FOR EACH STATEMENT EXECUTE FUNCTION foxwarm_notify_tenants();

DO $$ BEGIN
    EXECUTE format('REVOKE UPDATE ON tenant_leases FROM %I',current_setting('foxwarm.app_role'));
    EXECUTE format('GRANT UPDATE(owner_replica,epoch,state,acquired_at,expires_at,draining_since,requested_action) ON tenant_leases TO %I',current_setting('foxwarm.app_role'));
    -- Installation documents are written under a lease lock. Raising their floor on
    -- the same row avoids taking the tenant lock in reverse lifecycle order.
    EXECUTE format($ddl$
        CREATE OR REPLACE FUNCTION %1$I.foxwarm_raise_reader_version(level integer) RETURNS void
        LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I,pg_temp AS $body$
        BEGIN
            PERFORM %1$I.foxwarm_require_lease();
            UPDATE %1$I.tenant_leases SET min_reader_version = level
             WHERE tenant_id = current_setting('foxwarm.tenant')::integer AND min_reader_version < level;
        END $body$
    $ddl$,current_schema());
    EXECUTE format('GRANT UPDATE(nonce,value) ON instance_credentials TO %I',current_setting('foxwarm.app_role'));
    EXECUTE format($ddl$
        CREATE OR REPLACE FUNCTION %1$I.foxwarm_require_serving_version() RETURNS trigger
        LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,%1$I,pg_temp AS $body$
        DECLARE required integer;
        BEGIN
            -- P2 reads installation levels through 2, but checks only the tenants row.
            SELECT CASE WHEN NEW.min_reader_version>2 OR dek_request>0 OR NEW.requires_crypto_reader OR s3_gc_enabled THEN 1205 WHEN credential_version>0 OR object_identity IS NOT NULL THEN 1200 END
                INTO required FROM tenants WHERE tenant_id=NEW.tenant_id AND state='active';
            IF required IS NOT NULL AND NOT EXISTS
                (SELECT 1 FROM replicas WHERE replica_id=NEW.owner_replica AND binary_level>=required) THEN RETURN NULL; END IF;
            RETURN NEW;
        END $body$
    $ddl$,current_schema());
END $$;

-- Return progress but do not grant the operator access to tenant keys or user data.
CREATE FUNCTION foxwarm_dek_status(id integer, requested bigint) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE status text;
BEGIN
    PERFORM set_config('foxwarm.tenant',id::text,true);
    SELECT CASE WHEN generation<requested THEN 'requested' WHEN previous_dek IS NOT NULL THEN 'rotating'
                WHEN generation>0 THEN 'complete' ELSE 'idle' END INTO status FROM tenant_keys WHERE tenant_id=id;
    RETURN COALESCE(status,CASE WHEN requested>0 THEN 'requested' ELSE 'idle' END);
END $$;
REVOKE ALL ON FUNCTION foxwarm_dek_status FROM PUBLIC;
DO $$ BEGIN
    EXECUTE format('ALTER FUNCTION foxwarm_dek_status SET search_path TO pg_catalog,%I,pg_temp',current_schema());
    EXECUTE format('GRANT EXECUTE ON FUNCTION foxwarm_dek_status TO %I',current_setting('foxwarm.operator_role'));
END $$;

CREATE FUNCTION foxwarm_require_crypto_reader() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM foxwarm_require_lease();
    UPDATE tenant_leases SET requires_crypto_reader=true WHERE tenant_id=current_setting('foxwarm.tenant')::integer AND NOT requires_crypto_reader;
END $$;
REVOKE ALL ON FUNCTION foxwarm_require_crypto_reader FROM PUBLIC;
DO $$ BEGIN
    EXECUTE format('ALTER FUNCTION foxwarm_require_crypto_reader SET search_path TO pg_catalog,%I,pg_temp',current_schema());
    EXECUTE format('GRANT EXECUTE ON FUNCTION foxwarm_require_crypto_reader TO %I',current_setting('foxwarm.app_role'));
END $$;

CREATE FUNCTION foxwarm_finish_dek_rotation(g bigint) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM foxwarm_require_lease();
    UPDATE tenant_leases l SET dek_due_at=NULL WHERE l.tenant_id=current_setting('foxwarm.tenant')::integer
        AND EXISTS (SELECT 1 FROM tenants t WHERE t.tenant_id=l.tenant_id AND t.dek_request=g);
END $$;
REVOKE ALL ON FUNCTION foxwarm_finish_dek_rotation FROM PUBLIC;
DO $$ BEGIN
    EXECUTE format('ALTER FUNCTION foxwarm_finish_dek_rotation SET search_path TO pg_catalog,%I,pg_temp',current_schema());
    EXECUTE format('GRANT EXECUTE ON FUNCTION foxwarm_finish_dek_rotation TO %I',current_setting('foxwarm.app_role'));
END $$;
