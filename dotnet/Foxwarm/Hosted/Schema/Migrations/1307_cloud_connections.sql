-- reader-floor: 1
-- No grant survives removal or a demotion followed by re-promotion.
ALTER TABLE tenant_members ADD COLUMN authority uuid NOT NULL DEFAULT gen_random_uuid();
CREATE FUNCTION foxwarm_change_authority() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    NEW.authority := gen_random_uuid();
    RETURN NEW;
END $$;
CREATE TRIGGER foxwarm_change_authority BEFORE UPDATE OF role ON tenant_members
    FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role) EXECUTE FUNCTION foxwarm_change_authority();

-- The account service has no access to tenant data keys or connection grants. It
-- only advances a start ticket to browser-bound state and then to a handoff.
CREATE TABLE account_connection_flows (
    digest bytea PRIMARY KEY,
    tenant_id integer NOT NULL,
    account_id uuid NOT NULL,
    authority uuid NOT NULL,
    hostname text COLLATE "C" NOT NULL,
    provider text COLLATE "C" NOT NULL,
    registration text COLLATE "C" NOT NULL,
    challenge text COLLATE "C" NOT NULL,
    login_digest bytea NOT NULL,
    replacement uuid,
    prior_version uuid,
    phase text COLLATE "C" NOT NULL DEFAULT 'start' CHECK (phase IN ('start','consent','return')),
    code text COLLATE "C",
    expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
    FOREIGN KEY (tenant_id,account_id) REFERENCES tenant_members ON DELETE CASCADE
);
CREATE INDEX ON account_connection_flows(expires_at);
CREATE INDEX ON account_connection_flows(tenant_id,account_id);

CREATE FUNCTION foxwarm_connection_admin(actor uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM foxwarm_require_lease();
    RETURN (SELECT authority FROM tenant_members WHERE tenant_id=current_setting('foxwarm.tenant')::integer
        AND account_id=actor AND role='admin' FOR SHARE);
END $$;

CREATE FUNCTION foxwarm_begin_connection(actor uuid, host text, ticket bytea, config text, pkce text, login bytea, prior uuid, version uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer;
BEGIN
    INSERT INTO account_connection_flows(digest,tenant_id,account_id,authority,hostname,provider,registration,challenge,login_digest,replacement,prior_version)
        VALUES (ticket,t,actor,foxwarm_connection_admin(actor),host,'cloudflare',config,pkce,login,prior,version);
END $$;

CREATE FUNCTION foxwarm_claim_connection(actor uuid, host text, ticket bytea, config text, pkce text, login bytea)
RETURNS TABLE(code text, replacement uuid, authority uuid, prior_version uuid) LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer;
    current_authority uuid := foxwarm_connection_admin(actor);
BEGIN
    RETURN QUERY DELETE FROM account_connection_flows f WHERE f.digest=ticket AND f.phase='return'
        AND f.tenant_id=t AND f.account_id=actor AND f.authority=current_authority
        AND f.hostname=host AND f.provider='cloudflare' AND f.registration=config
        AND f.challenge=pkce AND f.login_digest=login AND f.expires_at>clock_timestamp()
        AND EXISTS (SELECT FROM tenant_hostnames h WHERE h.tenant_id=t AND h.hostname=host)
        RETURNING f.code,f.replacement,f.authority,f.prior_version;
END $$;

DO $$ DECLARE fn text;
BEGIN
    EXECUTE format('GRANT SELECT,UPDATE(digest,code,phase,expires_at),DELETE ON account_connection_flows TO %I',current_setting('foxwarm.accounts_role'));
    FOREACH fn IN ARRAY ARRAY['foxwarm_connection_admin','foxwarm_begin_connection','foxwarm_claim_connection'] LOOP
        EXECUTE format('ALTER FUNCTION %I SET search_path TO pg_catalog,%I,pg_temp',fn,current_schema());
        EXECUTE format('REVOKE ALL ON FUNCTION %I FROM PUBLIC',fn);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I TO %I',fn,current_setting('foxwarm.app_role'));
    END LOOP;
END $$;

-- The deferred reference allows an atomic reseal and prevents an older rotator
-- from replacing the key without also rewrapping the new encrypted records.
CREATE TABLE tenant_connections (
    tenant_id integer NOT NULL,
    id uuid NOT NULL,
    provider text COLLATE "C" NOT NULL,
    key_id text COLLATE "C" NOT NULL,
    data bytea NOT NULL,
    pending_until timestamptz,
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,key_id) REFERENCES tenant_keys DEFERRABLE INITIALLY DEFERRED
);
SELECT foxwarm_tenant_table('tenant_connections','SELECT, INSERT, UPDATE, DELETE');

-- The operator needs to choose a compatible rotator without reading grants.
CREATE FUNCTION foxwarm_has_connections(space integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM set_config('foxwarm.tenant',space::text,true);
    RETURN EXISTS(SELECT 1 FROM tenant_connections WHERE tenant_id=space);
END $$;
REVOKE ALL ON FUNCTION foxwarm_has_connections FROM PUBLIC;
DO $$ BEGIN
    EXECUTE format('ALTER FUNCTION foxwarm_has_connections SET search_path TO pg_catalog,%I,pg_temp',current_schema());
    EXECUTE format('GRANT EXECUTE ON FUNCTION foxwarm_has_connections TO %I',current_setting('foxwarm.operator_role'));
END $$;
