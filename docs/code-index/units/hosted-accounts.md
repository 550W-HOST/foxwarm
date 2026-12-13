# Unit: Hosted Cloud accounts

Files: `dotnet/Foxwarm/Hosted/Accounts/AccountSite.cs`, `dotnet/Foxwarm/Hosted/Accounts/AccountServer.cs`, `dotnet/Foxwarm/Hosted/Accounts/AccountOAuth.cs`, `dotnet/Foxwarm/Hosted/Accounts/AccountStore.cs`, `dotnet/Foxwarm/Hosted/Accounts/TenantAccounts.cs`, `dotnet/Foxwarm/Hosted/Operator/OperatorStore.Applications.cs`, `dotnet/Foxwarm/Hosted/Schema/Migrations/1302_accounts.sql`, `dotnet/Foxwarm.Tests/Hosted/AccountProcessTests.cs`, `dotnet/Foxwarm.Tests/Hosted/TenantAccountsTests.cs`, `dotnet/Foxwarm.Tests/Hosted/Fixtures/AccountOAuthProvider.cs`

Secondary files: `dotnet/Foxwarm/HttpServer.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUiAccess.cs`, `dotnet/Foxwarm/Hosted/Config/DeploymentConfiguration.cs`, `dotnet/Foxwarm/Hosted/Runtimes/TenantReplica.cs`, `dotnet/Foxwarm/Hosted/Operator/OperatorServer.cs`, `dotnet/Foxwarm/Hosted/Operator/OperatorCli.cs`

## D-cloud-accounts

**User decision (2026-12-13).** Visitors can sign in through GitHub or Google and apply for a space. An operator must approve before a tenant is created. Multiple accounts can belong to a tenant, all administrators; members manage invitations and removal in Setup. Token sign-in stays as a secondary entry. This is a hosted feature. File mode keeps instance and configured identity sign-in.

## D-browser-roles

