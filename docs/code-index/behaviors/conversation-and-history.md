# Behavior: conversation and history

For developers and Agents changing history, working instructions, or Chat. This page owns the observable distinction between the current conversation, model context, historical originals, and durable Agent memory, including when instruction changes reach the model. It is not a transcript format specification. [Sessions and Agents](./sessions-and-agents.md) owns choosing, creating, and reorganizing the lifetime that uses this context.

Product atlas journeys that show this behavior: [J04 session-list](../units/product-atlas.md#j04-session-list), [J07 memory](../units/product-atlas.md#j07-memory), [J15 tool-activity](../units/product-atlas.md#j15-tool-activity).

## Four things that are not interchangeable

**Governing requirements; directly requested.** Keep historical originals retrievable after clear/deletion, let active context evolve independently, and distinguish reusable Agent instructions from conversation state. The storage, compaction and display designs linked below implement those separate lifetimes; their current file or cache layout is not the requirement.

| Surface | What it represents | What reading it changes |
| --- | --- | --- |
| Active history | The Session's current ordered messages, including retained raw rows, CTX summaries, and display-only notices. Model requests use its model-visible content, together with the system prompt and other request inputs. | Inspection does not restore older originals into context. |
| Chat in Conversation view | A readable, active-backed projection: current ordinary rows plus originals represented by surviving CTX blocks, within the loaded history. | Loading, scrolling, and expanding Activity change presentation, not active history. |
| Archive / independent History viewer | Immutable originals and block records, with effective alias and fork lineage. They remain available after active deletion or clear. | Browser inspection is read-only. Agent recall returns selected evidence as a tool result; it does not restore the archived rows as active messages. |
| Agent memory | Files selected for the Session's system-prompt snapshot, potentially inherited from other Agents. This is durable guidance, not a second conversation log. | Reading a file, changing it, and [adopting changed instructions](#when-do-changed-instructions-reach-the-model) are different actions. |

Active history is not the entire provider request, and not every active row is model-visible. Display-only notices can be visible to a human without entering provider replay, compaction summaries, or embeddings. Temporary streams, optimistic sends, and queued previews are not committed history; [messages and turns](./messages-and-turns.md) owns when admitted input becomes canonical and can affect a request.

Archive is not a fallback for repairing active history. Compaction summarizes the active payload, including already-pruned tool results or edited wording, rather than silently substituting the original bytes. Technical authority and fail-closed persistence rules remain in [active-history authority](../threads/context-compaction-and-recall.md#d-context-active-history-authority).

### D-acp-recent-history

**User decision (2026-12-17).** ACP Sessions, including Claude Code, keep recent history in Foxwarm and load older messages on demand in Conversation, Grouped and Detailed. The external agent retains its own model context. Moving a row out of the recent window does not remove it from Chat, submit it to the agent again, or request a summary. `view_session` and active-context statistics cover the recent window. Global search can still jump to a surviving older message. In-pane Find works over loaded messages, or the whole surviving conversation on request.

For ACP, `/session delete-messages` counts from either end of the surviving conversation, and `/session clear-reasoning` also covers its older pages. Clear starts a fresh conversation. As with native Sessions, removed content remains available in the independent Archive viewer. See [rolling transcript](../units/session-acp-runtime.md#rolling-transcript) and [Chat synchronization](../units/webui-chat.md).

## Which instructions are in the working context?

A memory-backed Session uses a retained system-prompt snapshot, not a fresh scan of every instruction file on every request. Its selected memory sources, skill catalog, and ordinary loaded tool results have different lifetimes:

| Source/action | What the model can receive | What it does not do |
| --- | --- | --- |
| Default memory selection | [Framework prompt](#framework-prompt-sources) followed by inherited/current Agent memory, with applicable Session/model filtering. | Does not insert another Agent's conversation or copy its whole workspace. |
| Explicit `systemPromptFiles` | Replaces default memory-file selection in listed order. An explicit empty list selects no memory files; omission keeps defaults. Catalog and generated directory/recall guidance remain. | Not an extra-file append to default memory. [Creator authority](#custom-prompt-files-and-creator-authority) governs admission. |
| Skill catalog in the snapshot | Names, descriptions, and winning sources so the Agent can choose relevant instructions. A runnable skill's line adds `<run>` with its one-line effect and, when it declares arguments, `<args>` with their compact JSON Schema, and a catalog listing one adds a sentence naming `ctl skill run` ([runnable skills](../units/skills.md#runnable-skills)). A catalog without a runnable skill keeps its exact earlier bytes. | Not the full skill bodies, an eager read of resources, or a grant of tool capabilities. |
| `skill` with `action: "load"` | The resolved entry document and a bounded listing of supporting resource paths, through the ordinary tool-result path. | Does not automatically load those resources or attach the full skill permanently to every future prompt. |
| `ctl skill run <name>` | The result of running that skill's entry script as an ordinary ToolScript run ([running a skill entry](./automation-and-scheduled-work.md#run-a-skills-entry)). | Does not load `SKILL.md` into the context. |
| Read a resource or historical evidence | The selected content returned by that authorized operation. | Not a memory-file write or reinsertion of archived messages into active history. |

Ongoing Agent inheritance selects reusable sources for later snapshots. One-time memory copying initializes independent files and does not keep them synchronized. Ongoing inheritance rejects self/cyclic relationships and source Agents marked `inheritable: false`; copying is a separate choice, not an implicit inheritance relationship or permission grant. Skill resolution uses local, inherited, installation-wide shared and global sources, in that order, with the first valid match winning. A directory containing `SKILL.md` is a skill boundary; nested documents are resources, not automatically additional catalog entries. Exact source order, filtering, and resource bounds remain in [prompt assembly](../threads/conditional-memory-snapshots.md) and [skills](../units/skills.md#shared-skills).

### Framework prompt sources

**Directly requested (2026-11-04).** Framework prompt updates must reach existing installations; installation instructions must survive them.

- The bundled `templates/agents/00_SYSTEM.md` is the live base, read at snapshot build and never copied into the installation.
- [2026-12-09] While the WebUI mode is simple, the default Agent's top-level Sessions also get the bundled `templates/agents/simple-mode.md` right after the base, as part of the stable snapshot ([D-webui-simple-mode](../units/webui-simple-mode.md#d-webui-simple-mode)).
- [2026-12-17, user decision] A hosted deployment can add [operator instructions](../units/hosted-config.md#operator-prompt) after the base and applicable simple-mode section. They precede tenant additions for every Agent on either hosted profile. Each source is filtered independently. The operator block has no file path, even with a master Node; the installation addition's block carries `path=agents/00_SYSTEM.local.md` when it is a regular editable file.
- Optional `<Agents root>/00_SYSTEM.local.md` holds installation additions, appended after those framework layers for every Agent with the same raw-content and conditional treatment.
- Earlier releases copied the template once to `<Agents root>/00_SYSTEM.md` (or the main Agent's `memory/00_SYSTEM.md`). Startup deletes unedited copies; an edited copy keeps its precedence, replaces the bundled base, and is reported in the startup log. Details: [session domain](../units/session-domain.md#d-framework-prompt-copy-retirement).

[2026-12-06, user-approved] The framework prompt instructs Agents to record source-backed knowledge and explicitly stated standing preferences, omit transient setup failures and failed procedures in favor of fixes, and correct misleading Agent-owned skills or report misleading skills owned elsewhere.

[2026-12-19, user decision] A model-conditioned block in the bundled template addresses Claude models (`model-id="*claude*"`): it asks them to batch independent tool calls in one response, because each extra response is a separate request that re-reads the whole context. The block serves fewer request steps and the same fixed-prefix rules as other template text.

[2027-01-01, user decision] A second block addresses DeepSeek models (`model-id="*deepseek*"`) and names the tool-call mistakes they repeat: JavaScript in `run_script`, argument names that aren't in the schema, a UUID from a log path as an exec ID, and `write` without `overwrite` or `createDirs`. It is conditioned by model because the mistakes were counted in DeepSeek's calls and every line of the prompt costs each request; the prompt of every other model is byte-identical with and without it. Recorded tool calls, not general advice, decide what the block lists. A line on `next` over a generator expression was tried and removed: it did not reduce the mistake, while the error text got it corrected on the next step. An error that helps every model belongs in the tool's error text instead, as the hints of [ToolScript](../units/toolscript-source-and-errors.md#errors) do.

### When do changed instructions reach the model?

**Derived adoption policy; directly selected to preserve [stable prompt prefixes](../threads/conditional-memory-snapshots.md#d-memory-request-prefix-stability).** Editing a source must not force every Session to rebuild. Explicit refresh and meaningful lifecycle/model changes adopt instructions through the existing owner; the adopted inactivity cutoff and refresh scopes specify the policy, while refresh helpers implement it.

[2026-09-08; selective inheritance refresh clarified 2026-09-09] A file edit, knowledge of that edit in the current conversation, and rebuilding the system-prompt prefix are distinct effects. Rebuilding needlessly can lose prompt-cache reuse. Ordinary edits therefore do not require an immediate snapshot refresh: current edit context can already convey the change; another Session can receive a concise change message. Use an authorized explicit target refresh when its prompt must be rebuilt now, for a snapshot test, or when explicitly requested.

| Supported change or boundary | Adoption consequence |
| --- | --- |
| Edit a memory file or add/change a skill | Does not watch/rewrite every retained snapshot. A direct skill load reads current resolved instructions; a retained catalog may still reflect its earlier snapshot. |
| `refresh_session_snapshot`, optionally naming an existing target | Rebuilds that target's snapshot without an inactivity gate. Omission selects the caller; this is not an all-Agent refresh or creation of a missing Session. |
| Change Agent inheritance | Metadata-only by default. Opted-in `refreshSnapshots` rebuilds the Agent's and transitive inheritors' recently active snapshots; those idle for more than one hour are left for normal next-turn refresh.  |
| Start a turn after more than one hour since the last message | Attempts a snapshot refresh. This is last-activity age, not snapshot age; a recent explicit refresh does not change that activity test. Failure on this best-effort path logs and continues. |
| Prepare an attempt for a different concrete model identity | Rebuilds the model-appropriate snapshot before send. A matching recorded identity reuses retained bytes without rereading files. A required authoritative rebuild must persist successfully before send. |
| Commit compaction | Retains its existing memory reread boundary when a truthful snapshot identity exists. It does not copy the detached planner's prompt over the live owner. |

Fresh concrete Sessions can materialize immediately. A never-run virtual selection has no actual concrete identity yet and defers materialization until leaf selection. Forks retain the copied snapshot until actual-use correction; explicit/lifecycle refresh reuses a recorded concrete identity rather than inventing a virtual leaf. The first-line matching, detached ownership, admitted-source reuse, and persistence boundaries remain at [conditional snapshots](../threads/conditional-memory-snapshots.md).

Refreshing available instructions does not retarget an already-dispatched provider request or rewrite old messages. Model-setting adoption is separately owned by [models and requests](./models-and-requests.md#switching-takes-effect-at-an-adoption-boundary). An identity/Agent move is not by itself a snapshot refresh; [lifetime changes](./sessions-and-agents.md#change-a-label-an-identity-or-a-relationship) retain that distinction.

## Source selection and display are independent

The source/render split established on 2026-10-17 maps the current Chat setting as follows for native Sessions. [ACP](#d-acp-recent-history) uses the same on-demand transcript in each renderer.

| Timeline view | Selected history source | Visible treatment of compacted history |
| --- | --- | --- |
| Detailed | Active | CTX cards; expand one layer at a time. |
| Grouped | Active | The same active source, with technical grouping and disclosure. |
| Conversation | Continuous, projected through active authority | Original represented messages without generated CTX summary cards or recursive block disclosures. |

Internally `historyMode` selects the data source and `timelineView` selects rendering. Keep them decoupled so changing a renderer does not implicitly change retrieval; there is no separate user-facing history-source switch today.

Conversation normally leaves ordinary assistant text visible and collapses technical work into Activity. Commentary and inter-agent-message preferences can change what is folded. Those render-only details, Search disclosure, and per-request statistics belong to the [Timeline contract](../modules/webui-timeline.md#d-webui-timeline-view); they do not change which history is authoritative. An expanded Activity is not proof that the current turn completed.

## Conversation is an active-backed projection

**Selected product design; directly clarified after the initial continuous-history proposal.** Readability must follow surviving active/CTX membership without exposing compact summaries as ordinary Conversation text. It serves the [history/context distinction](#four-things-that-are-not-interchangeable); paging and membership-cache strategies are implementations of that projection, not permission to show every archived row.

The projection contract clarified on 2026-10-21 follows representation, not the smallest or largest retained sequence number:

1. A retained ordinary active row supplies its current payload, overriding the loaded Archive original of the same sequence once.
2. A raw row absent from active history can appear only if a surviving CTX represents it.
3. A message-backed CTX represents its recorded raw members. A higher-level CTX represents the actual members of its children, recursively, not every sequence inside its broad minimum/maximum envelope. Gaps between children remain gaps.
4. Removing one representation does not remove another surviving representation of the same original.
5. A row that nothing represents after a deletion stays deleted. A summary made later can record a span across the gap; that doesn't bring the row back.

This makes current deletion and pruning visible while preserving continuous reading across compaction. It does not require Archive deletion. Rule 5 needs a record of the deleted sequences, kept with every Session ([D-deleted-history-record](../units/webui-message-deletion.md#d-deleted-history-record); user decision, 2027-01-01, which replaces the earlier rule that no per-message exclusion record is needed).

### Actions and consequences

`/review [range]` reads the Session's snapshot in a detached job and changes nothing in it: no history row, notice, busy state or prompt-cache change. Its outcome is posted to the conversation that asked and its proposals go to `/proposals` ([review job](../units/proposals.md#d-proposals-review-job)).

`/session delete-messages N` removes up to N entries from the beginning of active history; a negative N removes that many from its end. Counts are active entries, not rendered bubbles, original Archive rows, or CTX descendants. A CTX is one active entry. The command is not permanent erasure of historical originals. An administrator can also [choose messages in the Chat](../units/webui-message-deletion.md) and delete them, with the same consequences.

`/session clear-reasoning` removes provider reasoning from every active-history row: thinking text, signatures, redacted or encrypted reasoning, reasoning summaries, native reasoning blocks and reasoning fields in message-scoped opaque provider metadata. Ordinary text, tool calls/results, images, system content and usage accounting remain, and Archive originals are unchanged. A model row left with no content other than the removed reasoning leaves active history. The command joins the ordered save lane, advances `historyVersion` and has no idle-only gate or forced Stop; a request already in flight keeps its payload while the next request reads cleared history. It does not invent replacement signed reasoning blocks, so a provider that requires them for an in-progress tool loop may reject the next request.

A clear request against a busy Session can request interruption and return `cleared:false` with a retry requirement instead of completing the reset below. Main-local preparation can drop queued input before that retry; Worker preparation has its own owner boundary. Neither a stop acknowledgement nor dropped input proves active history was cleared. The command reports the actual outcome; [runtime history mutation](../units/session-turns.md) locates these paths.

| Action | Active/model-context consequence | Conversation consequence | Archive consequence |
| --- | --- | --- | --- |
| Prune a retained tool result | The active result becomes the bounded/pruned payload. | Shows that active payload, not the old full result. | Original remains independently inspectable. |
| Compact a range | Summaries replace selected active entries; explicitly preserved raw rows may remain. | Shows loaded originals represented by surviving summaries, with retained raw overrides. | Original messages and generated block records remain traceable. |
| Delete an ordinary active row with no surviving CTX representation | Removes that current entry. | The row disappears, including after reload, paging or a later compaction across it. | Original remains. |
| Delete a separately preserved row still represented by a CTX | Removes the independent current entry/override. | The original can still appear through that CTX. | Original remains; the row is still represented, so it isn't recorded as deleted. |
| Delete a CTX | Removes that summary from current context. | Its originals disappear unless another surviving CTX or ordinary active row still represents them. | Block and original records remain. |
| Successful `/session clear` | Clears active history and queued input, removes the armed wait, discards pending compact work, and rotates prompt-cache lineage. It is not Agent-memory deletion. | Becomes empty; later input starts a new visible conversation. Reload does not reconnect the old conversation. | Originals remain available through independent History/recall. Block identities are not reused. |

For example, suppose active history is `CTX A (raw 1–4), retained raw 3, raw 5`. Conversation displays represented originals 1–4 with current raw 3 replacing its original, followed by raw 5, when those rows are loaded. `/delete-messages -2` leaves only CTX A: raw 5 disappears, but original raw 3 is still represented by A. Deleting A as well empties this conversation without deleting the Archive.

Compaction replaces selected older context, retaining the compatible recent tail and concurrently appended suffix. Display-only notices retained in that suffix stay visible without becoming provider input. Quoting a lifecycle marker inside ordinary content does not turn that content into a lifecycle event. Completion identifies the Session's actual parent and names recognized skill loads consumed with the old context, so the Agent can reload instructions still needed; it does not reload skills automatically. The [compaction owner](../threads/context-compaction.md#d-context-compact-completion) owns marker recognition and skill-load forms, while [snapshot refresh](../threads/conditional-memory-snapshots.md#lifecycle-refresh) remains separate.

History mutation remains subject to existing command/access authorization and exact-Session ownership. These actions are not Session deletion. [Retiring a lifetime](./sessions-and-agents.md#put-work-aside-clear-the-conversation-or-retire-the-lifetime) is separate from clearing it, archiving its list entry, or closing Chat. Successful deletion does not recreate an empty live Session through an old alias; exact retained identity and fork lineage rules remain in [Session lifecycle](../threads/session-lifecycle.md#archive-and-deletion).

## Historical reading is bounded and has a different scope from context

Conversation starts with a recent page, not a whole-Archive scan. Earlier/later requests return at most 100 raw records each. Chat mounts a moving window normally containing 200 source messages, preserving the reader and nearby surfaces; a large folded process can require a larger protected source extent. A cached or searchable loaded message need not currently have mounted DOM.

Scrolling loads history on demand. Returning to latest across an unloaded gap fetches a recent page rather than draining the missing interval. Reading positions are independent for active and continuous history and retained in memory across Chat remounts; restoring a continuous anchor uses bounded neighboring pages, not persisted page copies. Loading older rows or receiving a delayed page must preserve the reader's current position, not an obsolete request-time position. Failed history or CTX-membership reads expose Retry; they must not guess membership or resurrect rows from incomplete active authority. The synchronization and viewport mechanisms are in [continuous retrieval](../threads/archive-and-recall.md#d-webui-continuous-chat-history) and [Chat](../units/webui-chat-viewport.md#viewport-behavior).

### Search, recall, and statistics

- **Find in chat** searches already-loaded committed text under the selected projection. It does not fetch older pages or expand CTX to find more matches, says when messages are left out, and on request searches [the whole Session](../modules/webui-timeline.md#d-webui-find-whole-session) literally on the server: the current context and the originals under its CTX-BLOCKs, not cleared or deleted history. Conversation excludes manually expanded Activity and nested historical detail from this corpus; Detailed/Grouped retain technical-text Search. Exact disclosure/highlighting behavior stays in [pane-local Search](../modules/webui-timeline.md#d-webui-chat-session-search).
- **Independent History** browses Archive outside the current conversation. Its semantic search requires Vector; exact and adjacent historical reads remain available without Vector. It does not invoke a model or create a Session. Retaining Archive does not widen runtime-Agent access: policy decides Archive inspection, and same-Agent rules resolve a cleared or deleted Session by its ID's Agent. Administrator viewer access is separate, not a runtime grant. Target resolution is in [tool authorization](../units/tool-authorization.md).
- **Agent historical tools** distinguish `view_session` live reading from `recall` Archive evidence. Live reading defaults to the newest 10 eligible source records, including count-only calls, and its newest page ends with the [message still being written](../threads/session-runtime-presentation.md#d-runtime-model-facing-progress). Structural `parts` projection happens before counting records; literal/regex filters narrow that selected page, so an empty filtered page does not establish absence elsewhere. Canonical seq/time and CTX block identities locate content; raw active indices and `historyVersion` support forward/backward navigation. Default tool summaries count logical calls once and correlate results for errors, without generated call-ID labels. Exact Archive drill-down identifies folded/truncated material and can differ from the current pruned payload. `recall.text_query` performs a bounded case-insensitive literal lookup in one Session without Vector, reports examined seq extent and an older continuation, and does not claim whole-history absence from an unfinished empty range. Exact `target` and semantic `vector_query` remain separate modes. See [recall mechanisms](../units/session-compaction.md#recall-and-lineage-contract).
- **Live record counts and output size are independent.** `view_session.count` can exceed 100 and selection ends at the available active-history boundary. The preview budget bounds returned text rather than imposing another source-record page maximum; omitted material remains identified for inspection.
- **Proactive recall guidance (user, 2026-11-15).** The framework prompt's CONTEXT AND MEMORY section tells models that a CTX-BLOCK summary keeps the gist, not the details: when the next step depends on exact commands, paths, errors, numbers, decisions or the user's wording from a summarized range, they open the original (`ctl history recall B#<id>` or `msg#<from>-<to>`) instead of guessing or asking again, and they search by meaning (`--vector-query`) for earlier work they have no reference for; the text says this covers the Agent's Sessions by default. [2026-12-10, user] It also states the block tree: an L1 block summarizes messages and each higher level summarizes the blocks below; `B#<id>` opens one level down (source blocks, or an L1 block's messages) and `msg:B#<id>` the messages in its raw range; recall results name the blocks covering each message and a block's parent; for a long stretch of earlier work, models read the covering blocks first and drill down only where they need details. Semantic recall covers every Session of the caller's Agent by default (`--scope current-agent`) or one Session of that Agent, never another Agent; without Vector it falls back to a bounded identifier search.
- **Recall navigation (2026-12-10).** Recall results name the blocks whose raw span contains a message and a block's parent chain, open a block with its complete summary and budgeted child previews, and label raw spans that other blocks interleave. Model searches (`--vector-query`, `--text-query`) leave out items already in the caller's own active context and say how many; exact targets still open them, and the independent History viewer keeps showing everything. Mechanism: [navigation](../units/session-compaction.md#navigation-coverage-block-views-and-active-context-exclusion).
- **Reading is not reinsertion.** UI reads change no model context. Recall contributes its returned evidence through the ordinary tool-result path, not by replacing the active timeline with old rows; it is not a memory-file write.
- **Current-context accounting** continues to use active messages. Continue availability, current retry/error authority, Debug and ASR context also use active state, not the continuous display cache. A minimap can navigate loaded displayed history while its usage total still describes current context. Activity tokens describe recorded requests in that display range, not an expanded current-context budget; missing usage is not estimated as zero. Detailed accounting belongs to [Timeline usage](../modules/webui-timeline.md#d-webui-timeline-view).

Continuous pages reuse current Session/alias/access-identity authorization and effective fork caps. Historical images require proof in the specific accessible Archive message; having a blob ID does not grant arbitrary image access. Forked Sessions cannot read their parent's post-fork archive through inherited lineage. Storage, image signatures, and paging-frontier invariants remain in [archive and recall](../threads/archive-and-recall.md) and [image lifecycle](../threads/image-blob-lifecycle.md).

## Change and test entry points

- [Prompt snapshots](../threads/conditional-memory-snapshots.md) and [conditional memory](../units/conditional-memory.md) connect source selection, catalog/load and refresh to actual requests.
- [History/compaction flow](../threads/context-compaction-and-recall.md), [Session compaction](../units/session-compaction.md) and [Archive retrieval](../threads/archive-and-recall.md) locate the backend owners.
- [Chat synchronization](../units/webui-chat.md), [viewport](../units/webui-chat-viewport.md), and [Timeline](../modules/webui-timeline.md) locate the separate source and renderer responsibilities; [WebUI history routes](../units/dotnet-webui-history-list.md) owns bounded route reads, access, aliases/fork caps and historical image access.
- `packages/webui/test/continuousHistory.test.mjs` covers projection, preserved-row overrides, and true CTX membership; `test/app-e2e/conversationHistory.e2e.mjs` covers the real command-to-Chat path, paging, clear/delete, and reading-position behavior.

## Custom prompt files and creator authority

**Directly selected authority constraint under [independent caller boundaries](./nodes-workspaces-and-permissions.md#authority-has-several-independent-boundaries).** Creation-time admission and later snapshot reuse implement the selecting caller's authority; path resolution and memory readers remain the mechanisms for the admitted sources.

[2026-10-29] Custom prompt-file admission follows the creator's authority, not the destination Agent's isolation metadata. [2026-11-10] Legacy isolation is retired; the creator's own policy layers decide. Runtime-Agent `create_session` checks the selecting caller's existing Main-host file-read authority before creation, including when a virtual model defers snapshot materialization. Generic tool authorization remains independent: a caller whose layers deny the creation tool cannot use it. Authenticated operator commands and direct administrator creation do not borrow the attached or destination Agent's restrictions. The current HTTP Session-creation route does not accept prompt-file selection.

Relative sources resolve from the destination Agent directory; absolute and home-relative sources retain their established meaning. Selection replaces only memory-file sources, including explicit empty selection. Once admitted, the saved selection is reused by refresh, deferred concrete-model materialization, compaction, reload and same-Agent fork/fresh-child inheritance without target-based reauthorization. No persisted permission receipt or creator trust flag is required. Ordinary file errors and the existing lifecycle refresh/persistence behavior remain in effect. See [manager admission](../units/session-manager-operations.md) and [snapshot adoption](../threads/conditional-memory-snapshots.md).
