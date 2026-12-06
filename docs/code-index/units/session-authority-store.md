# Unit: Persistent Session authority store

Files: `dotnet/Foxwarm/Sessions/Turns/PersistentSessionAuthorityStore.cs`

## Purpose

File implementation of `ISessionAuthority`, opened through the [Session authority backend](./storage-context.md). Bridges an ordered `SessionSaveLane` to the two durable authorities: active Session JSON and immutable Archive SQLite. It also hydrates cold owners and publishes Main-owned catalog projections.

## Stable methods and callers

- `CommitAsync` validates a bound snapshot, writes active JSON, then awaits `PublishProjection`.
- `CommitCanonicalAppendAsync` validates, admits exact Archive message rows, prepares/validates/streams authority UTF-8 to a temporary file while persistence is pending, awaits the Archive commit, then publishes active JSON, rolls back only rows inserted by a failed pre-rename attempt, and publishes the projection after JSON publication.
- `CommitCompactionAsync` performs the corresponding Archive block/message write followed by active JSON write and inserted-row rollback.
- `LoadAsync` reads only the bound Session JSON through the shared read-only `SessionAuthorityReader`, then externalizes image parts. Missing authority with existing Archive rows is a typed local unavailable error; Archive access errors remain global. When both JSON and Archive are absent it returns `null`; the caller still decides whether that lifetime is creatable. `SessionManager.Admission` rejects a missing authority for an already registered catalog member instead of silently creating an empty Session.
- Snapshot-to-state preparation, the state-to-snapshot mapping and appended-message Archive records come from the shared `SessionAuthorityCodec`, so every representation stores the same value.
- `RebindIdentity`, `PersistIdentitySnapshotAsync`, and `Retire` support ordered identity moves and owner shutdown; `CheckWrite` prevents writes after retirement or failed identity authority.

Callers: `SessionSaveLane`, `SessionRegistry.LoadOrAddAsync`, `SessionManager`, and the compaction/fork lifecycle, all through `ISessionAuthority`. Tests may construct the store directly; `AuthorityPath`, `ArchivePath` and `LastDirectorySyncResult` are file-only inspection members. Consumers receive `SessionSnapshot` or catalog projection callbacks rather than the store mutating Session state itself.

## Contract and failure behavior

Load externalizes history images in an owned mutable ingress document before freezing history records. The in-memory envelope excludes the separately owned `history`, `queue`, and `meta` branches. At cold ingress `DetachDocument` reparses the envelope, metadata and each queue record independently before restore: `JsonNode.DeepClone` isolates mutations but parsed scalar elements can still share the original full authority `JsonDocument`. These bounded documents therefore cannot retain unrelated history backing arrays. Queue source/open fields, parts and prebuilt messages all originate from the detached queue record; unknown fields and scalar values remain serializable. Immutable history records retain their own existing ownership boundary, and ordinary snapshot/enumeration still shares the persistent root.

Authority saves retain complete per-Session JSON files and their supported value shape. They clone/normalize only the envelope, metadata and queue, validate that state against the immutable history count, then stream UTF-8 with `SessionAuthorityDocument.WriteTo`. Each immutable history record passes the existing message validator through a short-lived mutable view before its original `JsonElement` is written; the save never retains a full mutable history array/tree or a whole-document UTF-16 output string. Unknown state/queue/history values retain ordinary JSON serialization behavior, including prepublication failure for unwritable values. Writer buffering is flushed at record/property boundaries; an individual large value can still require a large buffer. Every save still validates and rewrites all active history. Cold loading, immutable root ownership, and catalog projection costs are unchanged. Load validates the owned normalized tree after Main context overlay, externalizes images there and freezes the records without an intermediate authority-document copy.

Accepted Archive work is always resolved, including after local JSON preparation fails. Prepublication failure compensates only the exact rows inserted by that command; exact replay rows remain untouched. Compaction admits blocks/messages together before JSON preparation. Both Archive-bearing paths finish the temporary UTF-8 file and file sync while persistence is pending, then await the committed receipt before rename. A failed prerequisite discards the complete temporary file; a streaming/validation failure discards any partial temporary file. Canonical append retains its existing non-cancellable publication behavior after admission (including completed tool effects); compaction retains its token check and pre-rename cancellation/rollback. File rename, file/directory sync and committed-failure classification are unchanged. The independent Archive and JSON authorities do not acquire cross-database atomicity.

The store is bound to one `(sessionId, agent)` lifetime. Archive writes require the exact current identity; historical aliases are read-only. Exact replay is idempotent, conflicting same-sequence payloads fail closed. Strict save, canonical append and compaction attempt the Main catalog projection after known JSON publication, including a post-rename durability failure, then report the committed error. This preserves catalog membership for subsequent ordinary WebUI ingress when projection succeeds; it does not guarantee projection success. The file seam covers errors opening/syncing the parent directory after rename (unsupported sync remains a nonfatal result), plus injected post-rename and post-sync faults. Pre-rename failure never publishes the projection. A projection failure after JSON publication becomes `AuthorityCommittedException`, leaving hot state/newer JSON intact and an older catalog projection for a later normal save. If both durability and projection fail, the committed exception retains both causes.

Atomic write-stage and canonical-append callbacks remain direct construction seams. The manager can forward them internally for owning-boundary tests; no filesystem fault protocol or operation-classification scopes select writes. A canonical callback runs after Archive enqueue and authority preparation, before awaiting its receipt and before active JSON publication; reaching it alone does not prove Archive commit.

## Design decisions

### D-session-core-authoritative-history

Per-session JSON is authoritative for full semantic Session state, including busy concurrency/recovery fields. Local busy claim/release persistence commits that authority before updating its catalog projection; a catalog postcommit failure must not roll the live owner behind already committed JSON. The Main-owned catalog may contain UI-only fields intentionally excluded from semantic state. Catalog storage and scaling are canonical in [D-main-catalog-indexed-boundary](../threads/main-catalog-storage-and-indexed-queries.md#d-main-catalog-indexed-boundary); cross-process save-before-mailbox-ack ordering is canonical in [D-process-topology-session-state-authority](../threads/process-topology-and-rpc.md#d-process-topology-session-state-authority).

## Tests

`PersistentSessionTurnTests` checks serialized concurrent ingress, pre- versus post-rename outcomes, exact-replay ownership and the missing-authority restart boundary. `SessionAuthorityContractTests` runs canonical append, compaction and rollback through both file and segmented authority implementations.
