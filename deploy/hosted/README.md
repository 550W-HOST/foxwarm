# Foxwarm hosted mode

Hosted replicas serve tenants from a shared PostgreSQL database and blob store. A request's hostname identifies the tenant. Any ready replica can receive it; the tenant's current owner runs the request, locally or through the private replica mesh. File mode remains the default.

This directory has the container image instructions, a Docker Compose stack, a Helm chart and the failover drills.

## PostgreSQL prerequisite

Install pgvector on the PostgreSQL 18 server. Before `foxwarm db migrate`, a database administrator must run `CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public` in the Foxwarm database. This applies to existing databases even when no tenant enables Vector. The Compose and kind fixtures do this when initializing a new volume.

Keep the migration and runtime roles unprivileged. During a rolling upgrade, wait until all eligible owners support hosted Vector before saving or importing tenant configuration containing `vector` or `vectorMaintenance`. Older owners reject these keys, even if disabled.

## Image

Build the `hosted` target of the repository `Dockerfile` from the repository root, with the Code workbench package of the matching Foxwarm version. Place `foxwarm-code-<version>.fwassets` in its own directory and supply it as the `code` build context:

```sh
docker build --target hosted --build-context code=./code-package -t foxwarm-hosted:local .
```

It is the same native build as the default image, on `debian:trixie-slim` with CA certificates, time zones, the ICU and OpenSSL libraries Foxwarm loads, the Code workbench for tenants' Nodes, and tini as the init process. It contains no tools for Agents (no Chromium, git or Python): Agents run commands on Nodes, not in the replica.

| | |
| --- | --- |
| User | uid and gid 1000 |
| Root filesystem | can be read-only |
| `/scratch` | the replica's ephemeral directory (logs, uploads in progress, temporary files); mount an empty tmpfs or emptyDir |
| `/etc/foxwarm/deployment.yaml` | the deployment configuration, mounted read-only |
| Health check | `/app/Foxwarm hosted health`, which probes `/livez` on `health.port` |

The container's arguments are Foxwarm's: no arguments run a replica, and the operator commands run in the same image.

### Environment

| Variable | Meaning |
| --- | --- |
| `FOXWARM_DATABASE_URL_FILE` | file with the runtime role's URL, `postgres://foxwarm_app:…@host:5432/foxwarm` |
| `FOXWARM_MIGRATE_DATABASE_URL_FILE` | file with the schema owner's URL, for `db migrate` only |
| `FOXWARM_KEK_FILE` | the key-encryption key file (`{"version":1,"keyId":"…","key":"…"}`) |
| `FOXWARM_KEK_PREVIOUS_FILE` | the previous key-encryption key, during a rotation |
| `FOXWARM_REPLICA_ID` | this replica's name |
| `FOXWARM_ADVERTISE_ADDRESS` | `host:port` where other replicas reach this boot’s private HTTP/2 mesh listener |
| `FOXWARM_MESH_SECRET_FILE` | mounted file containing a base64-encoded 32-byte key shared by all replica mesh listeners |
| `FOXWARM_TENANT` | default tenant name for tenant-specific CLI commands |

`FOXWARM_MODE`, `FOXWARM_SCRATCH_DIR` and `FOXWARM_DEPLOYMENT_CONFIG` are set by the image. Each `…_FILE` variable also has a plain form holding the value itself.

Keep the key-encryption key safe and backed up. The tenant's secrets are encrypted under a data key that only it unwraps; without it the tenant can't start, and nothing is regenerated.

### Commands

