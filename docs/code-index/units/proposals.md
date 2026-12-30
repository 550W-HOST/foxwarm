# Unit: Memory and skill proposals

Files: `dotnet/Foxwarm/Proposals/ProposalModel.cs`, `dotnet/Foxwarm/Proposals/ProposalStore.cs`, `dotnet/Foxwarm/Proposals/ProposalRecords.cs`, `dotnet/Foxwarm/Proposals/SqliteProposalDatabase.cs`, `dotnet/Foxwarm/Hosted/Postgres/PgProposalDatabase.cs`, `dotnet/Foxwarm/Hosted/Schema/Migrations/0402_proposals.sql`, `dotnet/Foxwarm/Proposals/ProposalValidation.cs`, `dotnet/Foxwarm/Proposals/ProposalService.cs`, `dotnet/Foxwarm/Proposals/ProposalService.Runs.cs`, `dotnet/Foxwarm/Proposals/ProposalService.Review.cs`, `dotnet/Foxwarm/Proposals/FactPromotion.cs`, `dotnet/Foxwarm/Proposals/ReviewPrompts.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Review.cs`, `dotnet/Foxwarm/MessageRouter.UserProposals.cs`, `dotnet/Foxwarm/Proposals/ProposalTools.cs`

Secondary files: `dotnet/Foxwarm/Sessions/AgentCatalog.Metadata.cs`, `dotnet/Foxwarm/Sessions/SessionManager.ApprovalPlan.cs`, `dotnet/Foxwarm/Tools/Authorization/OperationDeclarations.Capabilities.cs`, `dotnet/Foxwarm/Sessions/Compaction/ArchiveControlTools.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUiRealtime.cs`, `dotnet/Foxwarm/Tools/MemoryTools.cs`, `dotnet/Foxwarm/Tools/Ctl/CtlCommands.json`, `dotnet/Foxwarm/Tools/SessionToolExecutor.cs`, `dotnet/Foxwarm/Models/ModelRequestScope.cs`, `dotnet/Foxwarm/Vector/VectorRows.cs`

`AgentCatalog.Metadata` stores the per-Agent `review` settings; `MemoryTools` supplies the shared path resolution and atomic writes; the registry declares the `proposals` noun and `session review` for user and model ingress (`proposals settings` user-only); `ProposalTools` is the model front end (builtins `proposals` and `review_session`); `WebUIChannel.Proposals` is the administrator WebUI's route set ([WebUI Proposals](./webui-proposals.md)); `SessionManager.ApprovalPlan` lists a decision's own write or Task request in the call's approval plan; `ArchiveControlTools.StopAsync` carries the `review` flag of `stop_session`; the executor carries the review dispatch gate; `ModelRequestScope.Review` names review requests; `VectorRows.FactHash` is the fact identity both Vector and the fact ledger use.

## Purpose

Lessons that would improve an Agent's memory or skills are proposed by a model and decided by a person. A proposal names one change: exact replacements in an Agent's top-level memory file or an Agent-local or shared skill file, a new skill file, or a note for work nobody here edits directly. Nothing is applied without the administrator's decision.

### D-proposals-v1

**User decisions (2026-12-06), after an offline evaluation on real history.**

