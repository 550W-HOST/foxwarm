# Unit: shared-session-continuation

Files: packages/shared/src/sessionContinuation.ts
Secondary files: dotnet/Foxwarm/Sessions/SessionContinuation.cs, packages/webui/src/components/Chat.tsx, dotnet/Foxwarm/Channels/WebUi/ConversationTiming.cs, packages/webui/src/components/timelineRows.ts

## Purpose

Owns pure committed-history continuation classification used directly by Main and WebUI, plus the narrower canonical compact-maintenance predicate used for browser timing. This module has no runtime imports or backend Session dependency. Runtime admission and the backend-only `SessionContinuationUnavailableError` remain outside it.

The history and Continue contract is canonical in [D-pipeline-control-commands](../threads/message-processing-pipeline.md#d-pipeline-control-commands); this unit records implementation ownership, not a new protocol.

## Exports and stable symbols

| Symbol | Responsibility |
|---|---|
| `ContinuationMessage`, `ContinuationMessagePart`, `ContinuationFunctionCall`, `ContinuationFunctionResponse` | Small structural input shape containing only consumed history fields; backend and browser messages need no conversion |
| `isSessionTurnIncomplete(messages)` | Skips transparent rows, recognizes terminal model output and fully paired terminal tool batches, and conservatively retains incomplete history. [2026-12-19] History that ends with a new Session's opening rows (a `session-boundary` marker with event `new-child`, `history-inherited` or `user-child-created`, alone or with its note in the same system string, followed only by plain system notes) is complete: a child or fork created without instructions waits for no reply. A fork a tool call created (`create_child_session` with `fork:true`) is not: its instructions are the inherited call, whose child-side tool result sits right before the marker, so it still runs ([D-lifecycle-fork-dual-return](../threads/session-lifecycle.md)). Any input, event or other `<foxwarm-…>` row after the marker keeps it incomplete; the C# port matches (`SessionContinuationOpeningTests`, `ForkDualReturnTests`) |
| `isQuietEnd` | A model row with `__meta.quietEnd:true` completes the turn, whatever else it holds. The turn runner writes it ([D-quiet-turn-end](#d-quiet-turn-end)); it is checked before `modelVisible:false` transparency because the record of a contentless response is display-only. The C# port matches (`QuietTurnEndTests`) |
| `isManualForkNotice` (transparent row) | [2026-12-21] The parent notice `/session fork` and the WebUI fork action append (`kind="session-event" event="manual-fork-created"`, a single-part system-only user row, seq possibly stamped into the opening tag) records a finished user command, not input awaiting a reply. Like the Task reminder it is transparent: the history before it decides, so a forked idle Session does not turn continuable, while an already interrupted turn stays so and later input still counts. The C# port matches (`SessionContinuationOpeningTests`) |
| `isCompactCompletionMaintenanceMessage(message)` | Recognizes only canonical system-only completion or the exact generated completion/reminder pair; narrower than legacy continuation transparency |
| `isTerminalToolCompletion` | Finds the nearest call batch and requires unique matching call/response IDs and names, no missing/extra responses, no non-null top-level response errors anywhere in the batch, and a successful terminal call whose own receipt is not `canceled:true` (a call skipped by `__cancelTool` or a sibling's `__cancelAllToolsThisTurn` never ran) |
| `hasOnlyEffectiveBareWaitArgs` / `isTerminalCompletionCall` | Preserve effective-bare wait and persisted legacy handoff argument semantics; a `task` call is terminal only with `currentSessionTurnAction:"end_turn"` |
| `isGeneratedCompactCompletionMessage` | Shared exact metadata/part-shape recognition of generated compact completion with current or legacy goal guidance |

## D-quiet-turn-end

[2026-12-31, user decision] A turn started by a background command's completion, a timer, another Session or an external event may end normally with nothing to say. It is not interrupted: no surface shows Interrupted or offers Continue. A turn that a user stopped, whose request failed, was cut off or refused, or that a restart broke off still is. A person's own message (WebUI or channel) that got an empty reply keeps its Interrupted/Continue presentation.

- **Record.** The end of history alone cannot tell a normal end from a Stop, so `LocalSessionTurnHost.EndsQuietly` decides when the response settles and commits the fact as `__meta.quietEnd:true`: on the reasoning-only model row, or, when the provider returned no assistant message, on an empty `modelVisible:false` model row. Neither changes a model request.
- **Who waits.** `SessionTurnResult.IsUnattended` reads history back from its end, using the same source classes as [new results](./session-new-results.md#d-session-new-result), until a person's message (still waiting) or a row that settles what came before: a completed reply in text, an earlier quiet end, or an earlier turn's text beside the call that ended that turn ("Started, I'll report back" with a wait). Reading past the turn's first input matters when a message got an empty response and an already queued event then ran its own turn. A `wait-timeout` event settles earlier messages too: the Session set that wake-up itself, and waking with nothing to say is a normal end. So does a new Session's opening boundary, since the rows before it were asked of its parent.
- **Compaction.** A summary answers nobody. When the scan reaches a summary block or a row preserved from one, the turn's committed inputs (`SessionEntry.TurnInputs`, in memory) decide. A person's unanswered message from an earlier turn that a later turn compacted away is therefore missed, as is one of this turn that was compacted before a restart; finding those would need a persisted field.
- **Readers.** Only `SessionContinuation` and its shared TypeScript twin read the record, so Continue admission, `controls.turnIncomplete`, the technical views and the runtime switch agree. External runtimes keep their own checkpoint status. Histories from before the record keep their old presentation until the next turn.

## Integration and tests

- Browser callers import its source directly, without importing backend runtime types; managed Main has its own `SessionContinuation.cs` port. The maintained C# `SessionContinuation` applies the same batch-error rule for exact-owner Continue admission. A paired handoff suppressed by a batch error remains incomplete after interruption, including beneath transparent display/compact rows. The root build compiles shared first.
It covers display-only and temporary rows, retry notices, compact completion/reminders, segmented Responses completion, legacy waits/handoffs, and complete call/response pairing. `packages/shared/src/sessionContinuation.test.ts` covers `task` `end_turn` terminality, canceled terminal receipts and sibling errors; `TaskTurnActionTests` covers the C# port for the same cases.
- Compact-maintenance timing uses the matching server classification in `ConversationTiming`; authored marker text or extra real content does not become canonical maintenance.