**User decision (2026-12-13).** A browser principal resolves to a role. The direction is Administrator (full management), Member (work within assigned Agents; separate design pending) and Guest (today's [scoped WebUI identity](./dotnet-access-identities.md)). Roles gate direct WebUI and API operations. Actions performed by Agents remain subject to [tool authorization](./tool-authorization.md). This first implementation accepts only `admin` on memberships and invites. Configured scoped identities retain their existing browser routes and wire role. Account Guest support comes next.

## Process and configuration

`foxwarm accounts serve` is the account origin's own Kestrel process in a hosted build. It checks schema compatibility, the actual database role and that the apex is unassigned before serving. Supply its own `FOXWARM_DATABASE_URL` or `_FILE` and `FOXWARM_DEPLOYMENT_CONFIG`. The listener uses `bot.httpHost` and `accounts.port` behind HTTPS ingress preserving Host. No tenant KEK, platform keys, Provider configuration or operator credential is required. Example deployment fields:

```yaml
url: 'https://{slug}.example.test/base'
accounts:
  url: https://example.test
  port: 3100
  trustedProxies: ['192.0.2.0/24', '2001:db8:1::/64']
  github: {clientId: github-client, clientSecretFile: /run/secrets/github-client}
  google: {clientId: google-client, clientSecretFile: /run/secrets/google-client}
```

Only the account process reads the two absolute secret paths. Other processes can receive just `accounts.url`, the HTTPS apex of the deployment's tenant URL template. It must differ from the operator host and lie outside the preview namespace. The replica directory excludes the apex from both dispatch and cookie Origin authorization. Omit `accounts` to disable the entry and member routes.

## Account origin HTTP API

Paths here are relative to the apex root. Requests require the exact public Host and port (404 otherwise). Unsafe methods require the exact Origin (403 `invalid_origin`), including sign-out. Account errors use `{code,error}` with a stable machine code; unauthenticated requests to protected routes receive 401 `unauthorized`. JSON object bodies have a 16 KiB limit. Responses are `no-store`; redirects are HTTP 302 with `Referrer-Policy: no-referrer`. UUIDs are strings, timestamps include their UTC offset. An account is `{id,displayName,avatarUrl,identities:[{provider,value,emailVerified}]}`; `value` is the current GitHub login or Google email, and `avatarUrl` can be null. Identity keys are immutable `(provider,subject)` pairs, using GitHub's numeric user ID and Google's `sub`. No linking by name or email.

- `GET /signin?provider=github|google[&tenant=SLUG&host=HOST&return=PATH]` uses a matching account session or redirects to OAuth. Omit `host` for the primary; a custom hostname must currently belong to that tenant. Use `location.host` with the configured public port. Optional `return` is a URL-encoded path starting with exactly one slash, no control characters or backslashes, at most 2048 characters. 400: `invalid_provider`, `invalid_tenant`, `invalid_host`, `invalid_return`. A session whose current handle may match an invitation goes through OAuth again to verify the mutable identifier before claiming it.
- Register `GET /auth/github/callback` and `GET /auth/google/callback` at the apex. A 10-minute, one-use flow binds `state`, provider, destination and the Secure, HttpOnly, SameSite=Lax `__Host-foxwarm_oauth` cookie. Both providers use authorization code with PKCE S256. Only a direct confidential-client HTTPS token response can supply a Google ID token (OpenID Connect Core 3.1.3.7); check issuer, audience, authorized party when present, expiry and nonce. GitHub uses the authenticated `/user` profile. Provider tokens are discarded. Errors: 400 `invalid_state` or `authorization_denied`, 502 `provider_failed`. Success establishes a 30-day Secure, HttpOnly, SameSite=Lax `__Host-foxwarm_account` cookie at `/` and resumes the destination.
- Without a tenant, sign-in redirects to `/`. With a valid membership and target, it redirects to `https://HOST/<mount>/login.html#grant=CODE`; a missing membership or unmapped host redirects to `/?error=not_a_member`. No lease or active owner is required to list a space or obtain a grant. `GET /api/spaces/{slug}/enter[?return=PATH]` uses the current account session and the primary host with the same result.
- `GET /api/me` returns `{account,spaces:[{slug,state,role,url}],application}`. `url` is the primary tenant URL. `application` is null or the latest `{id,slug,note,state,createdAt,decidedAt}`; `decidedAt` is null while pending.
- `POST /api/applications {slug,note?}` returns 201 `{id,state:"pending"}`. Slugs must be available lowercase DNS labels. Note limit: 2000 characters. Invalid fields: 400 `invalid_slug`, `reserved_slug`, `invalid_note` or `invalid_request`; conflicts: 409 `slug_taken` or `application_pending`. A rejected applicant can apply again.
- `POST /api/signout` returns 204 and clears just the account-origin session. Tenant logins are independent.

Rate limits use fixed one-minute windows per listener. `accounts.trustedProxies` is an optional list of IPv4 or IPv6 CIDRs, empty by default. Restrict it to ingress proxies that append the address of their actual peer. Only a trusted TCP peer enables `X-Forwarded-For`: walk the chain from the right and use the first untrusted IP. A missing, entirely trusted or malformed chain with no such hop falls back to the peer. IPv4-mapped addresses use their IPv4 key; native IPv6 clients share a /64 bucket. Separate address and account tables evict the oldest inserted key at 65,536 entries each. Starts/space entries share 120 per IP, 30 per existing account; callbacks have 120 per IP and 30 per provider subject; applications have 30 per IP and 5 per account. Limit errors are 429 `rate_limited`. Database failures on the account origin return 503 `unavailable`.

## Operator review

Use the [operator bearer](./hosted-operator.md#process-and-authorization) under `/operator/v1`. `GET /applications[?state=pending|approved|rejected]` returns an array of application objects as above with `account` and nullable numeric `tenantId`, pending first then newest first. `POST /applications/{id}/approve` or `/reject` takes no body and returns `{id,slug,state,tenantId}`. Approval uses the same hosted provisioning and defaults as creation. Applicant membership and the decision commit in that transaction. The result discloses no setup token. Rejection records a decision only. Existing operator `{error}` responses: 400 malformed filter/ID or invalid slug, 404 unknown application, 409 already decided, unavailable slug/hostname or incompatible live replicas. A conflicting creation leaves the application pending. Remote CLI verbs: `applications list [STATE]`, `applications approve ID`, `applications reject ID`.

## Tenant HTTP API

Use the tenant's deployment-relative paths. These routes require hosted WebUI with `accounts.url`. The login document still owns the [browser cookie](./webui-login.md#d-login-cookie-ownership).

- Public `GET ./api/auth/methods` returns `{accountsUrl,tenant,providers:["github","google"]}`. The public URL has no trailing slash. When absent, use the normal token flow.
- Public `POST ./api/auth {grant}` consumes a single-use grant for this tenant and hostname within 60 seconds, rechecking membership and hostname binding. A 200 `no-store` response contains `{success:true,loginToken,return}`; `return` is the stored path or the empty string for the WebUI root. Use the returned path only on this origin. A refused grant receives 401 `invalid_grant`. The grant stays in the fragment until the login page removes it; no grant goes in an HTTP query. Token and setup exchange keep their existing bodies and responses.
- `GET ./api/auth/session` adds `accountId` to the normal administrator payload when authenticated by a login token (cookie or Bearer). `POST ./api/auth/signout` revokes that login and returns 204; instance credentials receive 204 without rotation. The frontend clears its own cookie and storage. Sign-out and removal fence live requests and sockets on the owner. Already issued independent resource capabilities retain their existing lifetimes.
- Administrator-only `GET ./api/setup/members` returns `{members:[{account,role,addedAt,addedBy}],invites:[{id,provider,value,role,createdAt,expiresAt,createdBy}]}`. Actor IDs are nullable for provisioning and instance administrators. `POST ./api/setup/members/invites {provider,value}` takes `github` and a login without `@`, or `google` and an email. It lowercases the match, returns 201 `{id}`, and expires in 7 days. Fresh OAuth consumes matching open invitations; Google requires `email_verified`. `DELETE ./api/setup/members/invites/{id}` cancels an invitation and `DELETE ./api/setup/members/{accountId}` removes a member; both return 204. Errors include 400 `invalid_invite`, `invalid_request` or `invalid_id`, 404 `invite_not_found` or `member_not_found`, 409 `already_invited` or `last_member`, and 429 `rate_limited` (20 invites per account or instance principal per minute per tenant generation). Existing authentication, cookie Origin and tenant admission errors also apply.

## Database boundaries

Migration `1302_accounts.sql` is additive (reader floor 1). Create a fourth distinct database role before migrating, including when sign-in is disabled; see [database bootstrap](./hosted-database.md#d-hosted-bootstrap). The migrator rejects a superuser, a role with `BYPASSRLS` or a role that can become the migration, replica or operator role. Enable accounts after upgrading the operator and replicas.

The accounts process is the identity provider for account-enabled tenants. Whoever controls it can sign in as any member and accept any open invitation, even though its database role cannot directly read tenant tables. Token-only tenants with no members or open invitations are unaffected.

- Cluster tables: `accounts`, `account_identities`, `account_oauth_flows`, `account_sessions`, `account_applications`, `tenant_members`, `tenant_member_invites`, `account_signin_grants`. The replica role has no direct access. The accounts process reads only the compatibility metadata, tenant IDs, names, states and hostname bindings outside this set. It can submit pending applications and accept matching invitations, with no rights to provision tenants, read operator credentials or access tenant records under RLS. The operator can review and decide applications and insert memberships, with no access to account cookies, OAuth flows or grants.
- Replica operations on this cluster state use schema-owner functions with a pinned search path and `foxwarm_require_lease()`. Invites reference the lease row the transaction already holds, preserving the tenant-before-lease lock order used by suspension and deletion. Tenant removal cascades membership, invitations and grants; the application keeps the decision and loses the tenant reference.
- `tenant_login_tokens` is a fenced, forced-RLS tenant table covered by the operator's ordinary deletion sweep. Each login has its own 256-bit credential; only SHA-256 digests are stored. Idle expiry is 90 days, with at most hourly last-use writes. Tenant instance credential rotation leaves these logins valid. A membership deletion locks the tenant's members in order, protects the last member, cancels outstanding invitations by and for that member, invalidates pending grants and deletes the member's login tokens. Grant redemption locks membership through login token creation to order the two operations.

## Verification

`AccountProcessTests` starts the accounts service, operator and replica as separate processes. A local TLS proxy with a disposable test trust root acts as GitHub and Google. It checks both providers' PKCE, state and nonce failure paths, application approval after a racing creation, invitation matching and verification, host and tenant isolation, grant replay and expiry, authenticated browser access, independent sign-outs and member removal during a live WebSocket. `TenantAccountsTests` checks mutable handles, expired invitations, token activity and idle expiry, sender metadata and concurrent last-member protection. `ClusterSchemaTests`, `SchemaLintTests` and `TenantTableIsolationTests` exercise the role, lease and RLS boundaries.
