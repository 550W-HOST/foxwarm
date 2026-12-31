# Unit: Session manager lifecycle, deletion, and identity moves

Files: `dotnet/Foxwarm/Sessions/SessionManager.AgentAdmission.cs`, `dotnet/Foxwarm/Sessions/SessionManager.AgentDeletion.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Deletion.cs`, `dotnet/Foxwarm/Sessions/SessionManager.DeletionClaims.cs`, `dotnet/Foxwarm/Sessions/SessionManager.IdentityArtifacts.cs`, `dotnet/Foxwarm/Sessions/SessionManager.IdentityMove.cs`, `dotnet/Foxwarm/Sessions/SessionManager.IdentityRecovery.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Lifecycle.cs`, `dotnet/Foxwarm/Sessions/HostShuttingDownException.cs`

## Purpose

Coordinates create/fork/clear/delete, deletion claims, canonical identity moves, artifact journals, recovery evidence, and lifecycle gate ownership.

## Stable methods and callers

Lifecycle methods claim exact identity/deletion gates before changing owner/store/catalog. Identity move validates Archive reservation/ledger evidence, waits for any pending [Vector initialization](./vector-owner.md#placement-and-lifecycle) before changing Archive source identities, renames bound artifacts, rebinds save-lane/store identity, and publishes aliases only after committed evidence. Identity move and deletion invalidate the owner-scoped [outbound MCP bindings](./mcp.md#connection-and-cancellation-contract). Delete drains/cancels runtime work, removes active authority/catalog artifacts in declared order, and reports partial cleanup without rewriting immutable Archive history.

## Contract and side effects

Concurrent create/delete/move/queue/busy races resolve through manager claims, not catalog guesses. A registered runner carries a transient exact-entry execution scope through settlement. During host closure, that scope permits its own committed tool/cwd settlement on the ordinary mutation/save lane without reopening processing admission. It is not a long-held mutation lease: normal deletion can still claim a busy target and send Stop before waiting for its owner, and unrelated/new callers remain rejected. Pending/ambiguous identity evidence fails startup or operation closed; historical aliases remain read-only. A post-rename/post-authority failure is reported as committed/partial, never silently compensated by deleting pre-existing Archive rows.

After `BeginShutdown` closes admission, manager and runtime entry points refuse new work with `HostShuttingDownException` ("Host is shutting down."). It derives from `InvalidOperationException`, so existing callers keep their handling; HTTP answers it with a [retryable 503](./dotnet-webui-core.md#contract-and-side-effects).

Catalog removal commits before synchronous topology notification. WebUI revocation uses its [HTTP registration lifetime fence](./dotnet-access-identities.md#browser-boundary-and-retained-effects) so a concurrently completed request cannot turn that notification into disposed-context access; genuine callback failures retain the same partial/committed outcomes.

Recursive deletion validates every selected authority, including archived and hidden raw descendants, before channel detach or active-file removal. A typed local unavailable-authority failure aborts that deletion without changing selected membership, topology, bindings or authority bytes; healthy Main startup isolation does not relax this operation's pre-effect boundary. Repair permits the normal deletion caller to retry the complete selection.

`RetireDeletionOwnerAsync` shares the ordered owner/save-lane retirement primitives with failed channel-candidate compensation. The latter has its own unused-candidate policy and does not enter general exec-tracking cleanup; see [external channels](./dotnet-external-channels.md#admission-commands-and-persistence). Post-retirement candidate-cleanup failures retain the same exact-owner partial-delete receipt and completed stages used by explicit deletion, permitting the existing null-source same-host manual continuation. That continuation uses ordinary retained-Archive deletion, not creation rollback. Explicit `DeleteAsync` retains its existing captured-queue removal, busy Stop/retry, partial deletion and retained-Archive behavior.

Completed deletion removes every resident identity-slot key for the exact deleted lifetime, including historical keys retained by real identity moves. While retirement or cleanup is still pending, those keys keep the same unavailable fence; a partial cleanup failure does not become not-found. After completion, ordinary live history/state and Session-message tools return not-found immediately through old, intermediate and current IDs. Archive records, alias reservations and the historical write/reuse prohibition remain intact.

After a successful identity move the manager notifies [WebUI realtime](./dotnet-webui-realtime.md) subscribers of the previous canonical key before publishing state on the new one. Rebinding during rollback does not publish this event. An idle release retains the canonical key and needs no move notification.

### Agent conversion and compensation invariants

- `MoveIdentityAsync` leaves cross-Agent moves to policy. Authorized `create_agent(convertSession=true)` uses the same private `RenameIdentityAsync` owner with conversion purpose. The purpose is not a tool argument.
- Both paths preserve identity/Agent admission, target reservation, save-lane/journal ordering, aliases, child/channel rewrites, settings and committed/rollback failure classification.
- Before identity commit, conversion compensates only Agent/preparation effects owned by its move intent, including initial Agent-catalog committed errors. The intent retains the exact preparation leaf, diagnostic publication status and prior single metadata row; absent and empty remain distinct.
- Preparation writes an ownership marker bound to that unique leaf. Rollback requires matching proof regardless of publication status; missing preparation is not proof of ownership.
- Unverified final/preparation paths, including files and dangling links, stay untouched. The intent remains pending manual intervention and reports residual locations.
- Verified cleanup restores only the prior metadata row and preserves unrelated catalog changes. Complete rollback is reported only after every owned cleanup succeeds.
- Normal proof removal follows identity commit. Finishing recovery never uses that proof to authorize directory deletion, and fresh-Agent postcommit retention remains a separate contract.

Optional target rules and placement are set through the existing Agent settings owner; conversion alone preserves the source's raw current Node.

### Fork behavior

Bare `/fork` uses the ordinary local-date/base-36 generator as its child-style suffix; `/session fork` and the WebUI fork API keep the literal default `fork` and append-style allocation. Explicit suffixes retain their existing numeric collision rules. New derived leaf names are validated without restricting reads of persisted legacy identities.

Manual `ForkAsync` and `/fork` share inherited context and exact parent lineage, but do not create a delegated completion duty. The command retains child-style name allocation and sends its initial instruction through ordinary `QueueItem.UserText` ingress before the existing passive parent notice. `CreateChildAsync` retains delegated/task completion contracts. Its core `CreateChildCoreAsync` receives the creating model call ID from `SessionToolExecutor` only for direct, attended calls; `ForkLockedAsync` reports whether that ID is in the captured tail. A visible instructed non-Task fork records `childHandoffState` in the first authority image and starts through the ordinary continuation path (`StartProcessing(retry: true)`) instead of `SendAsync`; Task-linked creation never delivers the message itself, and the tool path omits a visible message from the assignment. Result wording is in `SessionBoundary.ForkChildResult` / `ForkSkippedCall` ([contract](../threads/session-lifecycle.md#d-lifecycle-fork-dual-return)). Fork suffixes no longer append a synthetic assistant acknowledgment; copied historical rows, including old acknowledgments, remain unchanged. Fork capture, Archive caps, publication and partial-create receipts still use their original owner/save-lane paths.

## Creator-scoped model management

**Review-selected implementation boundaries, subject to later user revision.** Model callers whose Agent has `createdBy` may create Sessions only in their own Agent or creator descendants. This covers ordinary/child creation and the resolved new-Session target of timer creation and updates, including retained fields and owner-derived defaults. New/updated timers persist the resolved target; existing schedules do not acquire a new durable initiating-Agent identity or universal firing-time policy check.

For `move_session`, those callers may select only a Session whose canonical Agent belongs to their own creator subtree, and may not move it across Agent memberships. Same-Agent renames within that allowed subtree remain available, including alias-selected targets. Existing-Session parent changes require both the managed target and any non-null new parent to belong to the caller's creator subtree; detach remains available for an in-subtree target. Creation parent assignment uses the same allowed-parent membership. Checks use canonical catalog/alias facts and preserve the existing cycle and lifecycle checks. Top-level model callers and trusted administrator paths retain their established capabilities and generic policy obligations.

Explicit `create_agent(convertSession:true)` remains a separate supported conversion into a fresh descendant Agent. A delegated caller may convert only a source Session in itself or its creator descendants. One-time `inheritMemory` may additionally copy from creator ancestors; sibling and unrelated sources are rejected before Agent/move/copy publication. Combined conversion/copy flags must satisfy both conditions, so the ancestor-copy exception cannot authorize identity transfer. When conversion and memory-copy flags are false, an existing selected source provides model/effort/Node defaults only. That accepted path does not authorize history, snapshot or memory transfer; explicit conversion/copy retains the separate checks. Existing alias/cold-owner source resolution, retained history/snapshot, identity move failure classification and subsequent requested-inherit partial effects remain intact. These checks do not introduce a general incoming-message acceptance policy.

## Agent deletion callers

`DeleteAgentFromCommandAsync` snapshots canonical catalog keys with the requested Agent's literal ID prefix, not metadata ownership, aliases or hydrated owners. It permits attached/current targets and retains incoming inheritance and raw surviving-child parents. Each selected lifetime uses the existing deletion claims, retirement/storage stages and exact same-host partial receipt. Busy command targets receive Stop and captured-queue removal, then settle in the same request before retirement; no independent process is killed. The captured turn scope can finish its own mutations while this command claim is settling, but new callers remain fenced and retirement closes that scope's authority. Ordinary `DeleteAsync` source/self, attachment, busy Stop/retry, child detach and typed partial policies are unchanged; retries cannot switch caller policy.

`DeleteAgentAsync` serves the original WebUI Agent DELETE route. It protects main, checks incoming inheritance from all metadata (including orphan entries), and preflights metadata-owned catalog members for busy state and exact non-WebUI bindings without hydrating cold owners. It sequentially calls coordinated nonrecursive `DeleteAsync` with no source owner, retains the final metadata-membership check and returns the actual canonical deleted IDs. Other-Agent descendants are not expanded into either caller's selection.

Canonical WebUI folder cleanup writes Agent metadata only when its own row was removed; an absent row is a no-op even if the metadata path is unwritable. Retained-layout cleanup still persists its membership envelope without an own metadata row. Genuine metadata-write failures retain the existing post-directory partial effects. Independently scheduled [timer clocks](./tasks-timers.md) do not inherit the originating turn's command-settlement authority.

Removal owns only the named Agent's process-local membership admission. Create/child/fork and identity-move paths join their affected Agents before changing membership; removal closes new admission and awaits accepted relevant work before selection. It does not await foreground under the lifecycle monitor or serialize unrelated Agents. New members are not silently added to the selection. A non-main metadata-owned survivor outside the command prefix keeps its folder with a truthful failure after any earlier deletions. Canonical main's unprefixed survivors remain intentional. Folder cleanup retains Archive, branches and ID reservations, and neither caller promises rollback, cross-process exclusion or durable Agent deletion jobs.

## Retained Agent administration

**Review-selected correction, subject to later user revision.** The existing trusted administrator Agent routes expose two explicit modes; model tools gain no restoration or cleanup mode.

- `POST /api/agents` with `{"agentId":"name","restore":true}` restores directory membership from the exact retained metadata, including creator, rules, placement, retained legacy isolation fields, inheritance and unknown fields. It rejects metadata overrides, missing records, existing directories and invalid/missing creator ancestors. Creation admission limits still apply. Success is 201 with `sessionId:null` and `restored:true`: an empty memory directory is created, and no deleted Session, retired ID, history or memory is restored. New nonretired Session IDs can subsequently be created normally. Committed publication failures retain the ordinary committed/partial receipt.
- `DELETE /api/agents/{name}` with matching `confirmAgentId` and `retainedOnly:true` removes only an absent Agent's retained record. It waits for accepted membership work and rejects remaining Session ownership, incoming inheritance or creator references before metadata effects. It never deletes preparation, memory, Archive or unowned filesystem blockers. Success is 200 with `retainedRecordRemoved:true` and an empty `deletedSessions` array. Explicit cleanup permits later fresh creation under new authority; it does not release historical Session IDs.

Ordinary POST/DELETE behavior and command deletion's metadata retention remain unchanged. These modes use existing administrator access checks; scoped WebUI credentials remain denied. Creator references intentionally continue to protect ancestors until the administrator restores or explicitly cleans retained descendants.

## Design decisions

### D-session-core-child-identity

[2026-09-08] Same-Agent child creation replaces an Agent `main` leaf or retains append-style IDs for non-main parents. A fresh child explicitly assigned to another Agent uses that target Agent's main-leaf namespace while preserving the actual caller as its parent. Cross-Agent forks are rejected; fork state inheritance and ID construction remain separate concerns.

## Tests

The deletion browser scenario also removes a registered exec recipient's JSON after its shell completes. Healthy HTTP/deadline recovery continues, while the unavailable recipient rejects reads/message ingress, retains its pending completion and is not rebuilt from Archive. Ordinary repaired admission receives and acknowledges the completion without rerunning the shell or the healthy sibling's deadline.

`ForkDualReturnTests` drives both results through real parent and child requests. `ForkClearLifecycleTests` covers pre- and post-rename fork failure. `LifecycleTransitionTests` exercises committed clear followed by move/fork/delete and cold queue recovery.
