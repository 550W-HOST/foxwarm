# Unit: Memory and skill proposals

Files: `dotnet/Foxwarm/Proposals/ProposalModel.cs`, `dotnet/Foxwarm/Proposals/ProposalStore.cs`, `dotnet/Foxwarm/Proposals/ProposalValidation.cs`, `dotnet/Foxwarm/Proposals/ProposalService.cs`, `dotnet/Foxwarm/Proposals/ProposalService.Runs.cs`, `dotnet/Foxwarm/MessageRouter.UserProposals.cs`

Secondary files: `dotnet/Foxwarm/Sessions/AgentCatalog.Metadata.cs`, `dotnet/Foxwarm/Tools/MemoryTools.cs`, `dotnet/Foxwarm/Tools/Ctl/CtlCommands.json`

`AgentCatalog.Metadata` stores the per-Agent `review` settings; `MemoryTools` supplies the shared path resolution and atomic writes; the registry declares the user-only `proposals` noun.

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

## Tests

`ProposalStoreTests` covers the hash check and `--rebase`, stale proposals, skill-file creation and containment, the note handoff Task, duplicate occurrences and rejection, per-Agent settings and validator errors.
