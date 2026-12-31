# Unit: Hosted database access, schema and fencing

Files: `dotnet/Foxwarm/Hosted/Schema/Migrations/1309_approval_rules.sql`, `dotnet/Foxwarm/Hosted/Postgres/PgDatabase.cs`, `dotnet/Foxwarm/Hosted/Postgres/TenantDb.cs`, `dotnet/Foxwarm/Hosted/Schema/SchemaMigrator.cs`, `dotnet/Foxwarm/Hosted/Schema/Migrations/0001_foundation.sql`, `dotnet/Foxwarm/Hosted/Schema/Migrations/0003_cluster.sql`, `dotnet/Foxwarm/Hosted/Schema/Migrations/0005_fence_schema.sql`, `dotnet/Foxwarm.Tests/Hosted/ClusterSchemaTests.cs`, `dotnet/Foxwarm/Hosted/HostedBootstrap.cs`, `dotnet/Foxwarm/Hosted/HostedCli.cs`, `dotnet/Foxwarm.Tests/Hosted/TenantDbTests.cs`, `dotnet/Foxwarm.Tests/Hosted/TenantTableIsolationTests.cs`, `dotnet/Foxwarm.Tests/Hosted/SchemaTests.cs`, `dotnet/Foxwarm.Tests/Hosted/SchemaLint.cs`, `dotnet/Foxwarm.Tests/Hosted/HostedSourceRulesTests.cs`, `dotnet/Foxwarm.Tests/Hosted/Fixtures/PostgresServer.cs`, `dotnet/Foxwarm.Tests/Hosted/Fixtures/PgTcpProxy.cs`, `dotnet/Foxwarm.Tests/Hosted/Fixtures/S3Server.cs`, `dotnet/Foxwarm.Tests/Hosted/S3ServerTests.cs`, `scripts/test/acquire-hosted-fixtures.sh`
Secondary files: `dotnet/Foxwarm/Foxwarm.csproj`, `dotnet/Foxwarm/Program.cs`, `dotnet/Foxwarm/Hosted/Licenses/Npgsql-LICENSE.txt`, `dotnet/Foxwarm.Desktop/Foxwarm.Desktop.csproj`, `dotnet/Foxwarm.Desktop.Mac/Foxwarm.Desktop.Mac.csproj`, `scripts/test/run-tests.mjs`, `scripts/test/hosted-managed-selection.test.mjs`, `.github/workflows/tests.yml`

## Purpose

Hosted mode keeps a tenant's state in PostgreSQL instead of the data directory. One replica owns a tenant at a time, under a lease with an epoch (design U17). This unit owns the parts every hosted store shares:

- the build switch and the client package;
- the connection pool and the only transaction helper;
- the schema migrator and its compatibility fence;
- the rules every tenant table follows, and the database-side write fence;
- the test fixtures.

The store implementations, the lease monitor and the hosted startup build on it.

## Contracts

### D-hosted-build-switch

**User decision (2026-12-16).** `FoxwarmHosted` defaults to `true` so development and CI exercise the hosted backend. [Release packages](./release-packages.md) for all server platforms (managed and native), Desktop and the file-mode container use `false`. Only the hosted deployment targets (`hosted` and its `master-host` counterpart) select `true` for distribution.

- Enabled builds include `FOXWARM_HOSTED`, the `Hosted/` sources and embedded migrations, Npgsql, the AWS SDK and their notices, and the operator and accounts pages.
- Disabled builds omit those resources. Requests to start a hosted runtime or use its CLI commands report that hosted mode is unavailable and exit 2.
- Code outside `Hosted/` reaches hosted types only under `#if FOXWARM_HOSTED`.
- `Yarp.ReverseProxy` and its notice (`Licenses/YARP-LICENSE.txt`) are in every build, because [Node HTTP previews](./node-previews.md) proxy through it in file mode too; the preview feature stays off until a preview domain is configured.

### Build implementation

