# Unit: Session save-lane fork, clear, history cleanup, and lifecycle operations

Files: `dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Lifecycle.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.DeleteMessages.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.ClearReasoning.cs`, `dotnet/Foxwarm/Sessions/ReasoningCleaner.cs`

## Purpose

Coordinates history mutation safe points for fork and clear without letting concurrent queue/turn work bypass the owner.

## Stable methods and callers

- `CaptureForkAsync` claims history mutation, captures the queue and the effective Archive block high-water, and stages the child snapshot.
- `DropCapturedQueueAsync` removes only the queue items captured by the fork/clear operation after its ownership is established.
- `ClearHistoryAsync` stages an empty active history with the next sequence/frontier rules, commits through the authority store, and returns a result that distinguishes a clean clear from an aborted/in-progress operation.

- `DeleteMessagesAsync` stages an oldest/newest active slice and `DeleteSelectedAsync` chosen sequences and block IDs with the rest of their tool exchanges; both commit through `CommitDeletionAsync`, with a new history version, legacy indexing-position updates and the [deleted-history record](./webui-message-deletion.md#d-deleted-history-record). `DeleteSelectedAsync` returns null when the history version isn't the expected one or a chosen entry is missing; `SessionManager.DeleteSelectedAsync` holds the history-mutation gate around it and refuses a running Session. The commit preserves next message/block identities, queue/busy/Stop state and committed Archive rows. `DeleteMessagesAsync` joins ordinary canonical writes through the lane without claiming the fork/clear history-mutation gate.

- `ClearReasoningAsync` uses `SessionReasoningCleaner` to remove reasoning artifacts from active rows, drops model rows left empty, and publishes the rewritten root with a new history version and legacy indexing updates. It preserves non-reasoning content, usage accounting, queue/busy/Stop state, next identities and Archive rows, and joins the lane without the fork/clear gate.

Clear drops the current context's [ACP menus](./session-acp-runtime.md#model-and-usage-controls) and applied values while keeping the requested overrides. The same three operations include [ACP prefix membership](./session-acp-runtime.md#rolling-transcript) in their staged and published changes. Command counts use visible rows across both sides of the ACP window; active counts and legacy positions use the recent side.

Callers: `/session delete-messages`, `/session clear-reasoning`, `SessionManager.ForkAsync`, `SessionManager.ClearAsync`, `MessageRouter` `/fork` and `/session clear`, and lifecycle tests. Archive branch creation and child publication are coordinated by the manager and `PersistentSessionAuthorityStore`, not by copying parent Archive rows.

## Contract and side effects

The active JSON history may be replaced or cleared while immutable Archive rows remain. A failure reports whether authority or child delivery was committed; it must not delete a parent Archive row as compensation for a failed child lifetime. Fork/clear busy/history-mutation conflicts remain explicit retryable outcomes. Selective deletion instead uses the existing strict pre/post-rename publication truth and permits ordinary concurrent turn work; it is not Archive deletion.

## Tests

`dotnet/Foxwarm.Tests/Sessions/ForkClearLifecycleTests.cs`; `SessionDeletionTests.cs`; `CommittedArchiveBoundaryTests.cs`; `ArchiveStoreContractTests.cs`; `ClearReasoningCommandTests.cs`.
