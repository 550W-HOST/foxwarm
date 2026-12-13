-- reader-floor: 1
-- Account authority is separate from tenant state. A replica can only operate on
-- memberships through functions scoped to the current tenant and lease.
CREATE TABLE accounts (
    account_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    display_name text COLLATE "C" NOT NULL,
    avatar_url text COLLATE "C",
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE account_identities (
    provider text COLLATE "C" NOT NULL CHECK (provider IN ('github','google')),
    subject text COLLATE "C" NOT NULL,
    account_id uuid NOT NULL REFERENCES accounts,
    handle text COLLATE "C" NOT NULL,
    email_verified boolean NOT NULL,
    PRIMARY KEY (provider,subject),
    UNIQUE (account_id,provider)
);
CREATE TABLE account_oauth_flows (
    digest bytea PRIMARY KEY,
    provider text COLLATE "C" NOT NULL,
    destination text COLLATE "C" NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes'
);
CREATE INDEX ON account_oauth_flows(expires_at);
CREATE TABLE account_sessions (
    digest bytea PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES accounts,
    expires_at timestamptz NOT NULL DEFAULT now() + interval '30 days'
);
CREATE INDEX ON account_sessions(expires_at);
CREATE TABLE account_applications (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL REFERENCES accounts,
    slug text COLLATE "C" NOT NULL,
    note text COLLATE "C" NOT NULL DEFAULT '',
    state text COLLATE "C" NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected')),
    created_at timestamptz NOT NULL DEFAULT now(),
    decided_at timestamptz,
    tenant_id integer REFERENCES tenants ON DELETE SET NULL
);
CREATE UNIQUE INDEX ON account_applications(account_id) WHERE state='pending';
CREATE INDEX ON account_applications(account_id,created_at DESC);
CREATE TABLE tenant_members (
    tenant_id integer NOT NULL REFERENCES tenants ON DELETE CASCADE,
    account_id uuid NOT NULL REFERENCES accounts,
    role text COLLATE "C" NOT NULL DEFAULT 'admin' CHECK (role='admin'),
    added_at timestamptz NOT NULL DEFAULT now(),
    added_by uuid REFERENCES accounts,
    PRIMARY KEY (tenant_id,account_id)
);
CREATE INDEX ON tenant_members(account_id);
-- The caller already holds the lease. Do not lock the parent tenant after it.
CREATE TABLE tenant_member_invites (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id integer NOT NULL REFERENCES tenant_leases ON DELETE CASCADE,
    provider text COLLATE "C" NOT NULL CHECK (provider IN ('github','google')),
    value text COLLATE "C" NOT NULL,
    role text COLLATE "C" NOT NULL DEFAULT 'admin' CHECK (role='admin'),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
    created_by uuid REFERENCES accounts,
    UNIQUE (tenant_id,provider,value)
);
CREATE INDEX ON tenant_member_invites(provider,value);
CREATE INDEX ON tenant_member_invites(expires_at);
CREATE TABLE account_signin_grants (
    digest bytea PRIMARY KEY,
    tenant_id integer NOT NULL,
    account_id uuid NOT NULL,
    hostname text COLLATE "C" NOT NULL,
    return_path text COLLATE "C" NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT now() + interval '60 seconds',
    FOREIGN KEY (tenant_id,account_id) REFERENCES tenant_members ON DELETE CASCADE
);
CREATE INDEX ON account_signin_grants(expires_at);
CREATE INDEX ON account_signin_grants(tenant_id,account_id);
CREATE TABLE tenant_login_tokens (
    tenant_id integer NOT NULL,
    digest bytea NOT NULL,
    account_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,digest)
);
SELECT foxwarm_tenant_table('tenant_login_tokens','SELECT, INSERT, UPDATE, DELETE');
CREATE INDEX ON tenant_login_tokens(tenant_id,account_id);

