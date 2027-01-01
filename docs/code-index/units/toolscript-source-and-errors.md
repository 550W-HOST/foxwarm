# Unit: ToolScript source and errors

Files: `dotnet/Foxwarm/ToolScript/MainToolScript.ErrorHints.cs`, `dotnet/Foxwarm.Tests/ToolScript/ToolScriptErrorHintTests.cs`

## Purpose

Where a run's code comes from and how its failures read. The run itself, its budgets and its host calls are in [Main ToolScript runtime](./toolscript.md).

## Source selection

`run_script` and the existing compatibility starter accept independent `node` source selection only for file source; any node property with inline code is rejected. File paths are trimmed. Source Node/cwd is captured before awaited starter/read authorization and recorded as `sourceNode` diagnostics, while the VM stays Main-local. Source-capable starter discovery treats the optional source target as unknown rather than hiding it because the current Node is denied. Windows source selection does not relocate the VM or change the pinned native protocol. `filePath` source uses complete programmatic content or whole-file bytes with strict UTF-8/source-budget checks through the [file consumer boundary](./external-node-files.md). A snapshot continuation does not refetch a changed source file; nested calls retain current-owner dispatch and authorization after Node selection changes.

## Errors

[2026-12-06] A failed nested call raises (coordinator decision, restoring the documented contract of `skills/toolscript-automation/SKILL.md` that the TypeScript runtime implemented). Failures thrown on Main already reached the script as `RuntimeError`, but a tool that completes with a failure result (`ToolFailure`: a top-level string `error`, as an unmatched `edit` or `apply_patch`, a `write` onto an existing file, a Task error or a Node primitive failure returns) was handed to the script as a value, so a script carried on after a missed edit. The `CallTool` closure in `SessionToolExecutor.ToolScript` now throws `ToolScriptToolFailedException` for such a response after the call's deliveries, placement, activity and receipts are recorded; `HostCallAsync` marks the subcall `failed` with the message, and the VM receives `RuntimeError`, which the script may catch. The message is the error text followed by the result's other top-level fields as JSON (for example a `code`); hints such as `write`'s `contentRef` are part of the error text. Only a string `error` counts, matching what the model batch treats as a failed call; a result whose `error` is an object or which has no `error` stays a value, and tool-call control presets (`__cancelTool`) are returned as before. The dispatcher has no other failure signal for a completed call. The `run_script` declaration states that a failed call raises; the declaration change costs each Session one prompt-cache miss on its first request after the upgrade, as the 2026-11-23 declaration change of [host calls](./toolscript.md#host-call-boundary) did ([D-request-prefix-stability](../overview.md#d-request-prefix-stability)). The framework prompt bullet on changing files with `edit` is in `templates/agents/00_SYSTEM.md` and reaches each Session when its prompt is next rebuilt.

[2027-01-01, coordinator copy] Two failures of the run end with what to write instead (`MainToolScript.ErrorHints.cs`), for every model:

- A SyntaxError of code that has a line starting with a `const`, `let` or `var` declaration, or an `await` of `call_tool` or `tools.`, asks for Python (`LooksLikeJavaScript`). Python strings and comments don't count, because scripts write JavaScript files. The first turn of a run parses the code, so the check happens there and the code isn't kept for it.
- `'list' object is not an iterator` says to use `next(iter([...]), default)`. Monty evaluates a generator expression to a list, as it does `map`, `filter`, `enumerate` and `reversed`, so `next` on one fails.

`ToolScriptErrorHintTests` checks both through real runs, and that other errors stay as they were. The framework prompt also tells [DeepSeek models](../behaviors/conversation-and-history.md) to write Python before they write a script.

### D-toolscript-unknown-call-diagnostic

Unknown external calls are not described as supported host APIs. The runtime lists only the actual Foxwarm host functions; ordinary helpers may appear anywhere in the loaded module.

## Design decisions

### D-toolscript-top-level-source

[2026-10-03] New runs feed ordinary top-level source directly to Monty with `args` as input, without requiring `main(args)`. Native top-level return, final-expression behavior and normal host suspensions are preserved. Explicitly permitted legacy compatibility retains the existing multiline regex for a source that looks like `def main(args)` and appends `main(args)` only for that form. Installed MontySession has no direct named-function invocation API; there is no second feed or new persistence lifecycle. Existing waiting snapshots continue their recorded execution without source rewrite or reparse. Current small examples favor top-level source; real legacy file-backed generator coverage remains. Local/neighbor module import is not implemented.

### D-toolscript-authorized-file-source

