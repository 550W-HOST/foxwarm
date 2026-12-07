# Unit: Memory and skill proposals

Files: `dotnet/Foxwarm/Proposals/ProposalModel.cs`, `dotnet/Foxwarm/Proposals/ProposalStore.cs`, `dotnet/Foxwarm/Proposals/ProposalValidation.cs`, `dotnet/Foxwarm/Proposals/ProposalService.cs`, `dotnet/Foxwarm/Proposals/ProposalService.Runs.cs`, `dotnet/Foxwarm/Proposals/ProposalService.Review.cs`, `dotnet/Foxwarm/Proposals/FactPromotion.cs`, `dotnet/Foxwarm/Proposals/ReviewPrompts.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Review.cs`, `dotnet/Foxwarm/MessageRouter.UserProposals.cs`

Secondary files: `dotnet/Foxwarm/Sessions/AgentCatalog.Metadata.cs`, `dotnet/Foxwarm/Tools/MemoryTools.cs`, `dotnet/Foxwarm/Tools/Ctl/CtlCommands.json`, `dotnet/Foxwarm/Tools/SessionToolExecutor.cs`, `dotnet/Foxwarm/Models/ModelRequestScope.cs`, `dotnet/Foxwarm/Vector/VectorRows.cs`

`AgentCatalog.Metadata` stores the per-Agent `review` settings; `MemoryTools` supplies the shared path resolution and atomic writes; the registry declares the user-only `proposals` noun; the executor carries the review dispatch gate; `ModelRequestScope.Review` names review requests; `VectorRows.FactHash` is the fact identity both Vector and the fact ledger use.

## Purpose

Lessons that would improve an Agent's memory or skills are proposed by a model and decided by a person. A proposal names one change: exact replacements in an Agent's top-level memory file or an Agent-local skill file, a new skill file, or a note for work nobody here edits directly. Nothing is applied without the administrator's decision.

### D-proposals-v1

**User decisions (2026-12-06), after an offline evaluation on real history.**