CREATE FUNCTION foxwarm_account_info(id uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT jsonb_build_object('id',a.account_id,'displayName',a.display_name,'avatarUrl',a.avatar_url,
        'identities',(SELECT jsonb_agg(jsonb_build_object('provider',i.provider,'value',i.handle,
            'emailVerified',i.email_verified) ORDER BY i.provider) FROM account_identities i WHERE i.account_id=id))
    FROM accounts a WHERE a.account_id=id
$$;

-- Only a fresh provider login can claim invitations; sign-in with an existing
-- account cookie cannot establish ownership of a mutable login or email address.
CREATE FUNCTION foxwarm_accept_invites(id uuid, source text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    WITH claimed AS (
        DELETE FROM tenant_member_invites v USING account_identities i
        WHERE i.account_id=$1 AND i.provider=source AND i.provider=v.provider
          AND (i.provider='github' OR i.email_verified) AND lower(i.handle)=v.value
          AND v.expires_at>clock_timestamp()
        RETURNING v.tenant_id,v.role,v.created_by
    ) INSERT INTO tenant_members(tenant_id,account_id,role,added_by)
        SELECT tenant_id,$1,role,created_by FROM claimed ORDER BY tenant_id ON CONFLICT DO NOTHING;
END $$;

CREATE FUNCTION foxwarm_redeem_signin(code bytea, host text)
RETURNS TABLE(digest bytea,account_id uuid,return_path text) LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer;
BEGIN
    PERFORM foxwarm_require_lease();
    -- Keep membership until the login token insert commits. Removal takes the
    -- same rows first, then revokes all grants and tokens in one transaction.
    PERFORM 1 FROM tenant_members m JOIN account_signin_grants g USING(tenant_id,account_id)
        WHERE m.tenant_id=t AND g.digest=code AND g.hostname=host FOR KEY SHARE OF m;
    IF NOT FOUND THEN RETURN; END IF;
    RETURN QUERY DELETE FROM account_signin_grants g
        WHERE g.digest=code AND g.tenant_id=t AND g.hostname=host AND g.expires_at>clock_timestamp()
          AND EXISTS (SELECT FROM tenant_hostnames h WHERE h.tenant_id=t AND h.hostname=host)
        RETURNING g.digest,g.account_id,g.return_path;
END $$;

CREATE FUNCTION foxwarm_member_role(id uuid) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM foxwarm_require_lease();
    RETURN (SELECT role FROM tenant_members WHERE tenant_id=current_setting('foxwarm.tenant')::integer AND account_id=id);
END $$;

CREATE FUNCTION foxwarm_members() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer;
BEGIN
    PERFORM foxwarm_require_lease();
    RETURN jsonb_build_object(
        'members',coalesce((SELECT jsonb_agg(jsonb_build_object('account',foxwarm_account_info(m.account_id),
            'role',m.role,'addedAt',m.added_at,'addedBy',m.added_by) ORDER BY m.added_at)
            FROM tenant_members m WHERE m.tenant_id=t),'[]'),
        'invites',coalesce((SELECT jsonb_agg(jsonb_build_object('id',v.id,'provider',v.provider,'value',v.value,
            'role',v.role,'createdAt',v.created_at,'expiresAt',v.expires_at,'createdBy',v.created_by) ORDER BY v.created_at)
            FROM tenant_member_invites v WHERE v.tenant_id=t AND v.expires_at>now()),'[]'));
END $$;

CREATE FUNCTION foxwarm_invite_member(source text, handle text, actor uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer; result uuid;
BEGIN
    PERFORM foxwarm_require_lease();
    IF actor IS NOT NULL THEN
        PERFORM 1 FROM tenant_members WHERE tenant_id=t AND account_id=actor FOR KEY SHARE;
        IF NOT FOUND THEN RETURN NULL; END IF;
    END IF;
    DELETE FROM tenant_member_invites WHERE tenant_id=t AND expires_at<=now();
    INSERT INTO tenant_member_invites(tenant_id,provider,value,created_by)
        VALUES(t,source,handle,actor) RETURNING id INTO result;
    RETURN result;
END $$;

CREATE FUNCTION foxwarm_cancel_invite(target uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM foxwarm_require_lease();
    DELETE FROM tenant_member_invites WHERE tenant_id=current_setting('foxwarm.tenant')::integer AND id=target;
    RETURN FOUND;
END $$;

CREATE FUNCTION foxwarm_remove_member(target uuid) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE t integer := current_setting('foxwarm.tenant')::integer;
BEGIN
    PERFORM foxwarm_require_lease();
    PERFORM 1 FROM tenant_members WHERE tenant_id=t ORDER BY account_id FOR UPDATE;
    IF NOT EXISTS (SELECT FROM tenant_members WHERE tenant_id=t AND account_id=target) THEN RETURN 'missing'; END IF;
    IF NOT EXISTS (SELECT FROM tenant_members WHERE tenant_id=t AND account_id<>target) THEN RETURN 'last'; END IF;
    DELETE FROM tenant_member_invites v WHERE v.tenant_id=t AND (v.created_by=target OR EXISTS (
        SELECT FROM account_identities i WHERE i.account_id=target AND i.provider=v.provider AND lower(i.handle)=v.value));
    DELETE FROM tenant_members WHERE tenant_id=t AND account_id=target;
    DELETE FROM tenant_login_tokens WHERE tenant_id=t AND account_id=target;
    RETURN 'removed';
END $$;

DO $$
DECLARE app text := current_setting('foxwarm.app_role'); op text := current_setting('foxwarm.operator_role');
    service text := current_setting('foxwarm.accounts_role'); fn text;
BEGIN
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I',current_schema(),service);
    EXECUTE format('GRANT SELECT ON schema_migrations,tenant_hostnames,tenant_members TO %I',service);
    EXECUTE format('GRANT SELECT(accounts_role) ON schema_info TO %I',service);
    EXECUTE format('GRANT SELECT(tenant_id,name,state) ON tenants TO %I',service);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON accounts,account_identities TO %I',service);
    EXECUTE format('GRANT SELECT,INSERT,DELETE ON account_sessions,account_oauth_flows,account_signin_grants TO %I',service);
    EXECUTE format('GRANT SELECT,INSERT(account_id,slug,note) ON account_applications TO %I',service);
    EXECUTE format('GRANT SELECT,DELETE ON tenant_member_invites TO %I',service);
    EXECUTE format('GRANT SELECT ON accounts,account_identities,account_applications TO %I',op);
    EXECUTE format('GRANT UPDATE(state,decided_at,tenant_id) ON account_applications TO %I',op);
    EXECUTE format('GRANT INSERT ON tenant_members TO %I',op);
    FOREACH fn IN ARRAY ARRAY['foxwarm_account_info','foxwarm_accept_invites','foxwarm_redeem_signin',
        'foxwarm_member_role','foxwarm_members','foxwarm_invite_member','foxwarm_cancel_invite','foxwarm_remove_member'] LOOP
        EXECUTE format('ALTER FUNCTION %I SET search_path TO pg_catalog,%I,pg_temp',fn,current_schema());
        EXECUTE format('REVOKE ALL ON FUNCTION %I FROM PUBLIC',fn);
        IF fn='foxwarm_account_info' THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %I TO %I,%I',fn,service,op);
        ELSE
            EXECUTE format('GRANT EXECUTE ON FUNCTION %I TO %I',fn,CASE WHEN fn='foxwarm_accept_invites' THEN service ELSE app END);
        END IF;
    END LOOP;
END $$;