**Selected source-input design under [ordinary tool authorization](../threads/tool-dispatch-authorization.md#d-dispatch-generic-tool-authorization) and [endpoint-local paths](../behaviors/nodes-workspaces-and-permissions.md#paths-belong-to-an-environment-and-an-operation).** A file selector locates code; it does not move the VM or change execution authority. The read and run boundaries below implement that distinction.

[2026-10-15] `run_script` and the hidden compatibility starter accept `node` plus `filePath`. Omitted, blank, or `current` Node selectors use the Session's selected Node at invocation; explicit `master` reads Main. Source selection does not move the Monty VM, mutate the Session Node/cwd, or alter nested tools' default Node. Nonblank inline code still wins over filePath, but an explicit Node selector with inline code is rejected. Inline execution retains the existing master builtin-policy target without acquiring a fictional file source.

A file-backed starter is authorized as its own builtin against the actual source `targetNode` and source-aware filePath facts, then independently requires that Node's canonical `read` permission and existing structural restrictions before loading any source. Main source paths reuse Agent/cwd/home/token resolution and generic realpath containment; only this source entry trims surrounding path whitespace, identically for authorization and I/O. Remote path facts retain exact Node identity and are resolved by that Node for [directory rules](./remote-directory-rules.md). Optional-source discovery remains conservative for explicit permitted Nodes.

Before authorization, capture the source Node and cwd for preflight, `read` checks and loading. Later settings cannot retarget the source. Nested tools see live cwd updates in standalone and detached runs. During a [parallel batch](../threads/tool-dispatch-authorization.md#d-dispatch-batch-order), `ParallelScriptPlacement` starts at the group's Node and cwd, sees its own changes immediately and publishes those changes in model order through hand-off.

Main reads complete UTF-8 source directly. Non-master reads use the source-fenced `node-execution` readonly file facade. Primitive providers supply complete filesystem bytes. Authenticated CLI source reads first execute canonical `read`, retaining its local approval hook; denial or error never proceeds to transfer. Programmatic content is used only when metadata proves full-file coverage (`selectedBytes == sizeBytes` and `truncated: false`); otherwise the same source is obtained through existing complete-file transfer, using the actual resolved path when available. Display text and partial content are never executed. Read capability, availability, provider restrictions and complete-transfer/primitive-result checks remain authoritative; unsupported backends fail without fallback. There is no new shared source-size limit, distribution cache or remote VM. Snapshot continuation resumes the owner-scoped saved VM state without reopening or reauthorizing historical source; newly executed nested tool calls retain their own current authorization.

Legacy CLI peers without resolved-path metadata retain target-native absolute/rooted/home/Agent-token handling and same-target cwd for ordinary relative source paths. A Windows cwd plus a drive-relative path on another drive is ambiguous without the target runtime's per-drive cwd; source loading fails with a request for a drive-absolute path instead of guessing. A colon in a POSIX or provider-owned path does not imply Windows semantics.

Subcalls retain their bounded `sessionMessages` presentation records on their existing UI activity metadata; rows written before the list kept one `sessionMessage` per completed send subcall, and readers accept both. An explicit delivery callback records the actual destination without changing the script-visible result, control or send semantics; exact-target post-actions provide the existing Worker fallback. See [Session communication presentation](../threads/session-communication-presentation.md).

### D-toolscript-skill-entry-source

**User decisions (2026-11-23), beside [D-toolscript-authorized-file-source](#d-toolscript-authorized-file-source).** `run_skill` (`ctl skill run`) starts a runnable skill's entry ([runnable skills](./skills.md#runnable-skills)) as an inline `run_script`: `SessionToolExecutor.ExecuteRunSkillAsync` passes the entry's source as `code`, the checked args, the caller's or the skill's mode and `timeoutSecs`, and the `SkillEntry` as `ToolScriptContext.SourceSkill`. The source is disclosed by the skill subsystem under the `run_skill` rule; there is no `source-read` sub-request and no `sourceNode`, and the VM stays Main-local as always. Effect authority is unchanged: nested calls, model requests (assessed as the `run_skill` invocation) and approvals are those of any inline run.

`StartAsync` records `sourceSkill: {name, sourceType, agent, entry, sha256}` (for `--script`, `script` with the resource path in place of `entry`, [skills](./skills.md#skill-access)) and uses the source file's path as `scriptPath` (its file name as `scriptName`, so tracebacks name it). Everything after the start is the run model: the same lean result, foreground budget pause, attended background detach (a top-level `run_skill` gets a `ToolScriptDetach` like `run_script`), nested runs without detach that share the caller's wait scope, and the last-host-call wait. A continuation resumes the snapshot and never rereads the entry.
