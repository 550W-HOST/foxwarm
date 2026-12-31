# Unit: Session save-lane settings, prompt cache, goals, retry, and compact wake state

Files: dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Cache.cs, dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Compact.cs, dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Cwd.cs, dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Retry.cs, dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Settings.cs, dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Selection.cs, dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Vector.cs

Primary source: dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.cs
Secondary files: `dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.Node.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.ParallelTools.cs`

## Purpose

Provides narrow save-lane operations for fields that are still part of active Session authority: prompt-cache keys, compact wake records, cwd, retry notices, model/settings patches, compact threshold updates, and migration of historical Goal state during an owning save.

## Stable methods and callers

- `BeginThreadToolsAsync` strictly saves the masked assistant and usage before dispatch. `pendingThreadTools` in Session authority holds at most one batch per thread, outside history. `FinishThreadToolsAsync` appends that assistant and the ordered tool results together and clears its pending entry in the same save. Execution holds no save-lane slot. Sequence numbers follow settlement order; a concurrent snapshot sees only complete pairs.
- `RecoverThreadToolsAsync` closes each remaining batch with interrupted, effects-unknown results during cold admission or before a new processor starts on a hot owner. It never re-dispatches calls. A postcommit failure publishes the committed outcome under the same rules as any canonical append.

- `AdoptEffectiveSelectionAsync` includes the current [editor workspace](./acp-agent.md) directory set in the effective selection. An added, replaced or cleared set produces one settings notice, independent of input ordering. Clear resets this baseline. The lane stages normal-attempt baseline metadata and any canonical settings notice together, publishing the committed outcome without rolling back postcommit failures. For leaves with [per-message effort](./model-configuration.md#per-message-effort) it appends the effort-change record in the same commit, also when the baseline is otherwise unchanged but differs from the recorded effort. Unchanged baselines do not write again; setters do not produce notices.
- `AdoptRuntimePlacementAsync` is the external runtime counterpart: it stages `meta.lastRuntimeNode`/`lastRuntimeCwd` and, when either changed since the previous run, a placement-only settings notice in one commit ([ACP run protocol](./session-acp-runtime.md#run-protocol)). `ClearHistoryAsync` drops both from staged and live meta.
- `EnsurePromptCacheKeyAsync` persists a generated/reused prefix key through the lane rather than changing it concurrently with history.
- `PublishCompactWakeAsync`, `RemoveCompactWakeAsync`, and `ReleaseStandaloneCompactAsync` keep ready/standalone compact markers ordered with ordinary saves.
- `CommitCwdAsync`, `CommitRetryNoticeAsync`, and `CommitSettingsAsync` each stage a narrow authority envelope change and publish only after the store result. `SessionSaveLane` invokes the TaskService legacy-Goal migration hook for staged owner saves, including best-effort queue admission and strict identity pre-save; invalid truthy Goal values block the write, while valid migration removes the legacy field after the task transaction commits.

- `CommitCwdAsync` and `CommitNodeAsync` share strict placement publication. With `own` (the Session's own attended tool call, `SessionToolExecutor.Attended`: `ctl node select`, the tool executor's cwd changes) the same commit moves the existing adoption baselines to the new placement through `FollowOwnPlacement`, so no settings notice repeats what the tool result said: the cwd (`lastEffectiveRequest.cwd`, `lastRuntimeCwd`) always, the Node (`nodeId`, `lastRuntimeNode`) only for a Node selection. `ClearHistoryAsync` also removes `lastEffectiveRequest.cwd`. An unchanged cwd skips the write. Node selection still saves even when the Node matches, because it may clear cwd. `CommitCwdAsync` also accepts the provider exec caller's opaque-whitespace mode and exact-owner/Node condition, checked inside the ordered lane. Native/settings cwd normalization is unchanged; [provider exec](./tools-local-io.md#provider-exec) owns that caller contract.

- `CommitVectorIndexPositionAsync` publishes legacy index-position compatibility fields only after explicit force indexing succeeds; it uses the same ordered authority commit and does not make the derived index an authority.

Callers: SessionManager settings/goal/timer operations, SessionOwner retry/compaction hooks, and the model request preparation path.

## Contract and side effects

Existing prompt-cache keys are read without capturing history. Retry append/replacement stages an immutable record and shares unchanged history, publishing only after the same strict store result. Native model settings validate against the host's model configuration, and a separate [ACP selection](./session-acp-runtime.md#model-and-usage-controls) against the external controls published by the exact owner; the verbose flag uses the same strict settings lane and requires a boolean. Retry notices are persisted as model-visible history metadata through the same canonical ordering; they do not create child-handoff receipts. Compact wake cleanup is wait-neutral and must not clear a declared Session wait accidentally.

`compactPrewarm` is a native Session setting: `off`, `busy` or `always` in the authority envelope; null removes the override. Forks and new child Sessions do not inherit this override; a parent can set it on a descendant with `ctl session model --session-id <id> --compact-prewarm <mode>`. The save lane commits the field independently of model and effort adoption, leaving prompts, tools and cache identity intact. Catalog rows carry the raw override; the live owner also projects the [effective mode](../threads/compaction-lifecycle.md#d-context-compact-prewarm) and background eligibility from the ordinary route.

For `compactThresholdTokens`, the settings lane accepts null to clear or a finite positive number, then floors that supplied number before saving. Invalid supplied values fail before authority mutation. Callers retain their own normalization: the slash command already floors token/unit input, so `0.9` reaches settings as zero and is rejected without replacing a saved override. The threshold tool forwards positive numeric input unfloored; its `0.9` therefore still saves zero, whose effective threshold inherits the model default. Absent/nonpositive tool input remains inspection rather than a settings patch.

## Tests

`ParallelToolCommitTests` checks overlapping batches, reopen and recovery, usage, Archive order and failed strict saves.

`SessionCwdCommitTests`, `SessionNodeCommitTests`, `GoalPersistenceBoundaryTests`, and `CompactManualPruningTests` exercise persistent placement, legacy Goal migration and strict compact outcomes.
