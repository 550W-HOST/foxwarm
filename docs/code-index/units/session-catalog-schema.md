# Unit: Session catalog schema, bootstrap, and migration

Files: `dotnet/Foxwarm/Sessions/Storage/SessionCatalog.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionCatalog.Schema.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionCatalog.Migration.cs`

## Purpose

Creates and upgrades the Main-owned `state/catalog.sqlite`, defines its normalized tables/indexes/count triggers, and migrates supported TypeScript catalog/authority evidence into the current projection without making catalog fields active Session authority.

## Stable methods and callers

- `Initialize`/`Open` migrate schema versions 1/2/3 to 4, enable WAL/full sync/foreign keys, and reject unsupported versions (an older Main expecting schema version 3 fails closed when opening a v4 catalog).
- Ordinary `Get`/`Resolve` reads lease separate provider-pooled read-only connections only after initialization finishes. The writer connection remains monitor-owned; disposal clears this catalog's reader pool and later access retains the existing reopen behavior.
- `WriteGate` measures monitor wait and hold separately on SQLite write paths. A wait or hold of at least 500 ms logs the operation name and both durations after release. Per catalog, slow holders and other slow waiters each have a 30-second reporting interval. The diagnostic excludes row values and identifiers.
- `OpenListSnapshot` leases the same read-only pool for one [list or subtree response](./dotnet-webui-history-list.md). SQLite pins the WAL snapshot on the first read. That read and its revision capture share a short publication lock with commit and revision advancement, including the standalone excerpt update. Writer preparation, the rest of the read and HTTP transmission are outside that lock. A reader that starts after commit sees the change; a reader already open keeps its prior rows, counts and revision. Snapshot disposal ends the read transaction before returning the connection. The ordinary writer retains its own monitor and nested transaction reads.
- `EnsureInitialized` opens an existing catalog, migrates ordered TypeScript `sessions.json`/backup candidates, or creates an empty catalog only when authority files and Archive history are absent. `PublishNew` stages a checked database and supported authority upgrades, preserves selected source evidence, then retires the candidates.
- `NormalizeAuthority` transfers only compatibility fields from legacy catalog input, validates identity/agent/version, and validates the normalized shape through `SessionAuthorityDocument`. Historical null-parent copies and optional raw-message metadata follow the [authority compatibility contract](./session-authority-json.md). Main's context overlay writes current Catalog topology and omits null no-parent values. Admission, migration and [read-only upgrade inspection](./session-upgrade-inspection.md) share this compatibility path.
- Schema helpers define alias, parent, projection, count, and presentation-root indexes used by bounded queries.

Callers: `SessionManager.LoadMainHostAsync`, `PersistentSessionAuthorityStore.LoadAsync`, `CommittedArchiveIdentity.InitializeAsync`, and catalog source/publication tests.

## Contract and side effects

The catalog is a query projection. It may carry Main-only presentation metadata (`lastChannel`, parent/pinned/sidebar fields, busy/queue counters) that is intentionally not written into active Session JSON. A local authority failure after source membership selection retains that member’s original catalog projection and logs the shared safe diagnostic; no authority stage or empty owner is created for it. It does not cause fallback to an older source candidate. Source-candidate structural selection remains ordered. Identity conflicts and catalog publication failures retain global failure semantics. Migration failure cleans temporary stages and does not synthesize an owner from partial catalog input. Missing catalog membership is never rebuilt from an authority-directory scan; `AuthorityFiles` and `HasArchiveHistory` only distinguish a fresh root from lost membership.

The [Session brief](./session-brief.md) uses existing JSON metadata for the projected binding and the Main-owned file stamp on both storage backends.

Schema v3 adds nullable REAL request-cost subtotals and maintained known-cost and positive-contributor counts so all-unknown differs from recorded zero without scanning history. Removing or updating the last positive contributor resets the subtotal to exact zero instead of retaining floating-point subtraction residue. Migration copies only saved `stats.totalCost`; it never prices legacy tokens. See [saved USD estimates](../threads/model-request-and-streaming.md#d-model-usage-cost).

Schema v4 adds nullable TEXT column `last_reply_excerpt` to `session_catalog` as Main-only presentation metadata (first non-empty plain-text line of the latest committed model text, capped at 200 characters, never written to Session authority JSON). Upgrading v3 to v4 leaves existing rows null with no startup history scan; rows populate on their next committed model reply or lazily when an owner loads history.

## Tests

`dotnet/Foxwarm.Tests/Sessions/SessionCatalogMigrationTests.cs`; `SessionCatalogPublicationTests.cs`.

The execution-context and timer-lifecycle browser scenarios prepare post-migration catalog changes through the managed [DevTools catalog fixture](./devtools.md), not the retired TypeScript catalog reader. Timer membership snapshots use the normal host list route before shutdown.
