# Unit: Session wait and queue admission save operations

Files: `dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Wait.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.WebSend.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Script.cs`

## Purpose

Persists queue admission and declared waits while preserving passive/trigger behavior, timeout identity, and strict wait-state transitions.

## Stable methods and callers

- `AdmitAsync`, `AdmitWithReceiptAsync`, and `AdmitTimerAsync` append supported queue items to active JSON and return whether the item was newly admitted.
- `StartWaitAsync`, `ClearWaitAsync`, and `MutateWaitAsync` validate one wait declaration, update wait metadata, flush deferred items when required, and preserve stale-token protection.
- `CommitRemoteExecCompletionAsync` stages the remote deterministic receipt and queue item in one strict save; the newest 32 accepted IDs bound deduplication. Committed-but-unsynced receipt retries finish strict durability without another queue insertion or wake.
- `ApplyAdmission` from [structured user questions](./session-questions.md) runs on every admission before `SessionWait.Apply`: a structured answer resolves its open question or fails as not open, and ordinary user input can answer eligible questions in `waitQuestionIds`. Replaying the queue at wait declaration preserves the original input receipt time and skips structured answers. `MutateQuestionsAsync` applies ask/close record changes through the same wait mutation path, and `PublishMeta` also publishes `questions`.
- `ShapeDelivery` runs under the admission gate: held when-idle input to an idle (`IdleForHeldInput`) Session becomes ordinary and reports it through `deliveredNow`; no-wake input records the request in flight. A strict admission rechecks idleness at publish, because a turn may have released its held input while the save ran. `ReleaseHeld`/`ReleaseHeldAsync` make held input ordinary unless a wait is declared. `ChangeQueuedInputAsync` changes or removes a user's queued WebUI message in place through `MutateQueueAsync`, which also backs `MutateWaitAsync`. Contract: [send delivery modes](../threads/message-processing-pipeline.md#d-pipeline-send-delivery-modes).
- `WithdrawForegroundAsync` removes unsent [foreground submissions](./session-turns.md#foreground-submission-and-observation) by owner-local identity in `MutateQueueAsync`. It marks selected originals withdrawn at publication and checks any delegated segment cancellation on the same lane as steering sends. Input text and client-supplied IDs do not select the row. It preserves prior wait and question transitions.
- `CommitWaitSnapshotAsync` publishes a wait-aware snapshot through the authority store; `PublishMeta` keeps metadata updates narrow.

Callers: `SessionIngress`, `SessionManager` wait operations, timer tools, authenticated remote exec completion, and WebUI wait/task routes. The turn runner triggers processing only after admission reports a runnable item and the owner is neither busy nor stopping.

## Contract and side effects

Ingress forces trusted trigger state at the boundary; callers cannot smuggle a passive marker through the public queue API. Ordinary `AdmitAsync` uses a best-effort queue admission path: it publishes the new queue item to hot state before attempting persistence, records a write failure, and returns no durable-completion guarantee to the HTTP caller. Legacy Goal migration is staged in the same owner save; a post-rename `AuthorityCommittedException` still publishes the cleared hot Goal before the best-effort failure is recorded. Strict admissions such as canonical inter-Session and selected wait transitions publish only after the store result and preserve `AuthorityCommittedException` semantics; `AdmitTimerAsync` is explicitly `SaveKind.BestEffort` and remains hot-first.

Stop is intentionally different from queue admission. `SessionControl.StopAsync` takes the immediate owner cancellation/CTS path (`SessionEntry.BeginStop` and `SessionSaveLane` stop state) so the current request can be interrupted before a persistence tail completes; the later save/finalization must not let a stale snapshot overwrite the stopping/queue outcome. Wait clearing can release deferred queue items as one ordered transition. Trusted passive `trigger:false` rows and compact wakes neither clear waits nor satisfy wait-all targets. Task previous-owner notices retain this state and their existing notification deduplication. Explicit dequeue clears the wait through the same lane before starting passive-only work. Stale timeout IDs and diagnostic `waitLivenessWaitId` values remain ineffective, including when queued fast replies are reapplied to a replacement wait; ordinary ingress still forces triggering. Diagnostic admission and fast-reply reapplication also reject a waiter whose authoritative `meta.lastMessageTime` is more than 24 hours old, through the same `SessionWait.Apply` transition. The age rule does not affect ordinary input, exec completion or declared deadlines, and already-admitted queue processing proceeds normally. Historical diagnostic fingerprints do not participate in admission.

A committed wait survives restart through active JSON; transient requesting-model/running-tool phases do not become persisted waits. Persisted/internal `waitAll.sessions` accepts a nonempty single-target list, matching Source's existing wait writer and transition contract. Normal hydration, save and reopen preserve the original wait and absent `declarationVersion`; they do not convert it to wait-any or enroll it in current declaration/quiescence semantics. New model-facing wait-all declarations still require at least two distinct accessible non-self targets through `SessionManager.ValidateWait`, separately from persisted-state validation.

`BindScriptAsync` stores active listener IDs and their child bindings in parent metadata. `ExpectScriptReportAsync` reopens a child's report marker before another parent message or Task assignment. `ReserveForScript` marks a trusted child event in the strict admission save. The queue item is passive, wait-neutral, visible in previews and excluded from delivery, steering, Stop, Run queued, history clearing and compaction checks. `SettleScriptAsync` removes acknowledged IDs and, on close, restores the original trigger and delivery modes through the wait transition. Script-only stop diagnostics have no ordinary delivery. See [listening runs](./toolscript-receive.md).

## Design decisions

### D-webui-send-receipt

[2026-12-29, user decision] A lost response must allow safe retry of [ordinary WebUI input](./dotnet-webui-core.md#retryable-ordinary-input). `WebSendInstanceAsync` assigns one persistent random `meta.webSendInstance` per Session, retained through a rename and independent on fork or recreation. `AdmitWithReceiptAsync` strictly commits the queue, wait/question effects and `meta.webSendReceipts` together before triggering work. Replays skip those effects, including after queue removal, history compaction or restart. `AuthorityCommittedException` indicates the write already took effect: publish and perform the normal runnable check immediately, even if the browser never reconnects.

`CloseWebSendAsync` uses the same lane so a delayed request cannot slip past a negative answer. Each logical ID and authenticated sender has one value: zero for terminal acceptance or the highest closed attempt. Later attempts keep the ID's original time. The server rejects IDs seven days old or over five minutes ahead and prunes expired rows when staging a new receipt. See `SendDeliveryTests.WebSend.cs` for failure boundaries.

### D-session-wait-transition

All queue insertion uses one wait-state transition path. Compact maintenance is wait-neutral; stale timeout tokens are ignored; listed `waitAllSessions` messages are released together only after every requested source reports.

## Tests

`dotnet/Foxwarm.Tests/Sessions/SessionAdmissionTests.cs`; `SendDeliveryTests*.cs`; `PersistentSessionTurnTests.cs`; `PassiveTaskInputTests.cs`; `WaitLivenessTests.cs`; `LegacyWaitAuthorityTests.cs`; `dotnet/Foxwarm.Tests/Timers/MainTimerToolsTests.cs`.
