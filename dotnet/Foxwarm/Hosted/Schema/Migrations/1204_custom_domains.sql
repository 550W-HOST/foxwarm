-- reader-floor: 1202
-- Pending challenges must be invisible to existing replica hostname directories.
CREATE TABLE operator_domain_challenges (
    hostname text COLLATE "C" PRIMARY KEY,
    tenant_id integer NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    txt_value text COLLATE "C" NOT NULL
);
CREATE INDEX operator_domain_challenges_tenant ON operator_domain_challenges(tenant_id);
CREATE INDEX tenant_hostnames_custom_tenant ON tenant_hostnames(tenant_id) WHERE kind='custom';
DO $$ BEGIN
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON operator_domain_challenges TO %I',current_setting('foxwarm.operator_role'));
END $$;
