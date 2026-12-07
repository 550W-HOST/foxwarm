# Unit: Session manager bootstrap, admission, and catalog publication

Files: `dotnet/Foxwarm/Sessions/SessionManager.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Names.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Bootstrap.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Admission.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Catalog.cs`

## Purpose

Builds the Main Session manager, initializes identity/catalog/archive services, admits exact Session lifetimes, and publishes owners only after authority recovery succeeds.

## Local recovery failure boundary

The approved startup goal (2026-10-28) is to leave an unreadable or invalid Session unavailable while healthy owners, HTTP/WebUI and channels can start. Normal recovery catches only the typed pre-activation Session-local reader failure. Catalog/Archive/identity inconsistencies and strict recovery-save failures still propagate; a post-rename save failure retains `AuthorityCommittedException` and its published JSON/projection consequences. No failed owner is published and no empty owner or replacement queue is created. A later ordinary access retries the normal reader, so repaired files need no separate recovery registry.

This boundary also applies after legacy catalog membership has been selected: a local authority failure keeps the original projection row, does not stage that authority, and does not select an older catalog. Invalid catalog identity/membership and catalog publication failures retain their global semantics. The [catalog owner](./session-catalog-schema.md) retains source-candidate parsing and selection.

Native exec registration remains independent. A failed recipient cannot acknowledge a completion; ordinary reconciliation retains its retry path, and healthy deadline/queue recovery continues. Existing exec expiry semantics are unchanged. Full pre-selection inspection belongs to the [upgrade path](./session-upgrade-inspection.md), not ordinary startup.

## Stable methods and callers

