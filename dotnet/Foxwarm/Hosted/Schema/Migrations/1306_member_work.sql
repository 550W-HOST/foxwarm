-- reader-floor: 1
-- Older replicas refuse to admit a member. The opaque scope key still follows the
-- invitation when it is claimed; only the tenant owner provisions an assistant.
ALTER TABLE tenant_members DROP CONSTRAINT tenant_members_role_check,
    ADD CHECK (role IN ('admin','member','guest'));
ALTER TABLE tenant_member_invites DROP CONSTRAINT tenant_member_invites_role_check,
    ADD CHECK (role IN ('admin','member','guest'));
ALTER TABLE tenant_member_scopes
    ADD COLUMN agents text[] COLLATE "C" NOT NULL DEFAULT '{}',
    ADD COLUMN provision boolean NOT NULL DEFAULT false,
    ADD COLUMN personal_agent text COLLATE "C",
    ADD COLUMN provision_error text COLLATE "C";
CREATE TABLE tenant_member_settings (
    tenant_id integer PRIMARY KEY,
    template text COLLATE "C" NOT NULL
);
SELECT foxwarm_tenant_table('tenant_member_settings','SELECT, INSERT, UPDATE, DELETE');

CREATE FUNCTION foxwarm_work_access(target uuid)
RETURNS TABLE(role text, sessions text[], display_name text, avatar_url text, agents text[], scope_id uuid, pending boolean, personal_agent text)
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM foxwarm_require_lease();
    RETURN QUERY SELECT m.role,s.sessions,a.display_name,a.avatar_url,s.agents,m.scope_id,
        m.role='member' AND s.provision AND s.personal_agent IS NULL AND s.provision_error IS NULL, s.personal_agent
        FROM tenant_members m JOIN accounts a USING(account_id)
        LEFT JOIN tenant_member_scopes s ON s.tenant_id=m.tenant_id AND s.scope_id=m.scope_id
        WHERE m.tenant_id=current_setting('foxwarm.tenant')::integer AND m.account_id=target;
END $$;

CREATE OR REPLACE FUNCTION foxwarm_members() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer;
BEGIN
    PERFORM foxwarm_require_lease();
    RETURN jsonb_build_object(
        'personalAssistantTemplate',(SELECT template FROM tenant_member_settings WHERE tenant_id=t),
        'members',coalesce((SELECT jsonb_agg(jsonb_build_object('account',foxwarm_account_info(m.account_id),
            'role',m.role,'sessions',coalesce(s.sessions,'{}'),'agents',coalesce(s.agents,'{}'),
            'personalAssistant',coalesce(s.provision,false),'personalAgent',s.personal_agent,'provisionError',s.provision_error,
            'addedAt',m.added_at,'addedBy',m.added_by) ORDER BY m.added_at)
            FROM tenant_members m LEFT JOIN tenant_member_scopes s USING(tenant_id,scope_id) WHERE m.tenant_id=t),'[]'),
        'invites',coalesce((SELECT jsonb_agg(jsonb_build_object('id',v.id,'provider',v.provider,'value',v.value,
            'role',v.role,'sessions',coalesce(s.sessions,'{}'),'agents',coalesce(s.agents,'{}'),
            'personalAssistant',coalesce(s.provision,false),'createdAt',v.created_at,'expiresAt',v.expires_at,'createdBy',v.created_by) ORDER BY v.created_at)
            FROM tenant_member_invites v LEFT JOIN tenant_member_scopes s ON s.tenant_id=v.tenant_id AND s.scope_id=v.id
            WHERE v.tenant_id=t AND v.expires_at>now()),'[]'));
END $$;

