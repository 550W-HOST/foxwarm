-- reader-floor: 1
CREATE TABLE tenant_platform_spend (
    tenant_id integer PRIMARY KEY REFERENCES tenants(tenant_id) ON DELETE CASCADE,
    period_start timestamptz NOT NULL,
    spent_usd numeric NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
    last_batch uuid,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Create the row alongside the tenant so fenced runtime writes only update it, never
-- needing the parent tenant lock for a foreign-key check while holding the lease.
DO $$
DECLARE installation text := current_schema();
BEGIN
    EXECUTE format($ddl$
        CREATE FUNCTION %1$I.foxwarm_init_platform_spend() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I,pg_temp AS $body$
        BEGIN
            INSERT INTO %1$I.tenant_platform_spend(tenant_id,period_start) VALUES(NEW.tenant_id,NEW.created_at);
            RETURN NEW;
        END $body$
    $ddl$,installation);
    EXECUTE format($ddl$
        CREATE FUNCTION %1$I.foxwarm_platform_spend() RETURNS TABLE(period_start timestamptz,spent_usd numeric)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,%1$I,pg_temp AS $body$
            SELECT s.period_start,s.spent_usd FROM %1$I.tenant_platform_spend s
            WHERE tenant_id=current_setting('foxwarm.tenant')::integer
        $body$
    $ddl$,installation);
    EXECUTE format($ddl$
        CREATE FUNCTION %1$I.foxwarm_add_platform_spend(period timestamptz, amount numeric, batch uuid) RETURNS void
        LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I,pg_temp AS $body$
        BEGIN
            PERFORM %1$I.foxwarm_require_lease();
            IF period IS NULL OR amount IS NULL OR amount < 0 OR amount IN ('NaN','Infinity') OR batch IS NULL THEN
                RAISE EXCEPTION 'Invalid platform spend';
            END IF;
            UPDATE %1$I.tenant_platform_spend SET period_start=period,
                spent_usd=CASE WHEN period=period_start THEN spent_usd+amount ELSE amount END,
                last_batch=batch,updated_at=clock_timestamp()
            WHERE tenant_id=current_setting('foxwarm.tenant')::integer AND period>=period_start
                AND last_batch IS DISTINCT FROM batch;
        END $body$
    $ddl$,installation);
END $$;
CREATE TRIGGER foxwarm_init_platform_spend AFTER INSERT ON tenants
    FOR EACH ROW EXECUTE FUNCTION foxwarm_init_platform_spend();
INSERT INTO tenant_platform_spend(tenant_id,period_start) SELECT tenant_id,created_at FROM tenants;
REVOKE ALL ON FUNCTION foxwarm_init_platform_spend(),foxwarm_platform_spend(),foxwarm_add_platform_spend(timestamptz,numeric,uuid) FROM PUBLIC;
DO $$ BEGIN
    EXECUTE format('GRANT EXECUTE ON FUNCTION foxwarm_platform_spend(),foxwarm_add_platform_spend(timestamptz,numeric,uuid) TO %I',current_setting('foxwarm.app_role'));
    EXECUTE format('GRANT SELECT ON tenant_platform_spend TO %I',current_setting('foxwarm.operator_role'));
END $$;