| Command | Use |
| --- | --- |
| `accounts serve` | serves [Cloud accounts](../../docs/code-index/units/hosted-accounts.md) on its own listener with the accounts database role and OAuth client secrets |
| `db migrate [--app-role <role>] [--operator-role <role>] [--accounts-role <role>]` | applies schema migrations without creating any tenant; needs the migration URL |
| `db status` | lists applied and pending migrations and which key-encryption key wraps each tenant's data key |
| `hosted token [--tenant <name>]` | prints the tenant's sign-in token; needs the database URL and the key-encryption key |
| `hosted import --data-root <dir> …` | copies a stopped file-mode installation into a new tenant |
| `hosted export --tenant <slug> --data-root <new-dir> [--journal]` | copies a suspended tenant into a standalone installation; see [offline export](../../docs/code-index/units/hosted-export.md#d-hosted-export) |
| `hosted health [--ready]` | the container health check |

Create four distinct database roles before migration: the schema owner, which `db migrate` connects as; the runtime role the replicas use (`foxwarm_app` by default, `NOSUPERUSER NOBYPASSRLS`); the operator role that owns tenant administration (`foxwarm_operator` by default, also `NOBYPASSRLS`, without a login until the operator surface connects as it); and the accounts role (`foxwarm_accounts`, `NOSUPERUSER NOBYPASSRLS`, `NOLOGIN` until enabling the accounts listener). Existing installations must create that fourth role before upgrading to migration 1302. `FOXWARM_APP_ROLE`, `FOXWARM_OPERATOR_ROLE` and `FOXWARM_ACCOUNTS_ROLE` name other roles. A database keeps the roles it was first migrated with.

A replica exits with 0 after a confirmed shutdown, 75 if it cannot confirm a stop or hand-back, 78 for an incompatible schema or invalid bootstrap settings, and 1 for other startup failures. A tenant that cannot start does not take down other tenants on the same boot.

### Multi-tenant operator service

`foxwarm operator serve` runs the control plane on its own database login and HTTP listener. It takes `FOXWARM_DATABASE_URL_FILE` for the operator role and `FOXWARM_KEK_FILE`, never the migration URL. In the deployment YAML, set `url: "https://{slug}.example.com"` and `operator: {url: "https://control.example.net", port: 3003}`. Route the operator host to this service and the wildcard tenant domain to the replicas. Preserve the public Host header, including any non-default port. Terminate TLS at ingress. Before admitting third-party tenants, keep the operator origin private or put it behind your SSO gateway. In the SSO configuration, the operator service must be reachable only through the gateway or a trusted private route. Cover the whole operator origin with the gateway, including `/operator/v1`, and forward the `Authorization` header unchanged. The chart and operator API do not provide SSO; operator API calls still require an operator token.

Compose starts the operator by default with the local example in `deployment.operator.yaml`. The Helm chart also deploys the operator; set `operator.url` and `operator.existingSecret` (keys `database-url`, `kek.json`, and, for S3, the operator’s own `s3-access-key-id` and `s3-secret-access-key`). Fresh Compose credentials include the separate operator login and S3 identity. To upgrade an existing secrets directory, run `./generate-secrets.sh --operator secrets` before starting the stack; this preserves existing credentials. A one-shot job enables the separate database login, including on existing volumes. For Helm, provision the login in the external database.

Create an operator bearer with the migration environment and store it in a private file:

```sh
(umask 077; foxwarm operator token create > operator.token)
foxwarm operator --url https://control.example.net --token-file operator.token tenant create alpha hosted alpha.example.com
```

Give the returned setup token to the tenant administrator. It expires in 24 hours. The first sign-in on the tenant's own origin shows the access token to save. On a multi-tenant replica, `tenant rotate alpha` invalidates the earlier credential once the owner observes the change (normally by the next five-second renewal) and issues another one-time token. See [the operator API](../../docs/code-index/units/hosted-operator.md) for settings, placement and rotation.

Open the operator origin in a browser and sign in with the operator bearer to see tenants, their current owners and the registered replicas. Select a tenant to edit limits or journal recording and retention, or suspend and resume it. The console keeps the bearer in memory until sign-out or reload. Behind a cookie-session SSO gateway, the console sends the gateway's cookie with its API requests and still requires the bearer. It does not follow a gateway redirect: when the gateway session expires, sign in to the gateway again, for example in another tab, and retry.

The CLI does not take part in gateway sign-in, sends no cookies and does not follow redirects. Give it an independently authenticated or private route to the operator origin, such as internal DNS to a private ingress or a gateway route that authenticates the client another way. That route must still address the operator host and port, and the operator still requires the bearer.

Use `grants set SLUG PROVIDER QUOTAS-FILE` to give a tenant access to a configured Provider, `grants list SLUG` to see its explicit grants, and `grants remove SLUG PROVIDER` to remove one. For example, `{"nodes":5,"execs":2}` overrides the first two quotas and keeps the default 60 lifecycle actions per hour. A grant change refreshes that tenant’s running generation. A hosted tenant needs an explicit grant to a Provider declared `tenancy: per-tenant`. An operator-profile tenant can also use legacy Providers; removing an explicit grant for that profile restores access without grant quotas. Placement reports Provider description or tenancy problems from the current owner.

Choose the Agent store at creation: hosted tenants use SQL Agent files, and the operator tenant uses Agent folders on the master host. `tenant set` refuses a profile edit that would switch stores.

### Serve a tenant on a custom domain

The tenant keeps its primary URL. To add `chat.customer.example` as another sign-in address for `alpha`:

```sh
op() { foxwarm operator --url https://control.example.net --token-file operator.token "$@"; }
op domains add alpha chat.customer.example
# Publish the returned txtValue as a TXT record at the returned txtName.
op domains verify alpha chat.customer.example
op domains list alpha
```

`add` reserves the hostname. Until verification succeeds it serves no tenant traffic. Create the TXT record directly at `_foxwarm.chat.customer.example`; `verify` checks that exact owner and value. Give the operator access to trusted recursive nameservers in `/etc/resolv.conf` on both UDP and TCP port 53. A DNS outage or a cached negative answer leaves the challenge pending: retry `verify` after DNS recovers or propagates. `list` shows the challenge again. Each tenant can hold up to 16 pending and active custom names combined.

Point the custom domain's A/AAAA or CNAME record to the public ingress. Configure an **exact host** listener with its own valid TLS certificate and the same public scheme, port and deployment path as the tenant primary. On Kubernetes, set the Ingress `spec.rules[].host` and `spec.tls[].hosts` to the custom name, route the deployment path to the replica Service’s `http` port, and set `spec.tls[].secretName` to its TLS Secret. If using cert-manager, annotate the Ingress with `cert-manager.io/cluster-issuer` for your configured issuer or provision a `Certificate` for that Secret separately. Foxwarm neither provisions nor renews certificates. Keep certificate keys at the ingress. Preserve the incoming Host and path, support WebSocket upgrades, and route neither the operator nor private mesh or health ports through this listener. A wildcard certificate for the primary tenant domain does not cover a customer's unrelated hostname.

Sign in on each hostname separately; browser credentials are host-local. New requests pick up the verified alias without a replica restart. Verification occurs at binding time. Before returning a domain to another party or changing its tenant, withdraw its public ingress, remove the binding (`op domains remove alpha chat.customer.example`), and confirm all fronts refuse the old hostname. Before handing a hostname to another operator or tenant, rotate or revoke credentials previously used there, including scoped access tokens: browsers can retain cookies and local storage on that origin. Remove the obsolete DNS records, certificate and TLS Secret as appropriate. Existing authenticated streams remain with their original tenant until they close.

### Move, release or drain

Finish upgrading all participating replicas to a multi-tenant build with placement actions before using these controls. Run `placement` to find a tenant’s `tenantId`, exact `owner` boot ID and `epoch`; pass those values to `tenant move SLUG TENANT-ID BOOT EPOCH` or `tenant release SLUG TENANT-ID BOOT EPOCH`. A move needs another eligible replica. Release leaves the tenant idle until demand starts it again. If placement changed, read it again before deciding whether to retry.

`replica drain BOOT` moves resident tenants to eligible non-draining replicas when available. Until then, a resident stays. New requests and background work prefer non-draining replicas but can activate a tenant on a healthy drained replica when none of the non-draining replicas is eligible. A replica that is shutting down cannot take a new tenant. In the console, select a tenant to move or release its lease, or select **Drain replica** on the Replicas tab. Refresh to see the requested tenant action, whether its lease is draining, and how many unexpired leases the draining boot still holds. An accepted request is not a completed handoff.

### Suspend, resume and erase a tenant

Use `tenant suspend SLUG` to stop serving a tenant, and `tenant resume SLUG` to bring it back. `tenant delete SLUG` requires a suspended tenant. It returns `deleting` as soon as the deletion is recorded. Check `tenant get SLUG`: the key and tombstone remain until SQL cleanup, any required settled object-store listing and retirement of every registered Provider namespace have completed. The tenant then returns 404 and its slug can be reused. Restarting the operator resumes outstanding deletions automatically. Finish an in-progress import first; an interrupted Agent-only import can also be abandoned with `foxwarm hosted agents import --tenant SLUG --abandon`.

**External Providers.** Install the trusted per-tenant executables on the operator as well as the replicas, and give them access to the same installation-specific backing stores. They run as the operator's OS user, with the standard allowlisted Provider environment. Driver credentials and deployment mounts are administrator-owned. Deletion covers destinations registered by earlier generations, even after grant removal, including implicit access by an operator-profile tenant. Unscoped legacy Providers have no tenant ownership information: the administrator offboarding an operator-profile tenant must stop its work and clean up its files on that equipment manually.

Use `foxwarm operator --url ORIGIN --token-file FILE deletions` or `GET /operator/v1/deletions`. Each `providerCleanupPending` entry identifies the old numeric `tenantId`, `slug`, `providerId` and `resourceNamespace`. `pending` means the worker has not yet recorded an attempt problem. For `providerUnavailable`, restore the per-tenant Provider definition to the operator. For `namespaceMismatch`, reconnect the operator's Provider to the original backing store. For `cleanupUnconfirmed`, check that the executable can run, reach the store and confirm retirement with the [per-tenant protocol](../../docs/executable-node-provider-protocol.md#per-tenant-providers). Restart the operator after changing its configuration. Recovery retries outstanding entries; restoring an empty destination with a *different* identity does not complete deletion. Do not relabel the replacement store. If the original destination cannot be verified, the entry and the tenant remain pending.

See [Upgrades](#upgrades) before enabling scoped Providers on a deployment that is changing versions.

Hosted S3 Agent files require the operator service. Before switching to the shared tenant replica, stop all pre-upgrade Agent-file writers (including import), confirm that outstanding object requests have settled at the endpoint, and start the upgraded operator and replicas against the same destination. Do not use a client timeout as proof that a previously dispatched PUT is finished. The operator inventories historical Agent object versions before a tenant can admit new large files. Keep it running: a failed inventory prevents admission, and a failed delete or object hold keeps those bytes charged.

Use the **same blob backend, endpoint, region and bucket** on replicas and the operator. Keep them available through the pending late-write check. Each uses its own credentials. For S3, grant the operator `s3:GetBucketVersioning`, `s3:ListBucket` and `s3:ListBucketVersions` (restrict both lists to `t/*`), plus `s3:DeleteObject` and `s3:DeleteObjectVersion` on `BUCKET/t/*`. For image/artifact collection, grant `s3:GetObject` and `s3:GetObjectVersion` only on `BUCKET/t/*/artifacts/*/*.json` so it can inspect manifest references. It needs no other content reads, object writes, retention override or legal-hold management. When enabling the Compose profile, run `generate-secrets.sh --operator` on the existing secrets directory. The setup jobs create the separate database login and VersityGW user. An existing bucket policy is preserved: merge `operator-s3-policy.json` into it if needed. With Helm, provision these permissions in the external object store and put only the deletion identity in the operator Secret.

For S3, `objectsPending: true` includes the first settle interval (one lease TTL plus the PUT timeout) and outstanding versions, including delete markers. Object Lock and access errors keep cleanup pending; check the operator log. A storage administrator may need to restore permissions, wait for retention to expire or clear a legal hold. The operator does not override retention.

A 404 for the tenant does not certify permanent erasure: a PUT accepted earlier can still reach the old namespace. Use `foxwarm operator --url ORIGIN --token-file FILE deletions` (or `GET /operator/v1/deletions`) to see pending late-write checks, identified by the old numeric tenant ID. `observedEmptyAt` records the settled empty listing and `recheckAfter` the next check, 24 hours later. `foundLateObjects` records a late object observed during reconciliation. After removing late objects and observing a fresh empty listing, the operator logs the result and drops the receipt. If the configured S3 destination changes, the operator logs the old namespace, endpoint and bucket and discards that receipt without checking it. The administrator who moved the storage must check the old destination. A connection failure or a missing bucket at the same destination leaves the check pending. Newly created tenants use a different namespace even when they reuse a slug.

## Deployment configuration

The mounted YAML holds deployment settings such as `url`, `bot.httpHost`, `bot.httpPort`, `bot.enableWebUI`, `health.port`, `mesh.port`, `blobs` (required: `backend: s3` with its connection, or `backend: postgres`), `asrService`, `nodeProviders`, `journal.retentionDays`, `egress`, [`operatorPrompt`](#operator-prompt), `platformModels` and `platformVector`. Tenant settings are stored in the database and edited through Setup in the WebUI. A replica refuses a tenant setting in this file, naming it. The file is read at start, so a change takes effect through a rolling restart. The keys and the split are described in [hosted configuration](../../docs/code-index/units/hosted-config.md).

To offer [platform models](../../docs/code-index/units/hosted-platform-models.md) under one provider name, set the protocol and default connection on the provider. Each model can override `baseUrl` and `apiKeyFile` independently. A URL-only override sends the inherited credential and headers to the new endpoint. Mount each key at an absolute path readable by the runtime. Inline `apiKey` is refused. If every model specifies its own key file, omit the provider's `apiKeyFile`.

```yaml
platformModels:
  default: shared/chat
  defaultWeeklyBudgetUsd: 5
  providers:
    shared:
      providerType: openai-responses
      baseUrl: https://primary.example/v1
      apiKeyFile: /run/secrets/primary
      models:
        - id: chat
          pricing: {cached: 1, input: 2, output: 4, cacheWrite: 2, cacheWrite12h: 2}
        - id: fast
          upstreamModelId: vendor/fast
          baseUrl: https://relay.example/v1
          apiKeyFile: /run/secrets/relay
          pricing: {cached: 0.1, input: 1, output: 2, cacheWrite: 1, cacheWrite12h: 1}
```

To provide semantic history and memory search, set `platformVector.baseUrl` to an OpenAI-compatible base URL serving `qwen3-embedding:0.6b` with 1024 dimensions. If the server requires authentication, set `platformVector.apiKeyFile` to the absolute path of its mounted bearer key. A tenant without its own `vector` setting indexes its existing Archive on its next activation. These requests use deployment egress and do not consume the tenant's model budget. A private embedding service does not need an `egress.allow.hosted` exception; if a deployment deny rule covers it, use `egress.allow.operator` for its host.

### Operator prompt

To add instructions to every tenant's default system prompt, set `operatorPrompt` in `deployment.yaml` (Helm: `deployment.operatorPrompt`). For example:

```yaml
operatorPrompt: |-
  When users ask about this service, direct them to the support page.
```

Use text suitable for all tenants and their model providers. Tenant administrators can read it in Agents → Prompt. The string can contain up to 16 KiB of UTF-8 text, with the same conditional blocks as the framework prompt. It follows the base and any simple-mode section and precedes the tenant's `00_SYSTEM.local.md` additions. A custom selection of prompt files replaces all these layers.

Upgrade readers before adding the setting. Roll the replicas to change it. New snapshots use the current runtime's text; active Sessions pick it up at their usual snapshot refresh. The deployment YAML stays outside tenant exports, while existing Session snapshots and history can retain the rendered text.

### Agent transfers

By default, administrators can start Agent imports and exports. To pause new jobs and retries, set this in `deployment.yaml` and roll the replicas:

```yaml
agentTransfers:
  admissions: false
```

With Helm, set `deployment.agentTransfers.admissions` to `false`. Each tenant follows its current owner's setting during the rollout. Administrators can still manage existing jobs, download ready packages, discard transfers and unfreeze Agents. Set `admissions` to `true` or remove the block to resume. S3 gateways must support conditional object creation for admissions to open.

### Outbound connections

A hosted tenant's outbound connections (model providers, MCP servers, OAuth, channels) can't reach loopback, private, link-local, metadata and other internal addresses, checked on every connection, redirects included. To let tenants use a model server or MCP server inside your network, list its exact host name, address or CIDR under `egress.allow.hosted`; add the addresses of your own infrastructure (database, object storage, cluster pod and service ranges) under `egress.deny`, which applies to every tenant:

```yaml
egress:
  deny: [10.96.0.0/12, 10.244.0.0/16]
  allow:
    hosted: [llm.models.svc.cluster.local]
```

A host name exception skips the address check for that name only; prefer it to a CIDR. It matches the name exactly as written, trailing dot included: a relative name such as `mock-llm` or a Kubernetes short service name is resolved through the replica's DNS search list, while `api.example.com.` is absolute. Use absolute names for hosts outside the cluster. HTTPS servers must send their full certificate chain: missing intermediate certificates aren't downloaded.

Addresses in the local-use NAT64 range `64:ff9b:1::/48` are refused for every tenant, because the range doesn't say which IPv4 host an address stands for. If you run a translator there, allow its prefix under `egress.allow.hosted` or `egress.allow.operator`; the IPv4 rules then no longer apply to addresses in that prefix. Addresses in the well-known NAT64 prefix `64:ff9b::/96` are checked as the IPv4 address they translate to.

## Docker Compose

`compose.yaml` runs PostgreSQL 18, VersityGW as the object store, a one-shot `migrate` service, two replicas, and an HAProxy that spreads connections over the replicas.

```sh
docker build --target hosted --build-context code=./code-package -t foxwarm-hosted:local .
cd deploy/hosted
./generate-secrets.sh secrets
docker compose up -d
(umask 077; docker compose run --rm --no-deps migrate operator token create > operator.token)
foxwarm operator --url http://operator.localhost:3003 --token-file operator.token tenant create default hosted default.localhost
```

Run the last command with the Foxwarm CLI on the host. Open `http://default.localhost:3001` and sign in with the returned setup token. A fresh database has no tenants until you provision one. Unknown hostnames return 404; preserve the browser’s Host header at the proxy.

- `generate-secrets.sh` writes the database passwords, the URLs that carry them, a new key-encryption key and the S3 credentials into a new 0700 directory. Back up `kek.json`.
- `deployment.yaml` is the mounted deployment configuration. To use another S3 service or PostgreSQL, change the `blobs` block and the URL secrets.
- `FOXWARM_PUBLISH` sets the published address (default `127.0.0.1:3001`). Put a TLS-terminating proxy in front for anything beyond local use, and set `url` accordingly.

## Helm

`helm/foxwarm` deploys a pool of multi-tenant replicas; PostgreSQL and the object store are external.

```sh
helm install foxwarm deploy/hosted/helm/foxwarm \
  --set image.repository=registry.example.com/foxwarm --set image.tag=<tag> \
  -f my-values.yaml
# After the operator is available, use its origin and the tenant subdomain from your values:
foxwarm operator --url https://control.example.net --token-file operator.token tenant create default hosted default.example.com
```

- **Values.** Provide `mesh.secretName` naming an existing Secret with a `mesh-secret` key, shared by general and master-host pods. Generate the value once with `openssl rand -base64 32`; mount that text as a file. Configure the required operator login/Secret and origin, and set `deployment.url` to the tenant URL template (`https://{slug}.example.com` in this example). `deployment` holds the deployment configuration keys; the chart adds the listener, `health.port` and the S3 credential paths from `ports` and the mounted Secret. `secrets` supplies the runtime URL, the key-encryption key and the S3 credentials, or `secrets.existingSecret` names a Secret with the keys `database-url`, `kek.json`, `s3-access-key-id` and `s3-secret-access-key`. The chart never generates a key-encryption key.
- **Migrations.** A `pre-install`/`pre-upgrade` hook Job runs `db migrate` with `migrate.databaseUrl` (or `migrate.existingSecret`, key `migrate-database-url`).
- **Rollout.** Two general replicas in a StatefulSet with stable ordinal pod names, rolling replacement, `/readyz` and `/livez` probes on the health port, a 45 s termination grace period and a PodDisruptionBudget with `minAvailable: 1`.

## Upgrades

**From the single-tenant TCP-forwarding generation:** schedule downtime. Stop all old replicas and confirm their leases are released or expired. Before applying migrations 1102 and 1103, stop all pre-ledger Agent-file writers, including import jobs. Confirm at the S3 endpoint that previously dispatched writes have settled; a client timeout is not confirmation. Apply `db migrate` with the schema owner. Configure the shared mesh key and private listener on all new replicas. Start the upgraded operator with the tenant URL template, version-list and delete permissions, and the same blob backend, endpoint and bucket as the replicas. Give each existing tenant a primary hostname through the operator; this preserves its ID, keys, Sessions and storage. For example:

```sh
printf '%s\n' '{"primaryHostname":"default.example.com"}' > hostname.json
foxwarm operator --url https://control.example.net --token-file operator.token tenant set default hostname.json
```

Start the new replica pool and activate its tenants. Keep the S3 operator running: admission of new large Agent files remains closed until it commits each tenant's complete historical inventory. Do not resume a pre-ledger writer. Verify `/readyz` and an authenticated request at each configured tenant hostname, then restore ingress. Do not mix the old public TCP-forwarding replicas with the private-mesh replicas. Keep the mesh listener off the public ingress. To downgrade the data format, restore a compatible database backup.

**Migration 1203 (Provider retirement).** If this deployment has never had scoped Provider resources, apply `db migrate` before starting the new build. The previous level-1202 operator and replicas can keep serving or restart on that schema. Keep scoped Provider activation disabled, including implicit operator-profile access, until every eligible old replica and operator has been replaced. Once scoped Providers are in use, run namespace-aware binaries throughout the fleet.

If an earlier development build used scoped Providers, stop its replicas and operator together. Inventory every previously used backing store, including removed Providers and revoked grants, and clean up outstanding tenant resources before switching. The old database cannot reconstruct those destinations. Pre-tracking hosted background exec receipts also lack their originating namespace. Recovery withholds their poll, output and stop requests. Check those jobs directly with the original driver; Session retirement or the ordinary 24-hour tracking expiry clears the local record.

**Subsequent compatible upgrades:** migrate first, then roll replica ordinals normally. A process refuses an incompatible cluster schema; a tenant with a higher reader floor stays on an eligible reader. During a confirmed move, requests through a surviving edge can wait for the new owner; interrupted streams reconnect. After a crash, recovery waits for lease expiry.

To rotate the key-encryption key, mount the new key as `FOXWARM_KEK_FILE` and the old one as `FOXWARM_KEK_PREVIOUS_FILE`, roll the operator service together with all replicas, check with `db status` that every tenant names the new key, then remove the old one.

## Moving a file-mode installation

Stop the file-mode Main, then run `hosted import` with the replicas' database URL, the migration URL and the key-encryption key, from the image or a Foxwarm build. For a new operator-managed tenant, supply the operator's `{slug}` URL template, `operator` settings (including any `tenantDefaults`), Provider and platform declarations, and the blob destination and credentials the importer writes with. If the operator and replicas mount different files, prepare an import configuration with these settings. In the Compose example the URL template is in `deployment.operator.yaml`; keep the replica's blob credentials for the import.

```sh
foxwarm hosted import --data-root /path/to/foxwarm-data --tenant example --deployment-config deployment.import.yaml --report import.json
```

The source directory isn't changed. The import verifies what it copied and writes an owner-only report, including the settings it moved to a draft deployment configuration and the settings hosted mode doesn't have. Agent folders from the configured `paths.agentsDir` (by default `agents/`) are imported and verified file by file. If the source used a separate Agents volume or its stored path lies outside the offline copy, stage the volume and pass `--agents-dir <path>`. Old file-mode attachments under `.temp/channel-files/` are excluded. The imported tenant keeps its existing sign-in token, if any, and secrets. Once the new tenant is active, issue a setup token in the operator console to give the owner access at the primary hostname. Issuing it replaces the previous HTTP credential. Details are in [hosted import](../../docs/code-index/units/hosted-import.md).

A full import moves an installation. Do not import copies of one installation into several tenants. Replacing `keys/secrets.key` changes how the importer identifies the source but leaves its existing inbound credentials in place. If the source was rekeyed or duplicated, re-enroll its Nodes and rotate its webhook and MCP credentials before the tenant accepts third-party traffic.

If an import is interrupted, retry the same destination first. If it already contains partial data, stop the import and use `foxwarm hosted import --tenant <slug> --abandon` (add `--profile operator` for an operator-profile tenant). This sends the incomplete tenant to the normal deletion worker. A different destination can import the installation once the former tenant is `deleting`; wait for deletion to finish before reusing its slug.

For an existing hosted tenant that used a separate Agents volume, stop its replicas and run `foxwarm hosted agents import --tenant <name> --from <agents-directory>` with the same database and blob configuration. Restart the replicas after verification succeeds. An interrupted import keeps the tenant offline; run the command again against the same volume. It skips identical files and reports conflicts without overwriting them. To resume service with the files already in place, use `foxwarm hosted agents import --tenant <name> --abandon` and inspect its inventory.

## Limitations of this release

- A tenant has one owner at a time. General replicas share the work of hosting different tenants.
- Failover is a restart: after a crash, an eligible replica takes over when the lease expires (up to 30 seconds) and resumes interrupted turns as a restarted file-mode Main does. Model streams and tool calls in flight are not continued.
- There is no `master` Node: no commands, terminals, Code or browser on the replica. Connect Nodes for Agents to work on. Stdio MCP servers and Claude Code Sessions aren't available.
- Agent folders live in the tenant’s Agent store. Replicas need no Agents volume.
- The hosted image isn't published; build it from this repository.
- Large imports need memory: importing a 64 MB Session document peaked at about 1.1 GB.

## Drills

`drills/run.mjs` checks the failover contracts against local processes or this Compose stack: a turn interrupted by killing the owner, a database partition, the upgrade refusals, a rolling update and an import. CI runs them on the Compose stack with `check-render.sh`, which validates the Compose files and the Helm chart, and `kind/check.mjs`, which installs the chart on a kind cluster and checks the migration hook, the probes and a takeover after the owner pod is deleted. See [hosted packaging](../../docs/code-index/units/hosted-packaging.md).

For a two-build qualification, dispatch **Tests** with `hosted_baseline` and `hosted_candidate` set to the full Git commits of an explicitly compatible P2 pair. Check the migration and reader floors, mesh protocol, ingress and driver contracts before choosing the pair. The `hosted-mixed` artifact identifies both images and the native Main executables and records the two tenants’ grants and verified histories through both generations. It covers ordinary tenants without scoped Provider resources; a deployment requiring a coordinated stop is outside this rolling scenario.

The image checks also exercise guarded HTTPS through Setup. `--drills public-tls` sends an anonymous GET to the GitHub API and checks the upstream HTTP response using the stock CA store. `--drills chain-tls` runs separately with a disposable issuer and a counted certificate listener. Run each against a fresh Compose drill stack.

## The master host

Enable the master host only if the deployment has an operator tenant. It runs trusted operator Agents with local exec, Code, terminals, the Main browser and stdio MCP. It carries the runtime database credentials and KEK, and serves only the operator profile. Set configuration through Setup or `ctl config`; the operator's structured configuration is stored in PostgreSQL.

Build the `master-host` target with the Code workbench package from the matching Foxwarm version. Place `foxwarm-code-<version>.fwassets` in its own directory and supply it as the `code` build context:

```sh
docker build --target master-host --build-context code=./code-package -t foxwarm-master:local .
docker compose -f deploy/hosted/compose.yaml --profile master up -d
```

Set `FOXWARM_MASTER_IMAGE` for a different image reference. The mount root `/master` is `FOXWARM_AGENTS_DIR`; it holds numeric tenant folders and `/master/scratch`. The master uses the full Linux runtime image (including git, Python, Node.js and Chromium), the normal browser sandbox and a persistent `master` volume. The ordinary `hosted` image has no Agent tools and no master volume. Compose generates its mesh secret with the base stack secrets; for an older secrets directory, provision `secrets/mesh-secret` with a base64-encoded 32-byte random value matching the other mesh participants. For direct testing use the master replica's listener and the tenant's registered hostname. The default `<slug>.localhost` assignment serves local use only. Remote Nodes need a reachable tenant hostname, or a configured `url` that those Nodes can reach. Without a configured URL, bootstrap scripts use the validated request origin and refuse loopback names. Routing from general replicas is handled by the shared forwarding layer.

In Helm, set `masterHost.enabled=true` and `masterHost.image` to the full image reference. The master uses the same mesh Secret as the general replicas. Set `masterHost.storage` and optionally `masterHost.storageClassName`. Install `docker/seccomp-chromium.json` on eligible Kubernetes nodes under the kubelet's seccomp directory at `masterHost.chromiumSeccompProfile`. The chart creates one `foxwarm-master` StatefulSet pod with a ReadWriteOnce claim. Upgrades replace ordinal zero without surge. A stopped pod or a volume reattachment is operator downtime; general tenants keep their existing owners. Back up the claim: live terminal processes don't survive restart, but Agent files, Code workspace and exec logs do.

**Forced replacement:** the StatefulSet can guarantee one writer only while Kubernetes waits for the old master to stop. If its node is unreachable, fence the node (for example, confirm it is powered off) or revoke its access to the volume before allowing a replacement. Never force-delete the master pod or its node without that fencing. A new PostgreSQL lease cannot revoke file handles that the old master already has open.

### Operator Agent folders

The master host opens Agent folders under `FOXWARM_AGENTS_DIR/<tenant_id>/`. The numeric directory belongs to that database tenant for its entire lifetime. Back up the master volume alongside its structured state. After replacing or deleting the operator tenant, preserve or remove its old directory explicitly. A replacement gets its own directory.

To migrate a stopped operator installation, mount its offline copy read-only and the master volume read-write in the import job. Set `FOXWARM_AGENTS_DIR` to the same existing directory the master host uses. Both the dry run and the real operator import check that this directory is writable and supports directory sync. Run `foxwarm hosted import --profile operator --tenant <slug> --data-root <copy>`; add `--agents-dir <source>` for a separately staged Agents volume. Use `--dry-run` first to inspect the plan without changing the target. The copy preserves executable modes and symlinks; inspect the report for dangling targets.

**Compose.** Run the importer as a one-off `foxwarm-master` container in the **same Compose project** as the serving master. This reuses the project's `master` volume at `/master`. From `deploy/hosted`, with PostgreSQL and the blob service running, the example below assumes `SOURCE` is the absolute path to the stopped installation's copy and `REPORTS` is an existing directory writable by uid 1000. Use the same `-p` or `COMPOSE_PROJECT_NAME` as the deployment if it overrides the default. Only the import job gets the migration credential.

```sh
docker compose --profile master stop foxwarm-master
import_ops() {
  docker compose --profile master run --rm --no-deps \
    -v "$SOURCE:/source:ro" -v "$REPORTS:/reports" \
    -v "$PWD/secrets/migrate-database-url:/run/secrets/migrate-database-url:ro" \
    -e FOXWARM_MIGRATE_DATABASE_URL_FILE=/run/secrets/migrate-database-url \
    foxwarm-master hosted import --profile operator --tenant ops --data-root /source "$@"
}
import_ops --dry-run --report /reports/ops-plan.json
# Inspect the plan before running the import. Use fresh report filenames for each run.
import_ops --report /reports/ops-import.json
```

**Helm.** In the release namespace, record the serving pod's image and the `master` volume's claim name **before** scaling down. For the default release `foxwarm` they are available with:

```sh
kubectl get pod foxwarm-master-0 -o jsonpath='{.spec.containers[0].image}{"\n"}{.spec.volumes[?(@.name=="master")].persistentVolumeClaim.claimName}{"\n"}'
kubectl scale statefulset foxwarm-master --replicas=0
kubectl wait --for=delete pod/foxwarm-master-0 --timeout=5m
```

Run a Job in that namespace with the **existing** claim (normally `master-foxwarm-master-0`); creating a new PVC would import into a different disk. The example uses a read-only copy on `operator-import-source` and writes the report and deployment draft under `/master/import-reports`. Substitute the exact master image, claim, deployment ConfigMap and runtime Secret from the release. Supply an existing Secret with `migrate-database-url` for this Job; the chart's temporary migration-hook Secret may already have been deleted. Use `--dry-run` and a separate report name for a planning Job first.

```yaml
apiVersion: batch/v1
kind: Job
metadata: {name: foxwarm-import-ops}
spec:
  backoffLimit: 0
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000}
      containers:
        - name: import
          image: registry.example.com/foxwarm-master:replace-with-release-tag
          args: [hosted, import, --profile, operator, --tenant, ops, --data-root, /source, --report, /master/import-reports/ops-import.json]
          env:
            - {name: FOXWARM_AGENTS_DIR, value: /master}
            - {name: FOXWARM_DATABASE_URL_FILE, value: /run/secrets/foxwarm/database-url}
            - {name: FOXWARM_KEK_FILE, value: /run/secrets/foxwarm/kek.json}
            - {name: FOXWARM_MIGRATE_DATABASE_URL_FILE, value: /run/secrets/import/migrate-database-url}
          volumeMounts:
            - {name: master, mountPath: /master}
            - {name: source, mountPath: /source, readOnly: true}
            - {name: config, mountPath: /etc/foxwarm, readOnly: true}
            - {name: runtime, mountPath: /run/secrets/foxwarm, readOnly: true}
            - {name: migration, mountPath: /run/secrets/import, readOnly: true}
      volumes:
        - {name: master, persistentVolumeClaim: {claimName: master-foxwarm-master-0}}
        - {name: source, persistentVolumeClaim: {claimName: operator-import-source, readOnly: true}}
        - name: config
          configMap: {name: foxwarm-deployment, items: [{key: deployment.yaml, path: deployment.yaml}]}
        - {name: runtime, secret: {secretName: foxwarm-runtime, defaultMode: 0440}}
        - {name: migration, secret: {secretName: foxwarm-import-owner, defaultMode: 0440}}
```

Wait for Job completion and read its import summary and report. Delete the completed Job before scaling the StatefulSet back to one. On Compose, start `foxwarm-master` again. Keep tenant traffic on the old routing configuration until the hostname step below is complete.

After a successful import, register the tenant's public hostname **before moving traffic** to the multi-tenant front. For example, to cut over the imported tenant `ops` to `ops.example.com`:

```sh
printf '%s\n' '{"primaryHostname":"ops.example.com"}' > hostname.json
foxwarm operator --url https://control.example.net --token-file operator.token tenant set ops hostname.json
foxwarm operator --url https://control.example.net --token-file operator.token tenant get ops
```

Check the returned `primaryHostname`, then direct traffic for it to the tenant front. If the import reports `activation-unknown`, inspect the tenant state and the numeric directory named by its ID before taking recovery action. An unacknowledged commit may already have activated the tenant.

If a full operator import failed after writing structured data, stop the import and run `foxwarm hosted import --profile operator --tenant <slug> --abandon`. Wait for the operator service to finish deleting it before importing again. Abandon leaves the source and any already published numeric directory intact.

## Recovery

For whole-deployment point-in-time recovery, keep a physical PostgreSQL base backup and a continuous WAL archive from that backup through the target. Back up the key-encryption keys separately from the database. After rotation, retain each old KEK for as long as a recoverable database state contains tenant keys wrapped with it. Include a matching backup of the [master-host volume](#the-master-host) if the deployment uses one.

Set deployment `blobs.gcRetentionDays` to at least the database PITR window (default: 30). `tenant collect-blobs SLUG --mark-only` starts the window for unreferenced images and artifacts. After the window, suspend the tenant, run `tenant collect-blobs SLUG` until the collectible versions are gone, and resume. S3 collection requires enabled bucket versioning and all live replicas at binary level 1205 or later before the first mark. Marking permanently requires that level to serve the tenant. Start the PITR window with the first mark; for recovery independent of PUTs dispatched by pre-upgrade writers, keep an independent copy of pre-cutover objects. A pending exact-version DELETE blocks resume; rerun collection against the same destination to settle it. Keep backup-time KEKs for every retained database snapshot, including after rotating a tenant DEK with `tenant rotate-dek SLUG`.

For S3, retain the object bytes and keys that the database referenced throughout the recovery window. The operator can permanently delete every version of an Agent object after its last file reference is removed. Bucket versioning alone cannot recover that file. Keep an independent copy outside the operator’s deletion authority, or enforce retention the operator cannot override. Versions held in the live bucket can continue to count against the tenant’s storage allowance.

Rehearse in an isolated environment with a fresh database, bucket and volumes. The database records the S3 endpoint URI and bucket name for Agent-file inventory. Inside the recovery environment, map that same URI and bucket name to **separate storage**, with credentials scoped to the recovery destination. Never connect the restored operator or replicas to the live bucket. Isolate ingress, the replica mesh, Nodes and outbound connections before starting services: restored timers and channels can resume work.

Before restoring public ingress, reconcile each restored active custom domain with current DNS ownership and its intended tenant. Recovery can reinstate a binding removed after the recovery point; remove stale aliases and require a fresh challenge for any uncertain assignment.

If the deployment uses executable Providers, keep their definitions and backing-store mounts disconnected from restored replicas and the operator. This includes drivers available implicitly to the operator-profile tenant and the operator’s Provider deletion worker. Database recovery rewinds tenant ID allocation and the Provider namespace ledger; it does not rewind external Nodes, files, jobs or retirement fences. An ID missing at the recovery point may have been used later in the live store. Reconnect a driver only after reconciling its store, retirement records and tenant ID history with the restored database. Use isolated copies for the rehearsal.

Replay WAL to the chosen point and restore the corresponding object bytes as the current contents at their recorded keys. Start the matching application build and sign in. Read Session history and open a large Agent file that was deleted from the source after the recovery point. Confirm a later change is absent, and exercise a recovered credential against an isolated test service. Repeat with the backups and access controls of the deployment you intend to recover.
