# Unit: shared-session-continuation

Files: packages/shared/src/sessionContinuation.ts
Secondary files: dotnet/Foxwarm/Sessions/SessionContinuation.cs, packages/webui/src/components/Chat.tsx, packages/webui/src/components/conversationTiming.ts, packages/webui/src/components/timelineRows.ts

## Purpose

Owns pure committed-history continuation classification used directly by Main and WebUI, plus the narrower canonical compact-maintenance predicate used for browser timing. This module has no runtime imports or backend Session dependency. Runtime admission and the backend-only `SessionContinuationUnavailableError` remain outside it.

The history and Continue contract is canonical in [D-pipeline-control-commands](../threads/message-processing-pipeline.md#d-pipeline-control-commands); this unit records implementation ownership, not a new protocol.

## Exports and stable symbols

| Symbol | Responsibility |
|---|---|
| `ContinuationMessage`, `ContinuationMessagePart`, `ContinuationFunctionCall`, `ContinuationFunctionResponse` | Small structural input shape containing only consumed history fields; backend and browser messages need no conversion |
| `isSessionTurnIncomplete(messages)` | Skips transparent rows, recognizes terminal model output and fully paired terminal tool batches, and conservatively retains incomplete history. [2026-12-19] History that ends with a new Session's opening rows (a `session-boundary` marker with event `new-child`, `history-inherited` or `user-child-created`, alone or with its note in the same system string, followed only by plain system notes) is complete: a child or fork created without instructions waits for no reply. A fork a tool call created (`create_child_session` with `fork:true`) is not: its instructions are the inherited call, whose child-side tool result sits right before the marker, so it still runs ([D-lifecycle-fork-dual-return](../threads/session-lifecycle.md)). Any input, event or other `<foxwarm-…>` row after the marker keeps it incomplete; the C# port matches (`SessionContinuationOpeningTests`, `ForkDualReturnTests`) |
| `isManualForkNotice` (transparent row) | [2026-12-21] The parent notice `/session fork` and the WebUI fork action append (`kind="session-event" event="manual-fork-created"`, a single-part system-only user row, seq possibly stamped into the opening tag) records a finished user command, not input awaiting a reply. Like the Task reminder it is transparent: the history before it decides, so a forked idle Session does not turn continuable, while an already interrupted turn stays so and later input still counts. The C# port matches (`SessionContinuationOpeningTests`) |
| `isCompactCompletionMaintenanceMessage(message)` | Recognizes only canonical system-only completion or the exact generated completion/reminder pair; narrower than legacy continuation transparency |
| `isTerminalToolCompletion` | Finds the nearest call batch and requires unique matching call/response IDs and names, no missing/extra responses, no non-null top-level response errors anywhere in the batch, and a successful terminal call whose own receipt is not `canceled:true` (a call skipped by `__cancelTool` or a sibling's `__cancelAllToolsThisTurn` never ran) |
| `hasOnlyEffectiveBareWaitArgs` / `isTerminalCompletionCall` | Preserve effective-bare wait and persisted legacy handoff argument semantics; a `task` call is terminal only with `currentSessionTurnAction:"end_turn"` |
| `isGeneratedCompactCompletionMessage` | Shared exact metadata/part-shape recognition of generated compact completion with current or legacy goal guidance |

## Integration and tests

- Browser callers import its source directly, without importing backend runtime types; managed Main has its own `SessionContinuation.cs` port. The maintained C# `SessionContinuation` applies the same batch-error rule for exact-owner Continue admission. A paired handoff suppressed by a batch error remains incomplete after interruption, including beneath transparent display/compact rows. The root build compiles shared first.
It covers display-only and temporary rows, retry notices, compact completion/reminders, segmented Responses completion, legacy waits/handoffs, and complete call/response pairing. `packages/shared/src/sessionContinuation.test.ts` covers `task` `end_turn` terminality, canceled terminal receipts and sibling errors; `TaskTurnActionTests` covers the C# port for the same cases.
- Compact-maintenance timing uses this same implementation through `conversationTiming` and `timelineRows`; authored marker text or extra real content does not become canonical maintenance.