`Program.cs` uses the switch to select process and command entries. Runtime behavior comes from the [capability profile](./hosted-capabilities.md#d-capability-profile), [storage context](./storage-context.md) and [HTTP authentication](./host-runtime.md#stable-methods-and-callers). Enabled builds include the [import operations](./agent-transfer-import.md#receiving-and-planning) bound in the `TransferService` constructor.

Npgsql is pinned to 10.0.4. Npgsql 11 requires `Microsoft.Extensions.*` 11, which is above the ASP.NET 10 shared framework.

### D-hosted-write-fence

**Derived from the approved P1 plan (2026-11-26, C1).** A write of a replica whose lease is no longer current can't commit. That holds also for code that bypasses the helper.

- **Every tenant write transaction sets the GUCs `foxwarm.tenant` and `foxwarm.epoch`.**
  - `TenantDb.Write`/`WriteAsync` sets them with `set_config(…, true)`, which makes them transaction-local.
  - In the same round trip, it checks that the lease row is `active`, unexpired and at this epoch, locking it `FOR KEY SHARE`. That check gives a clean `TenantFencedException` before any work.
  - The synchronous `Write`/`Read` run these setup statements one command at a time (`PgTx.ExecuteInline`) instead of as a batch. Npgsql sends a multi-command batch from a thread-pool task even in a synchronous call, so callers blocked on a lock around synchronous writes can starve the pool and leave the sending thread waiting for its own send until the command timeout. Synchronous store code with several statements uses `ExecuteInline` for the same reason.
  - On asynchronous request paths, do not wait synchronously on a gate whose holder does synchronous Npgsql I/O. On Linux even a synchronous socket read needs a pool thread to deliver its completion. If all workers block behind the holder, its transaction can idle until PostgreSQL closes it (`25P03`). Catalog publication, presentation writes, list queries, and Task requests await their store gate and the physical transaction's statement slot; short synchronous calls within the holder reuse its transaction. Post-commit verification awaits a fresh read slot after releasing the original one.
- **Positional parameters.** `PgTx` and its SQL helpers bind values to `$1…$n` in order. To bind an array as one value, pass `[ids]`. A lone covariant array such as `string[]` in place of the parameter list raises `ArgumentException`; to bind its elements separately, construct an `object?[]` (e.g. `[.. ids]`).
- **Every tenant table has the statement-level `BEFORE INSERT OR UPDATE OR DELETE` trigger `foxwarm_fence()`.**
  - Migration 0005 pins the nested fence functions to `pg_catalog`, the installation schema and `pg_temp`, in that order. The lease relation and inner fence call name the installation schema explicitly. The reader-version and three wake-up definer functions use the same path and qualify both their lease check and the relations they update.
  - It repeats the check with the same lock (`foxwarm_require_lease()`) and raises SQLSTATE `FW001`.
  - The runtime role's cluster-table writes through `SECURITY DEFINER` functions (`foxwarm_raise_reader_version` and the wake-up functions of [cluster tables](#d-hosted-cluster-tables)) run the same check.
  - The helper maps `FW001` to `TenantFencedException` and raises `TenantDb.Fenced`, which the lease monitor uses to fence the runtime at once.
- **Takeover and renewal.**
  - A takeover selects the lease row `FOR UPDATE` before raising the epoch. It therefore waits for every in-flight writer of the old epoch, and none can commit after it.
  - The owner's renewal updates only non-key columns (`expires_at`). `FOR KEY SHARE` doesn't conflict with that, so renewal never queues behind long write transactions.
- **Timeouts.** Each transaction also sets a transaction-local `statement_timeout` (15 s) and `idle_in_transaction_session_timeout` (10 s). The server then ends a partitioned owner's transaction on its own, which bounds how long it can delay a takeover ([self-fence](./hosted-runtime.md#d-hosted-self-fence)).
- **Reads** (`Read`/`ReadAsync`) set only the tenant, run `READ ONLY` (`REPEATABLE READ` with `snapshot: true`), and need no lease.
- **Closing.** `Close()` makes the helper refuse every later transaction. Self-fencing uses it.
- **Statement cap (plan §7.2).** A `TenantDb` runs at most `maxInFlight` transactions at once (default 8), each holding one pooled connection; every physical transaction takes a slot, and further ones wait. A transaction body never opens a second transaction on the same helper: that would wait for a slot or a connection its own transaction holds, so it is refused (`InvalidOperationException`). A body reads through its `PgTx`; a reader another store's body calls (catalog lookups from the Task store's reference canonicalization) uses `ReadOrJoin`, which joins the transaction the current flow runs in; on its own, a reader of several statements asks it for one snapshot (`ResolveMany`). The marker ends with the transaction: work a body started and left running is outside it afterwards and takes its own slot. Work started inside a body that calls the helper while the body still runs is refused too. A lost commit is verified in a transaction of its own after the failed one's slot and connection are given back. The limit is a constructor input: the lease acquisition carries the tenant’s `dbStatements` override for its runtime.
- **Lease data sources.** `PgDatabase.Renewal` (one connection, the periodic renewal batch only) and `PgDatabase.Control` (two connections: retries, acquisitions, wake-up reads, releases) are a replica's own pools ([grant renewal](./hosted-runtime.md#d-hosted-grant-renewal)). Tenant traffic never uses them.
- **Listener connection.** `PgDatabase.OpenListenerAsync` opens the one unpooled `LISTEN` connection of a multi-tenant replica (`foxwarm-listen`, TCP keepalive at the renewal interval); its owner reconnects with backoff and treats every subscription as an invalidation.
- **Placement lock (0004).** `foxwarm_lock_lease_for_placement` (`SECURITY INVOKER`, the lease table qualified with the installation schema, `pg_temp` last) locks the lease row `FOR NO KEY UPDATE` before a `tenants` update that changes `profile` or `pinned_role`, so placement edits and grants are serialized on that row (D-hosted-placement).

