-- reader-floor: 1
-- Older replicas admit admin only. An invite's opaque key follows the claim;
-- the accounts service never has to enter a tenant transaction to copy scopes.
ALTER TABLE tenant_members DROP CONSTRAINT tenant_members_role_check,
    ADD CHECK (role IN ('admin','guest')), ADD COLUMN scope_id uuid;
ALTER TABLE tenant_member_invites DROP CONSTRAINT tenant_member_invites_role_check,
    ADD CHECK (role IN ('admin','guest'));
CREATE TABLE tenant_member_scopes (
    tenant_id integer NOT NULL,
    scope_id uuid NOT NULL,
    sessions text[] COLLATE "C" NOT NULL,
    PRIMARY KEY (tenant_id,scope_id)
);
SELECT foxwarm_tenant_table('tenant_member_scopes','SELECT, INSERT, UPDATE, DELETE');

CREATE OR REPLACE FUNCTION foxwarm_accept_invites(id uuid, source text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    WITH claimed AS (
        DELETE FROM tenant_member_invites v USING account_identities i
        WHERE i.account_id=$1 AND i.provider=source AND i.provider=v.provider
          AND (i.provider='github' OR i.email_verified) AND lower(i.handle)=v.value
          AND v.expires_at>clock_timestamp()
        RETURNING v.tenant_id,v.role,v.created_by,v.id
    ) INSERT INTO tenant_members(tenant_id,account_id,role,added_by,scope_id)
        SELECT tenant_id,$1,role,created_by,claimed.id FROM claimed ORDER BY tenant_id ON CONFLICT DO NOTHING;
END $$;

-- An invitation can also expire or be claimed by an existing member. Reclaim
-- its tenant-side data on the next edit. A claim moves the key atomically.
CREATE FUNCTION foxwarm_prune_member_scopes() RETURNS void LANGUAGE sql AS $$
    DELETE FROM tenant_member_scopes s WHERE s.tenant_id=current_setting('foxwarm.tenant')::integer
        AND NOT EXISTS (SELECT FROM tenant_member_invites v WHERE v.tenant_id=s.tenant_id AND v.id=s.scope_id)
        AND NOT EXISTS (SELECT FROM tenant_members m WHERE m.tenant_id=s.tenant_id AND m.scope_id=s.scope_id)
$$;

CREATE FUNCTION foxwarm_member_access(target uuid)
RETURNS TABLE(role text, sessions text[], display_name text, avatar_url text) LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM foxwarm_require_lease();
    RETURN QUERY SELECT m.role,s.sessions,a.display_name,a.avatar_url
        FROM tenant_members m JOIN accounts a USING(account_id)
        LEFT JOIN tenant_member_scopes s USING(tenant_id,scope_id)
        WHERE m.tenant_id=current_setting('foxwarm.tenant')::integer AND m.account_id=target;
END $$;

CREATE OR REPLACE FUNCTION foxwarm_members() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer;
BEGIN
    PERFORM foxwarm_require_lease();
    RETURN jsonb_build_object(
        'members',coalesce((SELECT jsonb_agg(jsonb_build_object('account',foxwarm_account_info(m.account_id),
            'role',m.role,'sessions',coalesce(s.sessions,'{}'),'addedAt',m.added_at,'addedBy',m.added_by) ORDER BY m.added_at)
            FROM tenant_members m LEFT JOIN tenant_member_scopes s USING(tenant_id,scope_id) WHERE m.tenant_id=t),'[]'),
        'invites',coalesce((SELECT jsonb_agg(jsonb_build_object('id',v.id,'provider',v.provider,'value',v.value,
            'role',v.role,'sessions',coalesce(s.sessions,'{}'),'createdAt',v.created_at,'expiresAt',v.expires_at,'createdBy',v.created_by) ORDER BY v.created_at)
            FROM tenant_member_invites v LEFT JOIN tenant_member_scopes s ON s.tenant_id=v.tenant_id AND s.scope_id=v.id
            WHERE v.tenant_id=t AND v.expires_at>now()),'[]'));
END $$;

CREATE FUNCTION foxwarm_invite_with_access(source text, handle text, actor uuid, requested text, bindings text[])
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer; result uuid;
BEGIN
    PERFORM foxwarm_require_lease();
    IF actor IS NOT NULL THEN
        PERFORM 1 FROM tenant_members WHERE tenant_id=t AND account_id=actor AND role='admin' FOR KEY SHARE;
        IF NOT FOUND THEN RETURN NULL; END IF;
    END IF;
    IF EXISTS (SELECT FROM tenant_members m JOIN account_identities i USING(account_id)
            WHERE m.tenant_id=t AND i.provider=$1 AND lower(i.handle)=$2 AND (i.provider='github' OR i.email_verified)) THEN
        RAISE EXCEPTION 'account already belongs to this tenant' USING ERRCODE='FW014';
    END IF;
    DELETE FROM tenant_member_invites WHERE tenant_id=t AND expires_at<=now();
    PERFORM foxwarm_prune_member_scopes();
    INSERT INTO tenant_member_invites(tenant_id,provider,value,created_by,role)
        VALUES(t,source,handle,actor,requested) RETURNING id INTO result;
    IF requested='guest' THEN
        INSERT INTO tenant_member_scopes(tenant_id,scope_id,sessions) VALUES(t,result,bindings);
    END IF;
    RETURN result;
END $$;

CREATE OR REPLACE FUNCTION foxwarm_invite_member(source text, handle text, actor uuid) RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $$
    SELECT foxwarm_invite_with_access(source,handle,actor,'admin','{}')
$$;

CREATE OR REPLACE FUNCTION foxwarm_cancel_invite(target uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM foxwarm_require_lease();
    DELETE FROM tenant_member_invites WHERE tenant_id=current_setting('foxwarm.tenant')::integer AND id=target;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM foxwarm_prune_member_scopes();
    RETURN true;
END $$;

-- Both removal and edits lock the same ordered set, including against grant
-- redemption. Only removal revokes credentials; the next request reads the new role.
CREATE FUNCTION foxwarm_change_member(target uuid, requested text, bindings text[], actor uuid, add_session text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer; previous tenant_members%ROWTYPE; scope uuid;
BEGIN
    PERFORM foxwarm_require_lease();
    PERFORM 1 FROM tenant_members WHERE tenant_id=t ORDER BY account_id FOR UPDATE;
    IF actor IS NOT NULL AND NOT EXISTS (SELECT FROM tenant_members WHERE tenant_id=t AND account_id=actor AND role='admin') THEN
        RETURN 'denied';
    END IF;
    SELECT * INTO previous FROM tenant_members WHERE tenant_id=t AND account_id=target;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    -- A share dialog may have been open while another administrator removed a
    -- binding. Append to the current list without restoring the old one.
    IF add_session IS NOT NULL THEN
        IF previous.role='admin' THEN RETURN 'unchanged'; END IF;
        SELECT sessions INTO bindings FROM tenant_member_scopes WHERE tenant_id=t AND scope_id=previous.scope_id;
        IF add_session=ANY(bindings) THEN RETURN 'unchanged'; END IF;
        IF cardinality(bindings)>=256 THEN RETURN 'full'; END IF;
        bindings := array_append(bindings,add_session);
        requested := previous.role;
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
        IF requested=previous.role AND (requested='admin' OR EXISTS (
            SELECT FROM tenant_member_scopes WHERE tenant_id=t AND scope_id=previous.scope_id AND sessions=bindings)) THEN
            RETURN 'unchanged';
        END IF;
        IF requested='guest' THEN
            scope := coalesce(previous.scope_id,gen_random_uuid());
            INSERT INTO tenant_member_scopes(tenant_id,scope_id,sessions) VALUES(t,scope,bindings)
                ON CONFLICT (tenant_id,scope_id) DO UPDATE SET sessions=excluded.sessions;
        END IF;
        UPDATE tenant_members SET role=requested,scope_id=scope WHERE tenant_id=t AND account_id=target;
    END IF;
    PERFORM foxwarm_prune_member_scopes();
    RETURN CASE WHEN requested IS NULL THEN 'removed' ELSE 'changed' END;
END $$;

CREATE OR REPLACE FUNCTION foxwarm_remove_member(target uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
    SELECT foxwarm_change_member(target,NULL,NULL,NULL)
$$;

DO $$
DECLARE app text := current_setting('foxwarm.app_role'); fn text;
BEGIN
    FOREACH fn IN ARRAY ARRAY['foxwarm_accept_invites','foxwarm_prune_member_scopes','foxwarm_member_access',
        'foxwarm_members','foxwarm_invite_with_access','foxwarm_invite_member','foxwarm_cancel_invite',
        'foxwarm_change_member','foxwarm_remove_member'] LOOP
        EXECUTE format('ALTER FUNCTION %I SET search_path TO pg_catalog,%I,pg_temp',fn,current_schema());
        EXECUTE format('REVOKE ALL ON FUNCTION %I FROM PUBLIC',fn);
        IF fn IN ('foxwarm_member_access','foxwarm_invite_with_access','foxwarm_change_member') THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %I TO %I',fn,app);
        END IF;
    END LOOP;
END $$;
