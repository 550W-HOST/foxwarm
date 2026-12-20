-- reader-floor: 1
-- Provision the initial WebUI choice with the wrapped key under the same bootstrap lease.
-- Existing tenants keep their current settings. Old readers ignore the choice.
CREATE OR REPLACE FUNCTION foxwarm_provision_key(id integer, key text, kek text, iv bytea, ciphertext bytea) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE settings text := '{"modeChoice":"pending","sendKeyDefault":"enter"}';
BEGIN
    PERFORM foxwarm_maintenance_lease(id,1,true);
    INSERT INTO tenant_keys(key_id,kek_id,nonce,wrapped) VALUES(key,kek,iv,ciphertext);
    INSERT INTO config_documents(name,text,sha256) VALUES('webui',settings,sha256(convert_to(settings,'UTF8')));
    PERFORM foxwarm_maintenance_lease(id,1,false);
END $$;
DO $$ BEGIN
    EXECUTE format('ALTER FUNCTION foxwarm_provision_key SET search_path TO pg_catalog,%I,pg_temp',current_schema());
END $$;