- v1 is a proposal store, the `/proposals` user command, weekly fact promotion and a manual `/review`. There is no automatic friction trigger and no WebUI view beyond the command.
- The administrator applies memory and Agent-local skill edits directly: base-hash check, exact replacements, the memory tools' Main services. Tool authorization governs Session tool calls; an administrator decision is not one, so no Agent policy is consulted or bypassed.
- A `note` (a repository document, the Code Index, a global skill, Foxwarm itself, any file the administrator doesn't edit directly) is not applied. Accepting it hands it to a Session of the owning Agent, by default that Agent's main Session or one the administrator names, as a Task to judge and carry out. Only a Session working in that project can judge and execute such a change.
- Facts are grouped across the inheritance family; a proposal may target the shared Agent even when its facts came from one member.
- Direct filing of memory proposals (`ctl memory propose`) is deferred.

**User decisions (2026-12-07, q-f4e6fc0835)** amend v1:

- The administrator WebUI gets a Proposals view covering everything `/proposals` and `/review` do, plus editing a proposal before accepting it and a per-Agent place to turn review on. Scoped identities see neither proposals nor actions.
- Models get `ctl` access: list, show, accept, reject, fact promotion and `session review`, and the `review` flag of `session stop`. Changing review settings stays user-only (`proposals settings` has user ingress only).
- A Session never gets through a decision more than its own permission to edit the target file (see [Model access](#model-access)).
- Sessions filing proposals themselves stays deferred.
- The HTTP routes and the model path call the same `ProposalService` operations; there is no parallel mechanism.

## Shared skill proposals

**User decision (2026-12-17).** The model command `ctl skill propose <skill> <path> (--content @text | --edits @edits) --reason @reason` files one change for an administrator to accept or reject. It does not need review enabled. Manual reviews can also target [shared skills](./skills.md#shared-skills); fact promotion stays within the family. Only an administrator can decide these proposals, even if a Session has file-write permission. Acceptance uses the ordinary stale, rebase and edit checks.

- The only direct target is a shared file. Skill names and paths can both be nested. Supply complete text for a new file or exact `{oldText,newText}` replacements for an existing file. One call allows at most 20,000 characters including both sides of all replacements. The one-line reason (at most 400 characters) summarizes the change. The record has `source: direct`, the caller's Agent and Session, and no review run or evidence locators.
- Shared files use `target.agent: @skills`, a reserved skill-only target resolved directly in the installation namespace. They reach every Agent subject to name precedence and policy. The producer's family can see its own submissions; other families receive no proposal ID on a duplicate. Review repair errors omit the text of a shared file.
- The model command targets `proposals` with `action: proposeSkill` (`agent.view` on the caller's Agent). For edits, `skill-read` authorizes the corresponding `skill load`, including the resource path where relevant. Before checking whether a proposed new file exists, the same obligation authorizes loading the containing shared skill's manifest. The first manifest on the shared path determines that skill even if the caller split the name and resource path elsewhere. The winning source must be shared. A new skill has no existing manifest to authorize. Creating a draft grants neither write access nor decision authority. The `restricted-worker` default hides and denies the command.

## Store

`IStorageContext.Proposals` keeps `state/proposals.sqlite` outside Agent folders in file mode. In hosted mode it uses four tenant tables (migration 0402, additive, reader floor 1). A filing and duplicate occurrence update run in one transaction; PostgreSQL serializes writers per tenant and applies the normal lease fence and RLS. It holds proposals, the run ledger (`review_runs`), per-Session review watermarks and the fact ledger. It is Main-owned, Agent-level state like `TaskStore`; it never hydrates Sessions.

- A proposal is filed under the Agent that owns its target (`target.agent`; for a note, the Agent whose Sessions should carry it out). `/proposals list` for an Agent also shows proposals made from that Agent's Sessions.
- Statuses: `open`, `accepted`, `rejected`, `stale`. A note's acceptance records the handoff Session and Task.
- Direct filings match only an `open` proposal for the same target with identical content or the same ordered replacements. Rewording the reason leaves the match intact. A revised payload or a resubmission after rejection can be filed again.
- Review and fact producers match a normalized rule (case, punctuation and whitespace folded) against `open`, `stale` or `rejected` proposals for the same target. An open or stale duplicate records the new evidence as an occurrence; a rejected one stays rejected.
- Rejecting a fact-promotion proposal marks its facts `dropped` with `rejected:<id>`.

## Settings

Per Agent in Agent metadata, next to `defaultNode`, not inherited through `agent.inherit`, off by default: `review.enabled` admits `/review` and `/proposals facts` for the Agent; `review.facts: weekly` schedules fact promotion. `/proposals settings [--agent-name] [--review on|off] [--facts weekly|off]` shows and changes them. There is no installation switch: the manual commands are administrator actions, and the only scheduled producer is per-Agent opt-in.

## Decisions and apply path

`ProposalService.AcceptAsync` and `RejectAsync` take a `ProposalDecider`: the label recorded in `decidedBy`, an optional authorization callback that runs before anything changes (the stale mark included), and the Task creator a note's handoff uses. `ProposalDecider.Administrator` (the commands' channel actor, `webui:administrator` for the WebUI) has no callback and creates the Task as the user; a Session's decider is built by `ProposalTools.Decider`.

- Memory and skill targets resolve through `ProposalTargets`: an existing Agent's top-level `*.md` memory file through `MemoryTools.ResolvePath` (traversal and link rejection), the installation addition `00_SYSTEM.local.md` as Agent `framework`, or a file inside the Agent's own `skills/<name>/` or the installation's `@skills/<name>/` with relative-path shape and no linked component. Global and inherited-from-elsewhere skills, the bundled framework prompt and anything else are notes.
- The current file is read and every edit applied with exact-replacement semantics (`ProposalText.Apply`: each `oldText` occurs once in the current text, edits don't overlap). If the SHA-256 differs from the proposal's base but every edit still applies, the reply asks for `--rebase`; if an edit no longer applies, the proposal becomes `stale` and the file is untouched. A created skill file must not exist yet.
- Physical folders use `MemoryTools.WriteAtomic`. With an Agent store, validation and preview read the tenant file; acceptance writes against the generation read with its text (0 for a new skill file), subject to normal store limits. The edit reaches Sessions at their next snapshot rebuild, like any memory edit; there is no forced refresh ([D-request-prefix-stability](../overview.md#d-request-prefix-stability)).
- A note creates a user Task (`TaskService.ExecuteAsUserAsync`, which notifies its owner) for `--session-id` or `<agent>/main`. The Task description carries the subject, proposed rule, reason, details, evidence with its source Session, the administrator's note and the proposal ID. A missing Session asks for `--session-id`.
- `/proposals reject <id> [reason]` records the reason; later producers see rejected proposals so the same lesson isn't proposed again.
- **Edited acceptance** (WebUI only). `AcceptAsync` with `edits` (or `content` for a new skill file) applies the decider's version instead of the proposed one. `ValidateEdited` checks it with the producer's rules against the current file: each `oldText` occurs once, edits don't overlap, a memory file gains at most 800 characters, a new file is non-empty and at most 20,000 characters. A failure is the decider's to fix: the proposal is not marked stale. The base-hash confirmation doesn't apply because the replacements were written against the current file. The record keeps the proposed edits and adds `appliedEdits` or `appliedContent`; `Proposal.Edited` marks the difference.
- `PreviewAsync` reports what accepting would do now without changing anything: `applies`, `rebase` (base changed, every edit applies), `stale` (with the reason), `note` or `decided`, with the current file text.

Restricted WebUI identities can't run command heads or reach the Proposals routes, so the administrator, authorized channel users and Sessions under their own authority decide.

## Model access

`ProposalTools` declares two builtins reached through `ctl` (static declarations, registered once with the other Main builtins, so declarations stay per registry, not per request; [D-request-prefix-stability](../overview.md#d-request-prefix-stability)): `proposals` (`action` list, show, accept, reject, facts, proposeSkill) and `review_session`. `stop_session` takes `review: true` to cancel a running review instead of stopping the turn. Activity classifies list/show as reads, accept/reject/facts as config changes and `review_session` as a Session action.

- **Family scope.** A Session sees only proposals filed under, or produced from, Agents of its Agent family (`ProposalService.Family`: `agent.inherit` in either direction, as fact promotion uses). `list --agent-name` outside the family is reported as not available; show, accept and reject of another family's proposal report it as not found.
- **Decisions under the Session's own authority.** `ProposalTools.Requests` builds what the decision needs as the Session's own calls: each replacement of an Agent memory file as its `edit_memory` of that file (with `agentName`), an Agent-local skill file or the framework addition as its master `edit` (`write` for a new file), and a note as its `task` create for the Session the note goes to. `AuthorizeAsync` gates each through `SessionManager.AuthorizeToolAsync`, the owner the ordinary memory and file tools use, so a `deny` refuses and an `ask` asks; the approval plan (`ProposalChecks`) lists them as checks of the `proposals` call, so one approval covers the call. A note's Task is created by `TaskService.ExecuteForToolAsync`, with the Session as creator. With an Agent store, a Session decides its own skill changes under its `@agent` file authority. The endpoint cannot edit another Agent’s skills or the installation prompt; an administrator can decide those. Reject needs the same authority as accept. The decision records `session:<id>`.
- **Review and facts** still need `review.enabled` of the Agent (`facts` runs for the calling Session's Agent). Reviewing another Session first authorizes the caller's `view_session` of it.
- **Policy.** Under default authorization (no policy) every Session sees and may call the commands; the decision is then bounded by its memory and file write rules. The `restricted-worker` template's final `deny-everything-else` rule hides `ctl proposals` and `ctl session review` from its help and refuses them, and its `no-memory-writes` rule would refuse a memory decision anyway.


## Review job and read-only gate

### D-proposals-review-job

**Coordinator decision (2026-12-06).** Every model request is issued for a Session and recorded against it (journal, usage, cost, authorization context), so producers run as a job of a Session, never as a direct request from Main. Reviews use the Session's own model and effort; v1 has no model override.

`SessionManager.RunReviewJobAsync` runs one detached job on an exact Session owner, like BTW: it captures the prompt-cache key and snapshot, renders base instructions, memory snapshot, the Session's ordinary tool declarations and its active history exactly as a normal request does, and appends one instruction after them ([D-request-prefix-stability](../overview.md#d-request-prefix-stability)). Investigation retains the Session's local declarations; `ConfiguredModelRequests.Plan` excludes hosted tools and tool-related provider overrides for review purposes. Requests use `ModelRequestScope.Review` (an `openai-ws` leaf uses the background-planner connection) and the producer's journal purpose (`review`, `review-facts`), so usage is attributed to the Session and purpose by the existing ledger.

- Nothing is written to the Session: no history row, busy window, queue item, runtime phase or display notice. Results go to the proposal store and to the command conversation.
- Tool calls go through a separate unattended `SessionToolExecutor` whose `DispatchGate` (`ReviewGate`) admits only `read`, `read_memory`, `skill` list/load, `recall`, `get_archived_messages`, `get_archived_blocks` and `task` get/list, decided on the resolved capability so `ctl` and direct forms are alike. Admitted calls keep the Session's ordinary authorization. Every other call, and any call that would ask for approval, gets one fixed refusal naming the allowed set, without dispatch. The refusal is explained because unexplained denials provoke retries.
- **Completion budget (2026-12-30).** Each manual review or fact batch announces up to nine read rounds and reminds the model of the remaining budget after each tool step. At exhaustion, or when reported input including cache exceeds three times the first input, the next request asks for the final answer with no tools. An answer can arrive earlier. Up to two corrections also run without tools. A further tool request fails without dispatch. Model-facing repair instructions stay separate from the displayed cause (no answer, invalid format or failed validation).
- The final answer is one fenced JSON block, validated by `ProposalValidator`: shape, kind, target containment (memory and skill targets only in Agents the producer may edit), resolvable evidence, `oldText` matching the current file once (repair shows current text except for shared skills), memory additions of at most 800 characters, at most 3 proposals per review and 5 per fact run. Valid proposals are kept when others stay invalid after the repairs.
- At most one run per Session (fact promotion: per Agent) and 2 at once in the installation; later runs wait in memory and start in the order they were requested. A run cancelled while it waits reports `Cancelled` and never starts, even when a slot is freed at the same moment (`SemaphoreSlim` can still grant it, so `TryStart` checks the token after acquiring). Shutdown cancels them, and a run left `running` by an earlier process is closed as `cancelled` at startup; nothing resumes.

## Fact promotion

Each tenant owner runs the scheduler for its own Agents. Per Agent with `review.enabled` and `review.facts: weekly`, `ProposalService` starts a run when the last one is at least 7 days old (checked hourly); `/proposals facts` runs it now. The run belongs to the Agent's `<agent>/fact-review` Session, created on first use and reused; its history stays empty.

- **Family.** The Agent plus every Agent connected to it through `agent.inherit` in either direction. A proposal may target any family member, including the shared Agent when the facts came from one member.
- **Input.** Memory facts of level-1 blocks of the family from the last 90 days, read through `IArchiveStore.ReadFactBlocks` from `archive_blocks.memory_facts_json` (the authority; a missing Archive file reads as no facts). Each fact occurrence enters the fact ledger as `pending`; occurrences share a hash when kind and normalized text match (`VectorRows.FactHash`). Without a pending fact, the run records `No new facts.` and makes no model request.
- **Request.** The instruction lists the family and its inheritance, verbatim memory of family Agents outside the fact-review Session's own snapshot, Agent-local skills of the family, open, stale and recently rejected proposals of the family (at most 60, with rejection notes), and the facts grouped by hash with state, Sessions, blocks and a lexical "possibly covered by" hint when a backticked token of the fact appears in a family memory file. Each batch prioritizes user-stated preferences and decisions, then recurring facts. It includes up to 64 pending hashes in 28,000 characters and up to eight decided reference groups within 32,000 characters total. A run stops after three batches or five new or matched proposals.
- **Recurrence rule (host-checked).** A proposal cites at least one pending fact, and its facts come from at least two Sessions or two Agents, or include a preference or decision the user stated.
- **Ledger.** Every pending hash needs a proposal citation, a `covered` location or a `dropped` reason. Decided groups can establish recurrence. `ProposalStore.SaveFactBatch` files proposals, updates the run count and transitions only the reviewed pending occurrences in one transaction. Matching a rejected proposal records `dropped(rejected:<id>)`; other proposal evidence becomes `promoted(<id>)`. Later batches refresh states against the same archive snapshot. After cancellation, restart or failure, the next run picks up remaining pending facts.
- **Outcome.** `done` means the backlog was exhausted, even when nothing merited a proposal. A limit or failure after saving results yields `partial`; a failure without results yields `failed`. Explicit cancellation remains `cancelled`. Details give reviewed and pending counts. Reading a legacy zero-result fact run with the exact twelve-round exhaustion message projects it as failed without rewriting stored history.

## Manual review

`/review [msg#a-b | msg#n | B#id] [--session-id]` (`session review`; user and model ingress) reviews a range of a Session's own history for lessons, on the Session's model and effort, as a review job of that Session. It needs `review.enabled` for the Session's Agent.

- Without a range it covers raw seqs after the Session's review watermark through the newest message; with nothing new it asks for a range. A block locator covers that block's raw range. Watermarks are Main-owned, keyed by canonical Session ID, and advance to the reviewed range's end only after a fully validated answer. A failed review that filed valid proposals is partial; its range remains available.
- The instruction names the range, the friction scores of active summary blocks overlapping it ([D-context-block-execution-friction](../threads/context-compaction.md#d-context-block-execution-friction)), skills loaded in its active raw rows (the compaction skill-load scan), open, stale and recently rejected proposals of the Agent family, and, when part of the range is already summarized, how to recall it.
- Memory and skill targets are limited to the Session's inheritance chain, the framework addition and shared skills; evidence must be `msg#` or `B#` locators of this Session. At most 3 proposals.
- `/stop --review` (and `ctl session stop <id> --review`) cancels a running review; an ordinary Stop doesn't.

## WebUI status

A review writes nothing to its Session, so the WebUI never reads review state from a Session row. `ProposalStore.Changed` (proposal filed or updated, run started or finished) and `ProposalService` (settings, run start and end) raise `ProposalService.Changed`; `WebUiRealtime` turns it into a data-free `proposals-changed` notice for list subscribers (administrator only), and clients reread `/api/proposals*`. Running reviews come with the installation-wide `GET /api/proposals/summary` (`ProposalService.RunningReviews`, the in-memory run registry), so opening a Session reads nothing; `/api/sessions/{id}/review` (latest runs from `review_runs`, the produced proposals by `runId`) is read for a finished review's result. The routes are in [WebUI Proposals](./webui-proposals.md).

## Tests

`ProposalAuthorityTests` covers family scope, authorization, restricted-worker policy and command ingress. `WebUiProposalRoutesTests` checks scoped refusal and administrator reads, decisions and settings. `packages/webui/test/mainHostProposals.e2e.mjs` exercises the browser path.

`ProposalStoreTests` covers validation, rebase, containment, deduplication and decisions. `FactPromotionTests` covers the read gate, tool-free completion and repairs, bounded backlogs, continuation after failure or cancellation, legacy error display, scheduling and concurrency. `SessionReviewTests` checks the investigation prefix, final requests across provider protocols, Session isolation and the watermark.

`HostedStartupTests.Reviews_and_weekly_facts_use_the_owner_stores_and_platform_budget` covers PostgreSQL, scheduled promotion, settlement and budget refusal. `HostedAgentStoreTests.Skill_decisions_keep_folder_authority_generations_and_quotas` covers Session decisions in the hosted Agent folder. `RuntimeWakeupSourcesTests` checks the release deadline for weekly opt-in; [import](./hosted-import.md) and [export](./hosted-export.md) tests cover the four tables in full and selected transfers.