- v1 is a proposal store, the `/proposals` user command, weekly fact promotion and a manual `/review`. There is no automatic friction trigger and no WebUI view beyond the command.
- The administrator applies memory and Agent-local skill edits directly: base-hash check, exact replacements, the memory tools' Main services. Tool authorization governs Session tool calls; an administrator decision is not one, so no Agent policy is consulted or bypassed.
- A `note` (a repository document, the Code Index, a global skill, Foxwarm itself, any file the administrator doesn't edit directly) is not applied. Accepting it hands it to a Session of the owning Agent, by default that Agent's main Session or one the administrator names, as a Task to judge and carry out. Only a Session working in that project can judge and execute such a change.
- Facts are grouped across the inheritance family; a proposal may target the shared Agent even when its facts came from one member.
- Sessions filing proposals themselves (`ctl memory propose`) is deferred.

## Store

`ProposalStore` keeps `state/proposals.sqlite`, outside Agent folders so Agent backups don't churn. It holds proposals, the run ledger (`review_runs`), per-Session review watermarks and the fact ledger. It is Main-owned, Agent-level state like `TaskStore`; it never hydrates Sessions.

- A proposal is filed under the Agent that owns its target (`target.agent`; for a note, the Agent whose Sessions should carry it out). `/proposals list` for an Agent also shows proposals made from that Agent's Sessions.
- Statuses: `open`, `accepted`, `rejected`, `stale`. A note's acceptance records the handoff Session and Task.
- Duplicates: before storing, a proposal whose normalized rule (case, punctuation and whitespace folded) matches an `open`, `stale` or `rejected` proposal for the same target is not stored. An open or stale match records the new evidence as an occurrence; a rejected one stays rejected.
- Rejecting a fact-promotion proposal marks its facts `dropped` with `rejected:<id>`.

## Settings

Per Agent in Agent metadata, next to `defaultNode`, not inherited through `agent.inherit`, off by default: `review.enabled` admits `/review` and `/proposals facts` for the Agent; `review.facts: weekly` schedules fact promotion. `/proposals settings [--agent-name] [--review on|off] [--facts weekly|off]` shows and changes them. There is no installation switch: the manual commands are administrator actions, and the only scheduled producer is per-Agent opt-in.

## Decisions and apply path

`ProposalService.AcceptAsync`:

- Memory and skill targets resolve through `ProposalTargets`: an existing Agent's top-level `*.md` memory file through `MemoryTools.ResolvePath` (traversal and link rejection), the installation addition `00_SYSTEM.local.md` as Agent `framework`, or a file inside the Agent's own `skills/<name>/` with relative-path shape and no linked component. Global and inherited-from-elsewhere skills, the bundled framework prompt and anything else are notes.
- The current file is read and every edit applied with exact-replacement semantics (`ProposalText.Apply`: each `oldText` occurs once in the current text, edits don't overlap). If the SHA-256 differs from the proposal's base but every edit still applies, the reply asks for `--rebase`; if an edit no longer applies, the proposal becomes `stale` and the file is untouched. A created skill file must not exist yet.
- The write is `MemoryTools.WriteAtomic`. The edit reaches Sessions at their next snapshot rebuild, like any memory edit; there is no forced refresh ([D-request-prefix-stability](../overview.md#d-request-prefix-stability)).
- A note creates a user Task (`TaskService.ExecuteAsUserAsync`, which notifies its owner) for `--session-id` or `<agent>/main`. The Task description carries the subject, proposed rule, reason, details, evidence with its source Session, the administrator's note and the proposal ID. A missing Session asks for `--session-id`.
- `/proposals reject <id> [reason]` records the reason; later producers see rejected proposals so the same lesson isn't proposed again.

Restricted WebUI identities can't run command heads, so only the administrator and authorized channel users decide.

## Review job and read-only gate

### D-proposals-review-job

**Coordinator decision (2026-12-06).** Every model request is issued for a Session and recorded against it (journal, usage, cost, authorization context), so producers run as a job of a Session, never as a direct request from Main. Reviews use the Session's own model and effort; v1 has no model override.

`SessionManager.RunReviewJobAsync` runs one detached job on an exact Session owner, like BTW: it captures the prompt-cache key and snapshot, renders base instructions, memory snapshot, the Session's ordinary tool declarations and its active history exactly as a normal request does, and appends one instruction after them ([D-request-prefix-stability](../overview.md#d-request-prefix-stability)). The tool declarations are not filtered. Requests use `ModelRequestScope.Review` (an `openai-ws` leaf uses the background-planner connection; Anthropic search pauses continue) and the producer's journal purpose (`review`, `review-facts`), so usage is attributed to the Session and purpose by the existing ledger.

- Nothing is written to the Session: no history row, busy window, queue item, runtime phase or display notice. Results go to the proposal store and to the command conversation.
- Tool calls go through a separate unattended `SessionToolExecutor` whose `DispatchGate` (`ReviewGate`) admits only `read`, `read_memory`, `skill` list/load, `recall`, `get_archived_messages`, `get_archived_blocks` and `task` get/list, decided on the resolved capability so `ctl` and direct forms are alike. Admitted calls keep the Session's ordinary authorization. Every other call, and any call that would ask for approval, gets one fixed refusal naming the allowed set, without dispatch. The refusal is explained because unexplained denials provoke retries.
- Bounds: 12 rounds; up to 2 repair rounds for an invalid final answer; once a round's input exceeds 3 × the first round's input, further tool calls get a budget refusal.
- The final answer is one fenced JSON block, validated by `ProposalValidator`: shape, kind, target containment (memory and skill targets only in Agents the producer may edit), resolvable evidence, `oldText` matching the current file once (the repair message shows the current text), memory additions of at most 800 characters, at most 3 proposals per review and 5 per fact run. Valid proposals are kept when others stay invalid after the repairs.
- At most one run per Session (fact promotion: per Agent) and 2 at once in the installation; later runs wait in memory. Shutdown cancels them, and a run left `running` by an earlier process is closed as `cancelled` at startup; nothing resumes.

## Fact promotion

Per Agent with `review.enabled` and `review.facts: weekly`, `ProposalService` starts a run when the last one is at least 7 days old (checked hourly); `/proposals facts` runs it now. The run belongs to the Agent's `<agent>/fact-review` Session, created on first use and reused; its history stays empty.

- **Family.** The Agent plus every Agent connected to it through `agent.inherit` in either direction. A proposal may target any family member, including the shared Agent when the facts came from one member.
- **Input.** Memory facts of level-1 blocks of the family from the last 90 days, read from `archive_blocks.memory_facts_json` (the authority; a missing Archive file reads as no facts). Each fact occurrence enters the fact ledger as `pending`; occurrences share a hash when kind and normalized text match (`VectorRows.FactHash`). Without a pending fact, the run records `No new facts.` and makes no model request.
- **Request.** The instruction lists the family and its inheritance, verbatim memory of family Agents outside the fact-review Session's own snapshot, Agent-local skills of the family, open, stale and recently rejected proposals of the family (at most 60, with rejection notes), and the facts grouped by hash with state, Sessions, blocks and a lexical "possibly covered by" hint when a backticked token of the fact appears in a family memory file. Facts are bounded to about 200,000 characters, pending first.
- **Recurrence rule (host-checked).** A proposal cites at least one pending fact, and its facts come from at least two Sessions or two Agents, or include a preference or decision the user stated.
- **Ledger.** Facts of a filed proposal become `promoted(<id>)`; of a proposal matching a rejected one, `dropped(rejected:<id>)`; `covered` and `dropped` lists in the answer record their reason. Decided facts are shown in later runs only for recurrence.

## Manual review

`/review [msg#a-b | msg#n | B#id] [--session-id]` (`session review`, user ingress only) reviews a range of a Session's own history for lessons, on the Session's model and effort, as a review job of that Session. It needs `review.enabled` for the Session's Agent.

- Without a range it covers raw seqs after the Session's review watermark through the newest message; with nothing new it asks for a range. A block locator covers that block's raw range. Watermarks are Main-owned, keyed by canonical Session ID, and advance to the reviewed range's end when the reviewer answered.
- The instruction names the range, the friction scores of active summary blocks overlapping it ([D-context-block-execution-friction](../threads/context-compaction.md#d-context-block-execution-friction)), skills loaded in its active raw rows (the compaction skill-load scan), open, stale and recently rejected proposals of the Agent family, and, when part of the range is already summarized, how to recall it.
- Memory and skill targets are limited to the Session's inheritance chain plus the framework addition; evidence must be `msg#` or `B#` locators of this Session. At most 3 proposals.
- `/stop --review` cancels a running review; an ordinary Stop doesn't.

## Tests

`ProposalStoreTests` covers the hash check and `--rebase`, stale proposals, skill-file creation and containment, the note handoff Task, duplicate occurrences and rejection, per-Agent settings and validator errors. `FactPromotionTests` drives a scripted provider through a fact run (unfiltered declarations in every round, refused `exec` and memory writes with no effect, an admitted memory read, a recurrence repair, ledger states, empty fact-review history), the weekly cooldown and opt-in, per-key and installation run limits, and gate admission in direct and `ctl` form. `SessionReviewTests` runs `/review` after a normal turn and checks the unchanged Session (history, version, cache key), identical instructions and declarations, the normal request's input as the review request's prefix, the refused call, the filed proposal and the watermark.
