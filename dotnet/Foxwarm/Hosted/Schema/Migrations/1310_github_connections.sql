-- reader-floor: 1
-- Keep the original Cloudflare functions available to earlier replicas.
CREATE FUNCTION foxwarm_begin_provider_connection(actor uuid, host text, ticket bytea, config text, pkce text, login bytea, prior uuid, version uuid, service text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer;
BEGIN
    IF service NOT IN ('cloudflare','github') THEN RAISE EXCEPTION 'unknown provider'; END IF;
    INSERT INTO account_connection_flows(digest,tenant_id,account_id,authority,hostname,provider,registration,challenge,login_digest,replacement,prior_version)
        VALUES (ticket,t,actor,foxwarm_connection_admin(actor),host,service,config,pkce,login,prior,version);
END $$;

CREATE FUNCTION foxwarm_claim_provider_connection(actor uuid, host text, ticket bytea, config text, pkce text, login bytea, service text)
RETURNS TABLE(code text, replacement uuid, authority uuid, prior_version uuid) LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer;
    current_authority uuid := foxwarm_connection_admin(actor);
BEGIN
    RETURN QUERY DELETE FROM account_connection_flows f WHERE f.digest=ticket AND f.phase='return'
        AND f.tenant_id=t AND f.account_id=actor AND f.authority=current_authority
        AND f.hostname=host AND f.provider=service AND f.registration=config
        AND f.challenge=pkce AND f.login_digest=login AND f.expires_at>clock_timestamp()
        AND EXISTS (SELECT FROM tenant_hostnames h WHERE h.tenant_id=t AND h.hostname=host)
        RETURNING f.code,f.replacement,f.authority,f.prior_version;
END $$;

DO $$ DECLARE fn text;
BEGIN
    FOREACH fn IN ARRAY ARRAY['foxwarm_begin_provider_connection','foxwarm_claim_provider_connection'] LOOP
        EXECUTE format('ALTER FUNCTION %I SET search_path TO pg_catalog,%I,pg_temp',fn,current_schema());
        EXECUTE format('REVOKE ALL ON FUNCTION %I FROM PUBLIC',fn);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I TO %I',fn,current_setting('foxwarm.app_role'));
    END LOOP;
END $$;