`LoadMainHostAsync` validates startup evidence, runs the shared fixed [SQLite-only Archive migration](./archive-message-store.md#legacy-migration-and-jsonl-export), without bootstrapping no-source catalog branches or presentation aliases ahead of their directional identity owner, then performs identity/catalog initialization and owner loading before Vector starts. Physical legacy files retain exact catalog parent metadata if an earlier accepted cold load already retired Source metadata without importing Archive branches. Admission resolves identity, calls `PersistentSessionAuthorityStore.LoadAsync`, distinguishes null store result from cataloged missing-authority, applies `RecoverBusySnapshot`, strict-saves recovery, then publishes the owner. Catalog helpers expose Main identity/topology/presentation query/publication callbacks; presentation changes keep live parent fields aligned with the Main catalog before owner state notifications.

Startup admits the indexed busy/queued/managed-pending recovery set plus independently registered native exec owners. Wait presence alone is not a recovery candidate, matching reference `loadSessions` catalog stubs and `resumeBusySessions` selection. All catalog members still participate in deadline initialization. A separate `RecentWaitIds` query initializes liveness observation only for wait-bearing catalog rows whose activity is within 24 hours, using the existing indexed `recent_rank` cutoff before returning candidate IDs. The complete catalog read for binding validation and unrelated recovery remains unchanged. Only a due timeout, age-eligible bounded liveness diagnostic, ordinary timer delivery or other semantic event admits its target. Input-backed, legacy passive and progress-backed dependency waits remain cold through list, by-ID projection and summary queries. The JSON owner remains authoritative when an event is admitted; stale catalog projections do not replace its wait or queue.

Normal Main startup reports bounded outcomes from its existing Vector mode/readiness, already loaded catalog rows, required/admitted Session owners and exec registry count. It does not load additional histories, scan retained exec directories or claim that Vector readiness means historical backfill completion. Non-Main `LoadAsync` does not add these normal-start summaries. A Main host passes its startup timeline to `LoadMainHostAsync` and its shutdown timeline to `ShutdownAsync`/`DisposeAsync`; each step marks it once ([restart phase timings](./dotnet-webui-logs.md#restart-phase-timings)).

## Contract and side effects

`CreateAsync` and omitted-name `CreateNamedAsync` share the ordinary named-lifetime owner. Automatic names use local calendar month/day plus the first five base-36 fractional digits of one random sample (`MMdd_...`), not a GUID or UTC date. Exact short fractions remain short; zero has an empty fractional suffix. Automatic allocation checks the exact target Agent namespace and skips live, alias and retained Archive identities without a fixed attempt cap. Explicit names are never replaced with automatic names and do not retry collisions. Existing identities and Archive rows are not renamed.

Fresh ordinary creation materializes memory only for a concrete model; a virtual route or an empty model catalog defers its snapshot until actual leaf selection. It starts empty history/queue, fresh cache identity and raw default model/effort, without a parent, display name or cwd. Named/tool/child callers supply their own established selection and inheritance inputs through the same creator. New lifetime leaf names use a fixed ASCII alphabet; hydration and retained identity lookup do not apply this restriction retroactively.

The constructed manager pins independent journal and Archive data-root writers without opening their connections before startup evidence validation. `BeginShutdown` closes manager/runner admission synchronously and fences future timers/wait producers without tearing down effects dependencies. `ShutdownAsync` also invokes this boundary, drains accepted exact turn owners, finishes accepted publications and foreground wrappers, then cancels/drains independent planners before ToolScript/executor/MCP/Node/WebSocket teardown and final ordered saves. A creation already accepted at closure can publish only a fenced runner. [Accepted script timer slices](./tasks-timers.md#owner-bound-toolscript-timers) also drain before service teardown, including narrow cold-owner admission/publication with a fenced runner; this does not reopen general admission or borrow a model turn. Journal and Archive leases remain pinned through accepted saves and are released by disposal after successful shutdown. A failed foreground drain does not run dependency disposal; the shared host owns forced termination. See [Main-local lifecycle shutdown](../threads/session-lifecycle.md#d-lifecycle-main-local-shutdown).

The final save phase visits every admitted, non-retired owner, including read-only and idle owners. It never hydrates cold catalog entries. Up to four owners save concurrently through their individual strict lanes; shutdown waits for these writes, including their catalog publications. This final snapshot also persists hot state left by an earlier failed best-effort save.

A disposed manager, including one that loaded owners and ran turns, must become collectable: nothing process-wide may keep it reachable, so a process can construct and retire many managers. Process-wide objects created inside a manager's async flow capture that flow's `AsyncLocal` scopes (turn, admission, deletion and similar), which reference the manager. Microsoft.Data.Sqlite connection pools are such objects: a pool is process-wide per connection string and its prune timer captures the execution context of the first open. Manager-owned SQLite connections therefore use `Pooling=false`; an owner that pools deliberately clears its pool on disposal, as the catalog's read-only readers do.

Stale busy recovery clears busy fields and stopping, adds one deduplicated resume event, saves strictly, and only then publishes. New `session-resumed` system wrappers use the attribute order `kind`, `type`, `hint`, `time`; trailing-event recognition accepts retained wrappers regardless of attribute order and does not rewrite them. Stopping-only admission rejects. The catalog cannot reconstruct semantic JSON history or authorize a missing registered lifetime.

Admitted owners publish bounded local list projections on owner state/message events. Agent binding clear also recaptures affected admitted owners before topology invalidation, because effective placement can change without a Session authority mutation. It does not admit cold catalog members or rewrite retained selection/cwd.

`CaptureLocalProjection` carries the common transient runtime only while the owner has active/waiting/queued/compaction work. Independent background compaction therefore remains visible even with idle foreground state. Visible-signature comparison and ordinary overlay removal retain their bounded lifetime; idle runtime objects are not retained merely to differ from catalog rows. Catalog-only fallback never hydrates all Session histories. Agent removal uses that complete catalog rather than `Owners()`; its bounded membership-changing admission is described in [lifecycle and identity](./session-manager-lifecycle-identity.md#agent-deletion-callers).

## Construction seams

Normal construction does not read filesystem fault controls or write admission traces. Tests observe actual reads through `AdmissionReadObserved` and coordinate cold reads/publication through the existing internal callbacks. Optional internal authority-stage and canonical-append constructor callbacks forward to the existing persistent-store seams, using the store's current ID after identity rebind. They do not add configuration, environment controls, operation-kind state or a replaceable store factory. Ordinary Main supplies neither callback.

## Design decisions

### D-session-restart-recovery

Busy-session restart recovery queues a self-closing current `kind="event" type="session-resumed"` wrapper with the restart-resume hint and source-boundary time. Dedup recognizes only that parsed current wrapper identity, not legacy raw text. Managed-owner wakeup dedup likewise parses its current wrapper and matches managed session ID plus pending count while ignoring time, body, and attribute order; a changed count is a new wakeup.

## Tests

`SessionCreationParityTests` covers normal tool creation with the correct policy, parent and presentation. `SessionAdmissionTests` retains dormant missing/stopping/busy recovery. `SessionUpgradeCompatibilityTests` covers required/cold failures, Worker cursors and recovery saves.

External runtime recovery is owned by [Claude Code Sessions](./session-claude-runtime.md): a valid pre-first-launch Busy/`new` checkpoint stays `new`; initialized unfinished checkpoints become interrupted. Neither starts automatically during bootstrap. Explicit continuation handles known queued or already committed input without manufacturing external identity or replaying unknown submissions.
