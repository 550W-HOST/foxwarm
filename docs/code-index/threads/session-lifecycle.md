# Thread: session lifecycle

## Overview

Cross-module mechanisms from public creation through lazy hydration, queued execution, compaction/archive lineage, parent-child/fork behavior, restart recovery, archival, and coordinated deletion. [Sessions and Agents](../behaviors/sessions-and-agents.md) owns the observable choices, initial defaults, identity/topology distinctions, and retirement consequences; this thread locates their implementation and recovery invariants.

## Creation surfaces

An administrator can [freeze an Agent for transfer](../units/agent-export.md#d-agent-export), preserving its catalog and exact owners while refusing new turns, children and forks.

- `createEmptySession(sessionId?)` is the simple public façade. It returns an existing session when present or lazily creates/saves an empty one and reports `{ session, created }`.
- Fresh concrete lifetimes materialize a concrete-model memory snapshot; fresh virtual lifetimes defer until actual leaf selection. Forks retain the copied snapshot until actual-use correction. Canonical snapshot behavior: [conditional memory snapshots](./conditional-memory-snapshots.md).
- `createSessionInAgent(options)` is the agent-aware public creation surface for a named session with display/node/model/effort/parent/prompt-file options. Its optional same-Agent main Node default and caller-specific overrides are described in [named-session Node defaults](../units/session-manager-operations.md); child/fork routing remains separate.
- `createAgentWithMainSession(options)` owns agent creation plus optional main session.
- Low-level `createSession(sessionId, sessionData)` accepts a fully constructed session object, ensures its prompt-cache key, installs it in the map, and saves it. It does **not** allocate an ID from an options object.
- `forkSession` and `createChildSession(parentSessionId, suffix, fork, options)` own fork/non-fork child creation. The WebUI fork route `POST /api/sessions/{id}/fork` takes optional `suffix` and `displayName` strings (any other `displayName` value is refused with 400 before anything is created); a name is stored on the fork at creation ([D-webui-session-display-title](../units/webui-session-list.md#d-webui-session-display-title)). A child may name another existing Agent only for a fresh non-fork lifetime.
- New Session leaf names accept only ASCII letters, digits, underscores, and hyphens. Named creation, new-lifetime generic creation, fork/child allocation, and identity-move targets enforce this before target writes. Fork suffixes use the same alphabet; a derived name must also comply, so a legacy nonconforming parent may need a legal rename before creating an append-style child or fork. Existing persisted Sessions, aliases, Archive reads, and startup hydration remain readable without applying this new alphabet to old identities; display names are unaffected.
- A new session lifetime may use an internal session ID only when the ID is absent from both live persistence and the retained archive. One non-reentrant process-wide identity lock makes check-and-commit atomic across explicit creation, automatic allocation, agent-main creation, forks/children, and internal-ID moves; nested implementation calls use private unlocked helpers rather than ambient lock ownership. Automatic allocators skip reserved IDs; explicit creation returns `SESSION_ID_ARCHIVED` for an archive-only collision.

Canonical façade and child-ID ownership: [session core façade](../modules/dotnet-sessions.md) and [child identity](../units/session-manager-lifecycle-identity.md#d-session-core-child-identity).

## Persistence and hydration

1. Startup migrations run before normal loading.
2. `loadSessions()` loads the metadata index, creates lightweight session objects, and loads channel attachments.
3. `getSession(id)` lazily loads the authoritative per-session history snapshot.
4. Hydration accepts the per-session `history` array exactly as active authority and ignores obsolete frontier fields.
5. Accessed legacy live history/queue images are lazily materialized into canonical content-addressed blob references; there is no startup-wide image migration.
6. The shared metadata file remains a main-owned presentation/list index; the per-session JSON owns full semantic state, including messages, queue, wait/managed metadata, prompt snapshot/cache key, active history provenance, and any session-worker mailbox cursor.
7. Creation-critical history and metadata writes propagate errors. A known failed creation removes its map/history/archive artifacts so the same uncommitted ID can be retried; ordinary noncritical saves retain best-effort logging behavior.

Canonical data authority: [D-session-core-authoritative-history](../units/session-authority-store.md#d-session-core-authoritative-history).

## Active turn and restart

- Queue insertion and persisted wait-state transitions live behind the session façade.
- `MessageRouter.processSessionQueue()` claims the session and runs the provider/tool loop; session core does not own that loop.
- `resumeBusySessions()` inspects metadata-only busy/queued/managed-inbox state. It clears stale busy fields and appends or deduplicates a restart event, retriggers queued work, and reclaims or wakes persisted managed inboxes/controllers. Under Session-worker placement, residual Main-local busy/queued/managed sessions are logged loudly and skipped rather than executed locally; durable mailbox intents resume through the non-fatal ensure/run path owned by [process topology and RPC](./process-topology-and-rpc.md), and residual local work runs only at the next durable Worker ingress.

Canonical turn flow: [message processing pipeline](./message-processing-pipeline.md).

### D-lifecycle-main-local-shutdown

[2026-10-16] Main closes admission on its actual local turn runner synchronously when termination begins. Channel triggers, manual continuation and finish-window reentry share this boundary. Already-selected input commits before an interrupted owner yields; unselected input remains in the existing durable queue. Accepted provider/tool work may settle while its dependencies remain available, but shutdown starts no further provider retry, tool dispatch or turn continuation at the runner's safe points.

A genuinely completed final, terminal handoff/wait or user Stop retains ordinary idle finalization. A shutdown-owned cancellation or unfinished safe-point yield instead keeps the exact owner's existing busy checkpoint, without a synthetic terminal model error. Startup uses the existing busy/queue recovery mechanism; there is no persisted shutdown marker, history-text classifier or second recovery loop. Foreground cancellation receipts distinguish process shutdown from user Stop without changing persistent exec lifetime.

[2026-12-07] At shutdown, immediately cancel each ordinary foreground provider request, including its retry backoff. Its request-only cancellation ends at result handoff: already committed segments remain canonical, an accepted final can finish its commit, and a dispatched tool keeps the existing grace and dependency joins. An unfinished request follows the busy-checkpoint recovery above. External-runtime turns, required compaction waits and independent planners retain their own lifetimes.

Dependency teardown waits for local owner drain. If accepted work does not settle within the bounded grace and cancellation phases, Main kills only its own process rather than claiming a successful drain or closing dependencies beneath an advancing runner. Native work can prevent `process.exit()` from completing. Service children retain existing IPC-loss cleanup; independent persistent user execs are not killed. Forced exit has crash-like service semantics, not a cross-Main child-exit acknowledgement: an immediate restart can overlap an old Vector child's final derived-index commit. See [Vector ownership](../units/vector-owner.md). Session-worker placement keeps its existing generation fences and supervisor drain/handback path and does not receive the Main-local runner shutdown hook.

The .NET console and optional Desktop share this composition through `MainHost`: ApplicationStopping/admin shutdown close admission, then disposal drains Sessions before ASP.NET/terminal and effect dependencies. The console and Desktop observer wait for the stopping notification without ASP.NET's implicit stop/dispose helper. .NET uses `Environment.FailFast` for an unsettled foreground drain, not a POSIX-only signal or a process-tree kill. Its independent journal/Archive writer leases remain pinned until successful owner settlement and final saves. Forced exit retains the existing crash-like Archive/JSON boundary; it is not a cross-database atomicity guarantee or a new remote-process recovery contract.

The .NET runner's cancellation phase also reaches the exact owner's active foreground ToolScript VM, including pure native computation and work previously stopped with Stop or Run queued. This is shutdown-owned cancellation after the existing grace period, not ordinary Stop preemption. Started host effects still settle before their dependencies close.

[2026-12-08] Foreground turns, accepted ToolScript timer slices and running webhook handlers drain concurrently. Closing webhook admission fails queued handlers. When the common grace expires, each scheduler cancels its running scripts' owner/source waits, VMs (including nested slices) and host calls. Join running deliveries through [timer persistence](../units/tasks-timers.md#owner-bound-toolscript-timers) or [webhook history publication](../units/host-runtime.md#d-host-inbound-webhooks) before closing dependencies. A script still advancing past the cancellation deadline follows the same Main-only forced-exit boundary.

## Context, archive, and recall

- Final usage may trigger `checkAndCompactIfNeeded`.
- Compaction plans against an exact active-history snapshot and commits only a compatible consumed prefix while retaining an appended suffix.
- CTX-BLOCK messages are rendered directly into authoritative `history`; neither archive rows nor obsolete frontier state reconstruct active history.
- Current archive appends commit only to the SQLite authority; effective reads enforce fork lineage caps, and vector indexing may lag without losing source data.

Canonical contract: [context compaction and recall](./context-compaction-and-recall.md), especially [SQLite archive authority](./archive-and-recall.md#d-context-sqlite-archive-authority).

## Child and fork lifecycle

- Same-Agent children replace an Agent `main` leaf or retain append-style IDs under a non-main parent. A fresh cross-Agent child uses the target Agent namespace as if named beneath its main leaf while retaining the actual caller as parent; cross-Agent forks are rejected before creation effects.
- Fork and child allocators skip both live and archived IDs while incrementing their suffix counters.
- `create_child_session` may supply a display name, recorded on the fresh or forked Session and persisted in the Main-owned catalog before initial message delivery; omission preserves prior unnamed-child behavior and does not turn the suffix into a display name. The new-child name does not affect its allocated ID. Creation accepts string display names verbatim (including empty or whitespace-padded strings), matching `create_session`; non-string values fail before allocation. The existing display-name update action separately trims or clears names.
- Forks copy the model-visible active history/prompt snapshot and inherit prompt-cache/archive lineage only through the fork point. New block caps follow the source’s effective [block ID high-water mark](./archive-and-recall.md#d-context-block-id-high-water), without changing the source or existing lineage caps.
- Non-fork children start a fresh model-visible prefix and cache key. The first authority commit includes the opening identity and parent or Task guidance before hot-owner admission. An initial instruction or Task assignment follows successful admission; a committed creation that cannot open reports the missed delivery.
- A model-created fork returns from its creating call in both Sessions, following [D-lifecycle-fork-dual-return](#d-lifecycle-fork-dual-return).
- User-created forks identify the user as their creator without assigning delegated work; model-created children retain task/parent instructions. Creation never appends a fabricated model confirmation. Canonical policy: [D-lifecycle-creation-origin](#d-lifecycle-creation-origin).
- Fresh cross-Agent children assemble the target Agent's default memory snapshot and do not copy the parent's custom prompt-file selection or cached snapshot. Their Node is an explicit child Node, then the target Agent's effective default, then `master`; the parent's Node is used only for same-Agent children ([placement order](../behaviors/sessions-and-agents.md#omitted-creation-settings-do-not-have-one-universal-source)).
- Forked and non-fork children resolve one [prospective pair](../behaviors/sessions-and-agents.md#prospective-model-and-effort-are-a-pair). Raw unset stays unset. The parent’s future-child settings apply to this creation only.
- [2026-12-21] An administrator's `POST /api/sessions` may carry a string `cwd`. It is the new Session's initial cwd, decided in `CreateNamedLockedAsync` where the Agent default would apply, so the `user-child-created` boundary and the first request already name it, and a committed hosted creation that returns early keeps it. Members can't send it. [2026-12-30, user decision] `create_child_session.cwd` and `ctl session create --cwd` (model and user ingress) supply the same initial cwd. All entries share `SessionCreationDefaults.InitialCwd`: trimmed, blank counts as omitted, and neither form nor existence is checked, because the Node may be offline. The directory belongs to the Node the new Session starts on, whichever rule placed it. A fork takes `cwd` as it takes `node`: explicit value first, otherwise the Agent default for its Node; it never copies the parent's cwd. `CreationCwdTests` covers both storage backends.
- WebUI `POST /api/sessions` with an optional `parentSessionId` (Sidebar `Create child session`) resolves the parent to its canonical ID, returns 404 when it is missing, and creates a fresh child of the requested Agent through `SessionManager.CreateUserChildAsync`: no copied history, no turn, and no reporting obligation. Before any input it appends a `session-boundary` marker with `event="user-child-created"`, parent/current IDs and the standard placement attributes, followed by a notice that the parent relation organizes the Session without assigning work or requiring a completion report. [Members](../units/dotnet-access-identities.md#browser-route-classification) require work access to the parent and destination Agent, rechecked before creation. Their child uses the same defaults and opening rows with a server-assigned ID.
- `/fork` calls `notifyManualForkCreated` so the parent history records the child even when no initial instruction was supplied. `/session fork` and the WebUI fork API keep their existing attachment/event behavior.

## Manual-fork event

`notifyManualForkCreated(parentSessionId, childSessionId, initialMessage?)` creates a user-role structured session event:

- metadata uses `kind="session-event"`, `event="manual-fork-created"`, current parent ID, child ID, and `(none)` when there is no initial message;
- an idle parent receives an appended durable history message with goal-reminder suppression and is not triggered merely by that append;
- a busy parent receives the same notification as a background queue item;
- an initial instruction, when supplied, is queued to the child as direct user input by the fork command path independently of this parent notice.

## Archive and deletion

- `archiveSession(id, archived)` is a presentation/lifecycle flag, not physical deletion.
- WebUI archive may optionally apply the archived flag to the backend-recomputed canonical descendant graph. Recursive archive traverses through descendants that are already archived; unarchive remains a single-session operation.
- `deleteSession(id)` clears active runtime state and pending compact work, removes the in-memory session, detaches its channels, deletes the per-session history JSON plus any legacy frontier file, rewrites metadata/channels, and publishes deletion state.
- One Main-owned deletion orchestrator serves nonrecursive WebUI delete, `/session delete`, and model `delete_session`; WebUI alone may explicitly request recursive deletion. It preflights the complete backend-recomputed selection. Any non-WebUI channel blocker or busy local target prevents deletion; busy targets receive the existing stop/queue-clear retry outcome, while an exact Worker target uses the closed interrupt/stop/handback/fence teardown before ordinary cleanup. A bounded process-local claim stabilizes the selected subtree while preparation/deletion runs by rejecting late relation/child/move commits, channel attachments, and new queue/retry/busy starts at their mutation boundaries. Cross-session model deletion additionally admits the canonical source plus target set through one operation-specific process-local conflict guard, so reciprocal/overlapping deletes reject retryably before either later call can claim or drain the other's active source; this guard does not claim the source or block its own Worker turn completion. The orchestrator revalidates graph/channel/activity state immediately before mutation and always releases both protections. Successful recursive deletion is deepest-first. Nonrecursive deletion claims and detaches surviving direct children before deleting the root instead of risking dangling parent IDs.
- Current deletion does **not** remove SQLite archive records, archive branch metadata, vector rows/checkpoints, or independent managed/ToolScript state. Those durable sources may therefore outlive the live session record.
- While any archive branch/log/committed-alias-ledger record for a deleted lifetime remains discoverable, its exact internal session ID remains reserved. Explicit named-session creation, agent-main recreation, and internal-ID moves/renames must reject that target instead of merging generations. Agent creation without a main session remains allowed because it creates no session lifetime.
- Successful internal-ID moves commit old-to-current canonical aliases only after strict live/filesystem/archive/index/metadata/channel persistence succeeds. Known failures reverse moved state and do not reserve the uncommitted target; if any reverse write fails, the pending journal remains for startup retry. The journal explicitly records `rolling-back` or `finishing` intent plus target-agent-directory ownership, so startup follows recorded intent rather than inferring it from partially persisted metadata. SQLite rows move to the target, while the one-time legacy migration canonicalizes historical JSONL payload IDs only through proven durable aliases. Old, intermediate, and current IDs remain reserved and archive-readable; the small reservation ledger remains the independent identity recovery source.
- Agent/session move and rename operations coordinate metadata, history path, relations, attachments, archive store, and vector IDs through their dedicated façades.
- Process startup does not require a live `main` Session. Default channel bindings preserve the exact configured target identity, and missing targets fail closed at channel/trigger boundaries rather than recreating an archived or absent lifetime.
- An identity move preserves the moved session's incoming `parentSessionId` when no override is supplied and rewrites direct child references from the old real ID to the target ID. The shared move façade may accept an explicit existing `parentSessionId` for intentional post-move reparenting; identity success and any later relation-write failure are reported separately rather than claiming that the committed identity move rolled back.

## Modules and units

- [image blob lifecycle](./image-blob-lifecycle.md)

## Compatibility

- Stored legacy frontier files are retirement inputs only; current hydration ignores both standalone and embedded frontier state.
- Legacy busy fields remain concurrency/recovery compatibility data while `runtimeState` is current display state.
- Existing non-main child ID chains retain append-style identity.
- Existing live sessions remain hydratable when their ID also appears in the archive. Reservation checks distinguish persisted live records from archive-only deleted lifetimes.

## Design decisions

### D-lifecycle-prefix-lineage

**Derived design; adopted for [prefix reuse](./conditional-memory-snapshots.md#d-memory-request-prefix-stability).** Keep the saved lineage separate from Session identity so forks and compaction do not discard useful cache affinity. The stored key is an implementation of that lineage; the independently selected outbound WebSocket scope below does not redefine it.

Persisted prompt-cache keys follow the model-facing prefix, not session identity. Forks and same-prefix side/compact-planning requests reuse the stored key; fresh non-fork sessions and clear operations use a fresh key; successful compaction preserves it. Only the final provider-facing `openai-ws` request key has the Session-identity/scoped derivation defined by [D-model-routing-openai-ws-prompt-cache-key](./model-routing.md#d-model-routing-openai-ws-prompt-cache-key); it does not change this persisted lineage.

### D-lifecycle-model-effort-inheritance

[Sessions and Agents](../behaviors/sessions-and-agents.md#prospective-model-and-effort-are-a-pair) owns creation precedence. `PlanCreationModel` and `ValidateModelSettings` preserve raw unset versus explicit values. New-Session timers use `TimerSnapshot` to capture the owner's current raw pair and `NormalizeTimerSettings` to revalidate at firing. A missing override follows the current catalog.

### D-lifecycle-manual-fork-event

A manual fork remains visible to the parent even with no child instruction. The parent notice is a durable session event; idle parents are not automatically triggered by the append, while busy parents queue it behind current work. [2026-12-21] The notice is not input awaiting a reply: [continuation](../units/shared-session-continuation.md) treats it as transparent, so forking an idle, finished parent does not offer Continue.

### D-lifecycle-creation-origin

**Directly selected semantic distinction.** A user fork preserves context provenance without inventing a delegated assignment or fabricated assistant acknowledgment. Creation notices implement [fresh/fork lifetime behavior](../behaviors/sessions-and-agents.md#use-an-existing-lifetime-start-fresh-or-fork) and [real handoffs](../behaviors/collaboration-and-tasks.md#do-i-need-a-child-a-task-or-a-message) separately.

[2026-10-14] User-created forks (`/fork`, `/session fork`, and the WebUI fork API) retain parent relationships and inherited history/prompt/cache/archive lineage, but their opening identifies a manual user fork and explains that the parent link records context provenance, not a work assignment or reporting requirement. They keep the structured Session identity boundary. `/fork` preserves its parent channel binding and independently queues the complete raw multiline initial message as `type: 'user'` through owner-aware durable ingress, not `sendToSession`; consumed input establishes the existing direct-user handoff boundary. With no initial message, neither the child nor an idle parent is automatically triggered. `/session fork` still switches the channel binding, and the WebUI API does not acquire a new attachment or parent notification contract. A later real parent handoff can establish a report-required boundary normally; no permanent creation-role field or history-based role inference is added.

Framework creation paths do not fabricate a model/assistant acknowledgment of understanding or waiting, including ordinary forked children and task-linked children. Fresh/model-created children keep their applicable task/parent guidance. Inherited history remains unchanged, including existing model rows; existing history and Archive are not rewritten. Necessary synthetic tool responses that complete inherited tool-call pairs, structured user/system identity notices, actual provider replies, command replies, and transport acknowledgments retain their own behavior.

### D-lifecycle-fork-dual-return

**User decision (2026-11-02).** `create_child_session(fork: true)` behaves like a process fork: the creating call returns once in the parent and once in the child, and each result states which Session the model is. The parent result keeps the `Child session created:` prefix and says it is the parent. The child's copied tail closes the exact creating call (matched by call ID) with its own child result, which also says that the call's `currentSessionTurnAction` applies only to the parent; sibling calls in that batch say they run only in the parent.

The child sees the creating call, including `message`, so that message is not delivered again. With a message and no Task, the child records the same report-required handoff boundary that parent delivery would have set and continues its copied turn immediately. Without a message or Task it stays idle until it receives a message; it does not start on inferred intent. A Task-linked fork still receives its normal assignment delivery, without the visible message appended. When the child cannot see the call as such, as in ToolScript or unattended execution, the message is delivered as before.

[2026-11-23, user (Q6)] A fork created by a script that an attended model call started (and that has not detached) closes that root call with `SessionBoundary.ForkScriptCall`: the call ran a script in the parent, the script created this Session as its fork, the script's result went to the parent, and the child acts on the next message. The root call ID travels from `SessionToolExecutor` (`ScriptScope.RootCallId`, the outermost model call, also for nested runs) through `ExecuteAgentToolAsync` to `ForkLockedAsync`; it is used only when the creating call itself is not in the tail. The message is still delivered once. Detached, timer and webhook runs keep the sibling-call wording. `ForkDualReturnTests` covers the root call of a top-level and a nested run. User-created forks have no creating call and are unaffected apart from the sibling-call wording.

### D-lifecycle-lazy-hydration

Startup loads lightweight metadata stubs and hydrates per-session history only when a session is accessed.

### D-lifecycle-archived-id-reservation

**Integrity constraint supported by retained Session/Archive identity.** One ID must not merge evidence from different lifetimes under [historical retention](../behaviors/conversation-and-history.md#four-things-that-are-not-interchangeable). Reservation, aliases and move-recovery records are derived mechanisms; current journals/locks do not establish a general requirement for transaction machinery elsewhere.

An internal session ID identifies one lifetime while its durable archive remains retained. Identity checks use exact persisted strings; compatibility IDs are not trimmed or silently normalized. A non-reentrant process-wide lock spans reservation check through strict live commit for every supported in-process creator and internal-ID mover. Public entry points never inherit an ambient bypass token: nested work uses explicit private unlocked helpers, so asynchronous descendants from callbacks queue normally after the current owner. This is a single-master-writer boundary, not a distributed lock for multiple processes sharing one data directory. Automatic allocation skips live IDs, aliases, and archive-only IDs, including timer sessions and both guest-agent modes. Explicit creation and any move/rename that changes the internal ID reject an archive-only target with the stable `SESSION_ID_ARCHIVED` code; they never combine old archive records with a new generation. Hydration of an existing persisted live lifetime is not new allocation and remains allowed even though that same ID has archive records. Display-name and other metadata-only changes do not allocate an internal ID and do not perform this check. If an agent is deleted while its main-session archive remains, recreating the same agent main session is rejected rather than inventing a different hidden main ID.

Moved historical IDs are committed durable aliases, not only live metadata. `state/session-id-move-pending.json` exists only while a move is in progress; it validates recovery-safe IDs and semantically binds recovery intent plus any owned target-agent directory to the target session's exact agent component. For create-agent moves it is durable before directory creation or memory copy begins. `rolling-back` restores the source and removes that owned directory only after all reverse writes succeed; `finishing` commits the target and keeps it. Initialization failure removes the partial owned directory before clearing the journal; crash recovery performs the same cleanup idempotently. Pending recovery runs before ordinary session loading and any failure is fatal until a later startup can complete it. After strict move state writes succeed, `state/session-id-reservations.jsonl` atomically records old-to-current mappings and SQLite mirrors them. Bootstrap repairs syntactically malformed/missing ledger data from all nonconflicting SQLite rows and backfills proven live metadata aliases. Conflicting valid mappings and alias cycles fail closed. A pre-ledger path/payload mismatch is not move proof because legacy forks copied parent rows into child logs: both identities remain independently reserved, mismatched rows are not merged into the path identity, and no canonical alias is invented. The one-time SQLite migration maps historical payload IDs only through proven mappings. Old/intermediate aliases without a canonical live session classify as archived and resolve to the same archive reads as the current ID.

Unbound channel resolution has a separate per-channel serialization boundary. Its factory returns explicit `{ session, created }` ownership; a concurrent attachment or attach failure can destructively remove only a lifetime proven created by that invocation. It durably persists the winning attachment before returning. Explicit `/session new`, create, fork, and attach command paths await durable attachment writes rather than returning after a fire-and-forget update.

### Follow-up: attachment replacement transaction

Detach-then-attach command flows await both persistence operations but are not yet one atomic durable transaction. A failure can leave the old binding detached, but must not delete session/archive data; making replacement atomic remains an explicit follow-up.

### D-lifecycle-descendant-actions

[2026-08-01, updated 2026-08-11] Recursive WebUI archive/delete always derives descendants from the complete canonical live relation graph on the backend; presentation filtering, pinning, and frontend-provided ID lists are not lifecycle authority. Both options default off. Archive is one metadata-state update and unarchive stays nonrecursive. One operation-specific Main-owned deletion orchestrator serves nonrecursive WebUI delete, `/session delete`, and model `delete_session`; WebUI's explicit recursive mode remains a separate selection option rather than changing the default. Delete uses a process-local, non-persisted claim over the selected canonical subtree (or the root plus direct survivors for nonrecursive deletion), acquired after prior identity mutations and concrete Worker admissions drain. While claimed, normal relation/child/move commits, channel attachment, and new queue/retry/busy starts must recheck at their actual mutation boundaries and fail retryably; a Worker admission holds the same narrow identity lock only through ensure/spawn plus durable mailbox append, or through synchronous Supervisor accepted-call entry, never through provider/tool completion. Cross-session model deletion first holds a separate operation-specific, non-persisted admission over the canonical source and selected targets. An overlapping or reciprocal call fails retryably before target claim/teardown; the admission does not claim the source, obstruct the already-running source turn's response/final persistence, or expand into a generic transaction/lease. This is bounded delete coordination, not a general transaction or distributed lease. After preparation, the orchestrator revalidates the claimed graph, channel blockers, busy state, and queue state immediately before mutation and releases protections in `finally`; releasing a failed/blocked delete retriggers any retained queue on an idle survivor. Recursive deletion is deepest-first only after the subtree is stable. Nonrecursive deletion detaches the stabilized direct survivors before deleting the root. Unexpected failures report actual partial progress without inventing rollback.

A model/tool source may delete another permitted local or Worker-owned target through the fixed Main operation, but the canonical current source or any persisted alias resolving to it must fail before target preparation; no post-turn self-destruction protocol is introduced. The reverse request carries only bounded target identity. Main checks the exact source generation at ingress, before each target-owner teardown, and before every final detach/delete mutation. It never accepts a live source Session, child callback, generic mutation request, or reusable lifecycle claim over IPC.

### D-lifecycle-identity-move-relations

[2026-08-01] Session identity moves preserve the existing incoming parent when no parent option is supplied and rewrite direct child references to the new canonical ID, so individually moving every member of an existing tree preserves its topology independent of move order. An explicit `parentSessionId` is an intentional post-move override, not a requirement for ordinary tree migration. There is no recursive tree-move API. If that separate relation write fails after the journaled identity move commits, callers must report identity success plus the unconfirmed parent update instead of implying rollback.
