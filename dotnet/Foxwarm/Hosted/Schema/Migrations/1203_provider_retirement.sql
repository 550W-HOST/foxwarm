-- reader-floor: 1202
-- Separate from grants: revocation and deployment changes do not dispose a backing store.
-- A tenant cannot be finalized while any registered namespace remains unconfirmed.
CREATE TABLE operator_provider_namespaces (
    -- Registration already holds this lease. Referencing tenants here would reverse
    -- the tenant-then-lease order used by rotation, suspension and finalization.
    tenant_id integer NOT NULL REFERENCES tenant_leases(tenant_id),
    provider_id text COLLATE "C" NOT NULL,
    resource_namespace text COLLATE "C" NOT NULL,
    last_problem text COLLATE "C",
    retry_after timestamptz,
    PRIMARY KEY (tenant_id,provider_id,resource_namespace)
);

CREATE FUNCTION foxwarm_register_provider_namespace(provider text, destination text) RETURNS void
LANGUAGE plpgsql STRICT SECURITY DEFINER AS $$
BEGIN
    PERFORM foxwarm_require_lease();
    INSERT INTO operator_provider_namespaces(tenant_id,provider_id,resource_namespace)
        VALUES(current_setting('foxwarm.tenant')::integer,provider,destination) ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION foxwarm_register_provider_namespace FROM PUBLIC;
DO $$
BEGIN
    EXECUTE format('ALTER FUNCTION foxwarm_register_provider_namespace SET search_path TO pg_catalog,%I,pg_temp',current_schema());
    EXECUTE format('GRANT EXECUTE ON FUNCTION foxwarm_register_provider_namespace TO %I',current_setting('foxwarm.app_role'));
    EXECUTE format('GRANT SELECT,DELETE,UPDATE(last_problem,retry_after) ON operator_provider_namespaces TO %I',current_setting('foxwarm.operator_role'));
END $$;