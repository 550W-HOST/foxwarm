# Unit: Hosted Cloudflare connections

Files: `dotnet/Foxwarm/Hosted/Accounts/AccountConnections.cs`, `dotnet/Foxwarm/Hosted/Accounts/CloudflareClient.cs`, `dotnet/Foxwarm/Hosted/Accounts/TenantConnections.cs`, `dotnet/Foxwarm/Hosted/Accounts/TenantConnections.Routes.cs`, `dotnet/Foxwarm/Hosted/Schema/Migrations/1307_cloud_connections.sql`, `dotnet/Foxwarm.Tests/Hosted/CloudConnectionTests.cs`, `dotnet/Foxwarm.Tests/Hosted/CloudConnectionTests.Fixture.cs`, `dotnet/Foxwarm.Tests/Hosted/CloudConnectionTests.Recovery.cs`

## Ownership and configuration

A hosted space administrator shares a Cloudflare authorization with explicitly selected Agents of that space. A connection belongs to the tenant. It is independent of [account sign-in](./hosted-accounts.md), the named secret store and [outbound MCP grants](./dotnet-mcp-oauth.md). No Agent or command receives credentials through the management API. This unit supplies the server-side management and renewal operations; it does not expose an execution tool.

[Deployment settings](./hosted-config.md) optionally include `accounts.cloudflare` beside `accounts.url`. Both the accounts service and the replicas read the public `clientId` and `scopes` (a list of OAuth IDs including Workers Scripts Write and Account Settings Read, plus `offline_access` when enabled). Only serving replicas need the absolute `clientSecretFile`. Use an authorization code client with S256, `client_secret_basic`, and the exact apex callback `/connections/cloudflare/callback`. A `refresh_token` grant is optional. Only enable `reuseRefreshToken` if the provider allows reusing an old refresh token when a successful response omits a replacement. Omission of `accounts.cloudflare` leaves the feature unmounted. File mode and operator-profile Agent directories do not use it.

Upgrade all account processes before adding `accounts.cloudflare`: older account servers reject this setting. Remove it before rolling those binaries back. A missing, empty or unreadable client secret disables connections on the serving replica and emits a diagnostic naming `accounts.cloudflare.clientSecretFile`; the space can still open.

## Browser flow and routes

All tenant routes are administrator-only under the deployment-relative `api/setup/connections/cloudflare` prefix. POST requires same-origin JSON. GET returns `canConnect`, `agents` and `connections`. An instance administrator can manage existing grants; starting or completing a flow requires a live account administrator login.

1. POST `authorize` with `{}` or `{id,version}` for replacement. Follow `url` to the apex `/connections/cloudflare/start#ticket=…`. The tenant's Secure, HttpOnly, host-only verifier cookie is the PKCE secret. The database holds its challenge and the initiating login digest.
2. The two apex navigations serve inert-with-respect-to-authority HTML: remove the fragment or query, then POST to the same path. `AccountStore.AdvanceConnectionAsync` checks account, administrator tenure, tenant, hostname, client registration and expiry. A start consumes the ticket and redirects through a fresh state bound to an independent apex cookie. A callback consumes that state and redirects to the original tenant mount with `#connection=…`. Keep callback queries, cookies and request bodies out of ingress logs. The account service does not exchange codes or handle access or refresh tokens.
3. Clear the fragment and POST `complete` with `{ticket}` within 60 seconds. `foxwarm_claim_connection` consumes a matching ticket only once. `CloudflareClient` uses fixed HTTPS endpoints, the tenant egress policy, no redirects, and bounded responses. The tenant exchanges the code, pages through the granted accounts and returns `{candidate,replaces,accounts,expiresAt,refreshable}`. The selected account is a routing preference; an OAuth token may cover all listed accounts.
4. POST `confirm` with `{candidate,accountId,agents}` or `cancel` with `{candidate}`. A candidate is bound to the initiating login, expires after ten minutes and is excluded from normal reads and use. Replacement checks the original version again. POST `update` with `{id,version}` and `paused` or `agents` (or both). POST `disconnect` with `{id,version}` removes local access before attempting remote revocation; `revoked:false` means the administrator should check the grant at Cloudflare.

An expired apex session at either hop returns `connection_signin_required`; the account page asks the administrator to sign in again and start from the space. A replacement or a cancelled candidate drops the old local record without revoking it remotely. Before enabling a real registration, verify whether revoking the earlier grant also invalidates the new one, including overlapping consent attempts.

## Storage and renewal

`account_connection_flows` is a short-lived cluster handoff, linked to membership; `AccountStore.CleanAsync` expires it. Tenant access uses lease-checked definer functions. A role change rotates `tenant_members.authority`, so leaving and returning cannot revive a prior grant. Agent allow lists bind [root generations](./hosted-agent-store.md), not reusable names alone.

`tenant_connections` uses forced RLS and the [write fence](./hosted-database.md#d-hosted-write-fence). The tenant DEK seals the entire record under a per-tenant, provider and connection purpose. `HostedKeyRing.InitializeRotation` reseals candidates and grants in the key replacement transaction. A deferred reference to `(tenant_id,key_id)` prevents an earlier implementation from discarding a still-referenced key. The ordinary deletion sweep removes grants before keys. Neither file exports nor Agent transfers copy the relation.

The private `StorageJson` context supplies [NativeAOT metadata](./dotnet-serialization.md) for the sealed record graph. Its default naming, encoding and null handling preserve the existing stored representation.

`AccessAsync` checks the approved authorization version, live grant, administrator and Agent before use and after renewal. Concurrent callers share a per-owner renewal. The owner commits a refresh-in-progress mark before sending a rotating token. A crash, unknown response or fenced write leaves that mark; a subsequent owner requires reconnect instead of replaying the token. A successful response atomically replaces access, expiry and refresh information. Renewal does not change the authorization version. Grants without a refresh token require reconnect at expiry. A caller can cancel its wait independently.

DNS, connection establishment and TLS handshake failures, rate limiting (429) and rejected client authentication (401 or `invalid_client`) clear the mark for a later attempt. Client authentication errors require a deployment fix. `invalid_grant` requires reconnection. A timeout after sending, a damaged response and a 503 keep the mark: a gateway can report failure after the issuer has consumed the rotating token. These ambiguous outcomes require reconnection. The original command is never retried here.

The [operator](./hosted-operator.md) checks for connection records through the boolean-only `foxwarm_has_connections` before requesting DEK rotation. Finish any requested rotation with connection-aware replicas before downgrading; do not rotate during rollback. Older rotators cannot rewrap connection rows.

`CloudConnectionTests` covers two tenants, browser and owner changes, simulated OAuth and account APIs, lease loss, rotation, export and revocation. Live provider scope IDs, refresh issuance and reuse must be checked against the chosen registration.