### D-hosted-tenant-tables

**User decision U5(a) (shared schema, `tenant_id`, RLS), with derived rules.** Every table in the schema is either one of the cluster tables or a tenant table. The cluster tables are `tenants`, `replicas`, `tenant_leases`, `schema_migrations`, `schema_info`, `tenant_hostnames`, `tenant_wakeups`, `provider_grants`, `operator_documents`, `operator_credentials`, `tenant_auth`, `operator_deletions`, `operator_provider_namespaces`, `operator_object_receipts`, `operator_domain_challenges`, `operator_blob_gc`, `operator_transfers`, `tenant_platform_spend`, and the [account tables](./hosted-accounts.md#database-boundaries) ([platform spend](./hosted-platform-models.md), [cluster tables](#d-hosted-cluster-tables)).

`operator_transfers` is the private cluster queue for [portable transfers](./agent-transfer-export.md#retention-and-cleanup). Migration 1303 adds the three fenced tenant relations and a transaction-local exception to the binary-level check only for the schema owner's ownerless maintenance lease. Real serving grants and runtime callers still pass that check.

**A tenant table has:**
- a non-null `tenant_id integer` defaulting to `current_setting('foxwarm.tenant')`;
- a primary key, and every unique index, starting with `tenant_id`;
- `ENABLE` and `FORCE ROW LEVEL SECURITY`, with a policy (`USING` and `WITH CHECK`) on the current tenant;
- the fence trigger;
- the runtime role's grants.

Migrations create these by calling `foxwarm_tenant_table(table, privileges)` right after `CREATE TABLE`.

Migration 0403 adds [granted ToolScript runs](./hosted-tasks-and-toolscript.md#toolscript-run-records) outside the namespace of older readers.

Migration 0402 adds the [proposal, review and fact ledgers](./proposals.md#store) under the ordinary tenant-table contract without raising the binary reader floor.

**Collation.** Every collatable column of every table uses `"C"`. Ordering and keyset paging then match the SQLite stores' byte order.

`SchemaLintTests` checks all of these on the migrated schema, using the catalog queries in `SchemaLint`.

**No foreign key to `tenants`.** A tenant table doesn't declare `REFERENCES tenants (tenant_id)`, and no deletion cascades from `tenants` (`ON DELETE CASCADE`). The `tenant_id` default and the RLS policy already bind each row to its tenant. `SchemaLint` doesn't check this rule yet.
- **Lock order.** A foreign-key check locks the referenced `tenants` row `FOR KEY SHARE`, but a tenant write already holds the lease row `FOR KEY SHARE` from `TenantDb`. The operator and placement changes lock the tenant row `FOR UPDATE` first and the lease row second, so such a write could deadlock with every suspend, delete or placement change.
- **Deletion.** Tenant rows are removed in bounded chunks by the operator's sweep over `foxwarm_deletion_tables()`. A cascade would delete them all in the one statement that removes the `tenants` row.
- Cluster tables keyed by tenant, such as `tenant_leases`, `tenant_auth` and `operator_deletions`, may reference `tenants`.

**Roles.** The runtime, operator and accounts roles are recorded in `schema_info` (`app_role`, `operator_role`, `accounts_role`). All three must exist before migrating and must differ; later migrations must name the same roles. An older database records new roles on its next migration. The accounts role can have `NOLOGIN` until the separate [accounts service](./hosted-accounts.md) is enabled. The runtime role has DML only on tenant tables and isn't the table owner, so forced RLS applies to it. The operator role has no grant on tenant tables. The migrating role owns the schema. Migrations read the role names from the transaction settings `foxwarm.app_role`, `foxwarm.operator_role` and `foxwarm.accounts_role`.

### D-hosted-cluster-tables

**Plan §3.1 and §6.3 (P2), coordinator-confirmed.** Cluster tables have no row-level security. The runtime role only reads them, except the P1 writes the replicas need (registering in `replicas`, acquiring and renewing in `tenant_leases`), and it can't read `operator_credentials`, `tenant_auth`, `operator_deletions`, `operator_provider_namespaces`, `operator_object_receipts`, `operator_domain_challenges`, `operator_blob_gc` or `operator_transfers` directly. A compromised tenant runtime therefore can't change tenants, hostnames, grants or operator documents. The operator role owns those writes.

- **`tenants`.** `name` is the slug: the public identity, immutable (`foxwarm_tenant_slug_immutable`, SQLSTATE `FW002`), and a DNS label for tenants created from now on (the check is `NOT VALID`, so existing P1 names stay). `state` adds `deleting`. New columns: `profile` (`hosted`, `operator`), `pinned_role` (null or `master-host`), and the operator's `settings` and `limits` objects.
- **`replicas`.** `replica_id` stays the per-boot lease owner. `name` is the stable logical name it was made from (`ReplicaRegistry.LogicalName`), written at registration. New columns: `mesh_address`, `draining`, `capacity`; `role` is `general`, `master-host` or `operator`.
- **`tenant_leases`.** `draining_since` is the routing drain flag. It isn't part of `foxwarm_require_lease`, so a draining owner keeps writing and renewing. Acquisition and release clear it. `deletion_epoch` is the epoch a deletion took the row at. The runtime role can update the ownership, timing, drain and placement-request columns directly. Runtime changes to the crypto gate, DEK wake-up and installation reader floor go through lease-checked functions.
- **`tenant_hostnames`** maps lowercase hostnames to tenants, with at most one `primary` per tenant; `custom` holds [active aliases](./hosted-operator.md#custom-domains).
- **`tenant_wakeups`** holds one row per tenant: `due_at`, the due `occurrence` carried through activation, and the failed-start backoff (`next_attempt_at`, `attempts`). The runtime role writes only its own row, under its current lease epoch, through `foxwarm_set_wakeup(due, occurrence)` (which also clears the backoff), `foxwarm_clear_wakeup()` and `foxwarm_wakeup_backoff(next_attempt, create)`. An activation never deletes the row ([generations](./hosted-runtime.md#d-hosted-generations)).
- **`provider_grants`, `operator_documents`, `operator_credentials`**: Provider grants with quotas, ceiling policies and profile overrides (global or per tenant), and operator token hashes. Operator token issuance is migration-role only. `operator_provider_namespaces` holds the [Provider retirement obligations](./hosted-provider-tenancy.md); a runtime registers its own through a lease-checked function. `operator_deletions` stores operator-only SQL/S3 cleanup progress at the deletion epoch. `operator_object_receipts` survives tenant removal until the delayed namespace recheck has observed a fresh empty listing; it is private to the operator. `tenant_auth` holds setup and access verifiers; the runtime uses only the scoped, fenced functions described in [tenant login](./hosted-operator.md#tenant-lifecycle-and-login).
- **Signals.** Statement triggers send `NOTIFY foxwarm_tenants` when hostnames or routing-relevant tenant columns change (not on a reader-version raise), and `NOTIFY foxwarm_operator` when operator documents or Provider grants change.
- **Reader floor.** Migration 0003 is expand-only (floor 1). It can't fence P1 binaries out, because their schema level (0701) is above any floor a 0003 migration may declare; the P1→P2 cutover is coordinated instead.

### D-hosted-schema-fence

**Derived from design §8.3.** Schema changes run only through `foxwarm db migrate`, never implicitly at replica start.

- **Migration files.** Each migration is an embedded `NNNN_<name>.sql` resource whose first line is `-- reader-floor: N`.
  - N is the lowest binary schema level that can still run against a database with this migration applied. `SchemaMigrator.Parse` requires `1 <= N <= version`.
  - An expand-only migration declares the floor its own change needs, normally 1, not the latest floor of the cluster. Older binaries stay fenced by the floors of the earlier migrations they don't know. This matters for a low-numbered migration merged after higher versions: it can't declare a floor above its own version.
  - The binary's level is its highest migration version. A migration that later binaries must be told apart by, such as one behind a per-tenant serving gate (`min_reader_version`, as with 1205), takes a version above the current highest migration. A lower number leaves the level unchanged, so binaries with and without it would report the same level. The additive [catalog v4 column](./hosted-session-catalog.md) has floor 1; it does not raise the installation reader level. Scripted Agent rule layers raise that separate, tenant-specific floor to 3 through the installation document.
- **Applying.** The migrator applies missing versions in version order, each in its own transaction under `pg_advisory_xact_lock`. Version numbers are reserved per track and may merge out of order.
  - Migration SQL runs without a client command timeout, since building an index on a large table can take minutes. The tenant `statement_timeout` doesn't apply to it, but tenant writes that wait for its table lock keep theirs.
  - Each applied migration is recorded with its SHA-256 and reader floor.
  - A changed applied migration is refused.
  - Migration changes the schema only. The operator creates new tenants, their primary hostnames and their initial lease rows; assigning a primary hostname to an existing tenant preserves its database identity.
- **Replicas refuse to run** (`SchemaMigrator.RequireCompatibleAsync`, exit 78 at the entry; [replica lifecycle](./hosted-runtime.md#d-hosted-replica-lifecycle)) when any of these holds:
  - a migration of this build is missing;
  - an applied migration differs from this build's;
  - an applied migration unknown to this build has a reader floor above this build's level.

### D-hosted-bootstrap

**Derived.** Hosted settings come from environment variables, read before any store opens.

- **Variables.**
  - `FOXWARM_MODE` is `file` (the default) or `hosted`; any other value is an error.
  - `FOXWARM_TENANT` is the tenant name, default `default`.
  - `FOXWARM_APP_ROLE` is the runtime role for migrations, default `foxwarm_app`; `FOXWARM_OPERATOR_ROLE` the operator role, default `foxwarm_operator`; `FOXWARM_ACCOUNTS_ROLE` the accounts role, default `foxwarm_accounts` (`db migrate --app-role`, `--operator-role`, `--accounts-role`).
  - `FOXWARM_DATABASE_URL` is the runtime connection.
  - `FOXWARM_MIGRATE_DATABASE_URL` is the schema owner's connection; it falls back to the runtime URL.
- **Secrets.** The URLs also accept a `_FILE` form naming a mounted secret. Setting both forms is an error.
- **Connection strings** are Npgsql keyword strings or `postgres[ql]://` URLs.
- **Exit codes.** `foxwarm db migrate` and `foxwarm db status` exit 78 for bootstrap and schema refusals, and 2 for usage errors.

## Tests and fixtures

- **Fixture classes.** Hosted test classes carry `[Trait("Backend", "postgres")]`.
- **`PostgresServer`** starts one disposable cluster per test process, selected by one of two variables, both read only in the test assembly:
  - `FOXWARM_TEST_PG_PREFIX`: an extracted PGDG prefix. The fixture runs `initdb` under a short `/tmp` path with a Unix socket only, SCRAM authentication, durability settings off and a watcher that removes it when the test process ends.
  - `FOXWARM_TEST_PG_URL`: an existing server with a superuser.
- **`PostgresServer` setup.** It creates non-superuser owner, runtime, operator and accounts roles and migrates a template database once.
- **`HostedTestDatabase`** gives each test its own copy of the template.
- **`PgTcpProxy`** is a loopback proxy whose directions can be held or severed, which simulates partitions and lost `COMMIT` replies.
- **`S3Server`** (classes with `[Trait("Backend", "s3")]`) runs one VersityGW per process with its POSIX backend under a short `/tmp` path, root credentials passed through the environment, and an ephemeral loopback port. It is selected by `FOXWARM_TEST_VERSITYGW`, or by `FOXWARM_TEST_S3_URL` with its key variables; each test takes its own bucket name.
- **Runner and CI.**
  - Without its fixture, `scripts/test/run-tests.mjs managed` excludes `Backend=postgres` or `Backend=s3` and prints a "… batch not run" notice.
  - Each `managed-hosted` [CI shard](./test-runner.md#commands) gets both servers through `acquire-hosted-fixtures.sh`, which downloads pinned packages with SHA-256 checks: PostgreSQL from the permanent PGDG archive, VersityGW from its release. Together they cover `Backend=postgres|Backend=s3|Backend=neutral`; the neutral rerun is in [hosted runtime](./hosted-runtime.md#tests).
- **What the tests cover.**
  - `TenantDbTests`: epoch fencing, expiry, trigger fencing of raw writes, RLS separation, takeover waiting for in-flight writers while renewal doesn't, lost-commit verification, retries, read-only reads, statement timeout, `Close`.
  - `TenantTableIsolationTests`: checks its row fixtures against every non-cluster relation in the migrated catalog. Using the runtime role, it inserts into each actual table, reads zero rows as a second tenant, rejects the second tenant's explicit insert for the first (`42501`), and rejects a stale epoch at the table's own trigger (`FW001`). The owning tenant can still read the original row.
  - `SchemaMigratorTests`: idempotent and concurrent migration, the reader-floor fence, refusal of changed migrations and of a different runtime role.
  - `SchemaLintTests`: the lint rules on the real schema and on nonconforming examples; the cluster-table rules (no RLS, runtime role read-only except the listed writes) are part of the same lint.
  - `ClusterSchemaTests`: the runtime role can't write `tenants`, `tenant_hostnames`, wake-ups, grants or operator documents, or read credentials, while the operator role can and can't read tenant data; slug immutability and DNS labels; one primary hostname; the signals; the wake-up functions under the current lease only, kept through activation, backoff, clear; the lint on a nonconforming cluster table; recording and refusal of the operator role.
  - `ClusterSchemaTests.ProviderNamespaceRegistrationAndRetirementHaveSeparateDatabaseRights` exercises the namespace ledger as the two database roles: current-lease registration through the helper, stale-epoch refusal, no direct app-role access, and operator reads, retry updates and deletes without insert or destination-edit rights.
  - `HostedSourceRulesTests`: keeps Npgsql inside `Hosted/`, and connections and transactions inside `PgDatabase`, `TenantDb`, the migrator, the lease and the replica registry.

## Open Questions

- A cross-store unit of work over `TenantDb` (one transaction spanning several stores) has no P1 consumer (plan C2). Its sketch stays in the storage-context unit.

`TenantDbTests.SingleConnectionIsReboundAfterAnAbortedWrite` exercises tenant rebinding on the same PostgreSQL backend after rollback and cancellation.