CREATE FUNCTION foxwarm_edit_access(target uuid, requested text, bindings text[], actor uuid, add_session text,
    work text[], assistant boolean, add_agent text, remove_agent text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer; previous tenant_members%ROWTYPE;
    scope uuid; old tenant_member_scopes%ROWTYPE;
BEGIN
    PERFORM foxwarm_require_lease();
    PERFORM 1 FROM tenant_members WHERE tenant_id=t ORDER BY account_id FOR UPDATE;
    IF actor IS NOT NULL AND NOT EXISTS (SELECT FROM tenant_members WHERE tenant_id=t AND account_id=actor AND role='admin') THEN
        RETURN 'denied';
    END IF;
    SELECT * INTO previous FROM tenant_members WHERE tenant_id=t AND account_id=target;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    SELECT * INTO old FROM tenant_member_scopes WHERE tenant_id=t AND scope_id=previous.scope_id FOR UPDATE;
    IF add_session IS NOT NULL OR add_agent IS NOT NULL OR remove_agent IS NOT NULL THEN
        IF previous.role='admin' THEN RETURN 'unchanged'; END IF;
        requested := previous.role;
        work := old.agents;
        bindings := old.sessions;
        IF add_session IS NOT NULL AND NOT add_session=ANY(bindings) THEN
            IF cardinality(bindings)>=256 THEN RETURN 'full'; END IF;
            bindings := array_append(bindings,add_session);
        ELSIF add_agent IS NOT NULL AND NOT add_agent=ANY(work) THEN
            IF cardinality(work)>=256 THEN RETURN 'full'; END IF;
            work := array_append(work,add_agent);
            requested := 'member';
        ELSIF remove_agent IS NOT NULL THEN
            work := array_remove(work,remove_agent);
        END IF;
    END IF;
    IF previous.role='admin' AND requested IS DISTINCT FROM 'admin'
       AND NOT EXISTS (SELECT FROM tenant_members WHERE tenant_id=t AND account_id<>target AND role='admin') THEN
        RETURN 'last';
    END IF;
    IF requested IS NULL THEN
        DELETE FROM tenant_member_invites v WHERE v.tenant_id=t AND (v.created_by=target OR EXISTS (
            SELECT FROM account_identities i WHERE i.account_id=target AND i.provider=v.provider AND lower(i.handle)=v.value));
        DELETE FROM tenant_members WHERE tenant_id=t AND account_id=target;
        DELETE FROM tenant_login_tokens WHERE tenant_id=t AND account_id=target;
    ELSE
        -- The provisioned Agent follows the membership, including a stale editor opened
        -- before first entry and a later promotion back from guest or administrator.
        assistant := requested='member' AND (old.personal_agent IS NOT NULL OR coalesce(assistant,old.provision,false));
        IF requested='member' AND old.personal_agent IS NOT NULL AND NOT old.personal_agent=ANY(work) THEN
            work := array_prepend(old.personal_agent,work);
        END IF;
        IF cardinality(work)>256 OR (assistant AND old.personal_agent IS NULL AND cardinality(work)=256) THEN
            RETURN 'full';
        END IF;
        IF requested=previous.role AND (requested='admin' OR
            (old.sessions=bindings AND old.agents=work AND old.provision=assistant)) THEN RETURN 'unchanged'; END IF;
        IF requested<>'admin' OR old.personal_agent IS NOT NULL THEN
            scope := coalesce(previous.scope_id,gen_random_uuid());
            INSERT INTO tenant_member_scopes(tenant_id,scope_id,sessions,agents,provision)
                VALUES(t,scope,bindings,work,assistant)
                ON CONFLICT (tenant_id,scope_id) DO UPDATE SET sessions=excluded.sessions,agents=excluded.agents,
                    provision=excluded.provision,provision_error=CASE WHEN assistant THEN old.provision_error END;
        END IF;
        UPDATE tenant_members SET role=requested,scope_id=scope WHERE tenant_id=t AND account_id=target;
    END IF;
    PERFORM foxwarm_prune_member_scopes();
    RETURN CASE WHEN requested IS NULL THEN 'removed' ELSE 'changed' END;
END $$;

CREATE OR REPLACE FUNCTION foxwarm_change_member(target uuid, requested text, bindings text[], actor uuid, add_session text DEFAULT NULL)
RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
    SELECT foxwarm_edit_access(target,requested,bindings,actor,add_session,'{}',NULL,NULL,NULL)
$$;

DO $$
DECLARE app text := current_setting('foxwarm.app_role'); fn text;
BEGIN
    FOREACH fn IN ARRAY ARRAY['foxwarm_work_access','foxwarm_edit_access','foxwarm_members','foxwarm_change_member'] LOOP
        EXECUTE format('ALTER FUNCTION %I SET search_path TO pg_catalog,%I,pg_temp',fn,current_schema());
        EXECUTE format('REVOKE ALL ON FUNCTION %I FROM PUBLIC',fn);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I TO %I',fn,app);
    END LOOP;
END $$;
