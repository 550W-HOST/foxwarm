# Unit: WebUI Proposals

Files: packages/webui/src/proposals.ts, packages/webui/src/components/ProposalsView.tsx, packages/webui/src/components/ProposalsView.css, packages/webui/src/components/ProposalDetailPanel.tsx, packages/webui/src/components/AgentReviewPanel.tsx, packages/webui/src/components/SessionReviewBar.tsx, packages/webui/src/components/ReviewRunView.tsx, packages/webui/src/components/FactReviewHome.tsx, packages/webui/src/components/proposalLabels.tsx, packages/webui/src/components/ProposalCount.tsx, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Proposals.cs, dotnet/Foxwarm/Channels/WebUi/ReviewProcess.cs
Secondary files: packages/webui/src/App.tsx, packages/webui/src/PopupWebUiApp.tsx, packages/webui/src/popupWebUi.ts, packages/webui/src/workbench/types.ts, packages/webui/src/workbench/utils.ts, packages/webui/src/components/WorkbenchTabs.tsx, packages/webui/src/components/Sidebar.tsx, packages/webui/src/components/CollapsedSidebar.tsx, packages/webui/src/components/CollapsedSidebarContainer.tsx, packages/webui/src/components/SessionList.tsx, packages/webui/src/components/SessionListCore.tsx, packages/webui/src/components/ContextBlockCard.tsx, packages/webui/src/components/Chat.tsx, packages/webui/src/components/ContextMenu.tsx, packages/webui/src/realtime.ts, packages/webui/src/i18n/en/proposals.ts, packages/webui/src/i18n/zh-CN/proposals.ts, packages/webui/test/mainHostProposals.e2e.mjs, packages/webui/test/mainHostReviewProcess.e2e.mjs, dotnet/Foxwarm.Tests/Proposals/ReviewProcessTests.cs

## Purpose

The administrator's side of [memory and skill proposals](./proposals.md) in the WebUI: everything `/proposals` and `/review` do, plus editing a proposal before accepting it and turning review on for an Agent. It follows the user decisions of 2026-12-07 recorded in [D-proposals-v1](./proposals.md#d-proposals-v1). Scoped identities see neither the view nor its actions: they use `WebUiIdentityApp`, and the routes are not on the scoped browser allowlist (`WebUiAccess.BrowserRoute`).

## Placement

- **Proposals** is a [Management](./webui-management.md) section with shortcuts in the Sidebar navigation row (open count), collapsed rail (dot) and mobile More menu, plus the `foxwarmPopup=proposals` leaf. The count makes decisions waiting for the administrator visible across Agents.
- **Per-Agent settings** are a side panel of the same view (header button, a group's settings button, a proposal's target Agent link), not part of Agent settings, so turning review on happens where its results appear.
- **Review** starts from a Session's sidebar menu (`Review recent work`, from the watermark) and from a compaction card's header button (`B#id`; hidden for inherited blocks). Both hand a request to the Session's review bar (`requestSessionReview`), which shows progress, cancel and the result above that Session's conversation.

## Key exports and function index

| Symbol | Responsibility |
|---|---|
| `proposalsApi` | Deployment-relative calls of the routes below; failures keep the server `code` (`ProposalRouteError`) |
| `useProposalChanges` / `useProposalRead` | Reread (debounced) on the realtime `proposals-changed` notice and on reconnect; latest request wins |
| `useProposalSummary` / `useOpenProposalCount` / `refreshProposalSummary` | One shared installation-wide summary (open count, Sessions with a running review) for the navigation entries and every review bar: read with the first subscriber, reread on `proposals-changed` and reconnect; reads are numbered so a bar can wait for one issued after its own start or cancel |
| `requestSessionReview` / `useSessionReviewRequests` | Hand a review request to a Session's review bar, kept until the bar mounts |
| `openProposals` / `OPEN_PROPOSALS_EVENT` | Ask App to open the view on a run's proposals, one proposal or an Agent's settings. The view consumes the jump once, so reopening the section does not reapply it |
| `ProposalsView` | Status tabs (Open with count, Accepted, Rejected, Stale), Agent filter, a run filter, groups by target Agent with each Agent's review state and a Turn on action, empty states that say what proposals are and when they appear, and offer to turn review on where it is off |
| `ProposalDetailPanel` | Title, rule, reason, basis with the quote, file, the Agents the change reaches, source, changes with three lines of current-file context, evidence that opens the source Session at the cited message or block start, decisions, and the actions |
| `AgentReviewPanel` | Review and weekly fact-promotion switches, Agent family, run now / cancel, recent runs with status, Session and produced proposals |
| `ReviewRunView` | [How one run went](#d-review-process-view), read-only, in the list's place: result, produced proposals, then each batch as a conversation |
| `FactReviewHome` / `isFactReviewSession` | What an empty `<agent>/fact-review` Session shows instead of the starting hint: its purpose and the Agent's fact runs, 20 at a time |
| `SessionReviewBar` / `ReviewBlockContext` | A Session's running review with Cancel (from the summary), kept until its result has been read, then the result: proposals with Show, none, failed, cancelled, nothing new, or review off with Turn on and review. Chat keys it by Session and passes its owner Agent; without one it derives the Agent from the Session ID, a bare ID meaning `main` |

## Routes

`WebUIChannel.Proposals` (administrator only) calls `ProposalService` and `ProposalStore` directly; there is no other apply path.

- `GET /api/proposals/summary` returns `openCount` and `reviewing` (the Session IDs with a running review, from the in-memory run registry).
- `GET /api/proposals?status=&agent=` lists up to 500 proposals with `openCount` and every Agent's review settings and open count.
- `GET /api/proposals/{id}` adds `reaches`, evidence rows (`msg#` with its seq, `B#` with its raw start seq from the Archive, `fact:` with the Sessions and blocks it was recorded in) and `preview` (`PreviewAsync` state and message, each edit with `before`/`after` context from the current file; a decided proposal shows its edits without context).
- `POST /api/proposals/{id}/accept` `{rebase?, sessionId?, note?, edits?, content?}` returns `outcome` (`applied`, `handed-off`, `needs-rebase`, `stale`); `POST .../reject` `{note?}`. Both decide as `webui:administrator`.
- `GET /api/proposals/agents/{agent}` (settings, family, last 20 runs with produced proposal IDs), `PUT .../settings` `{review?, facts?}` (turning review off also turns weekly facts off; weekly needs review on), `POST .../facts` and `.../facts/cancel`.
- `GET /api/proposals/runs?agent=&kind=&before=` lists runs newest first, 20 a page. `GET /api/proposals/runs/{id}` adds the produced proposals and `process` (`state`, models, request count, cost, batches). `GET .../batches/{n}?after=` returns a page of entries of at most about 100,000 characters (a larger single entry comes alone); `GET .../batches/{n}/text?part=&offset=` returns up to 40,000 characters of one instruction part, the system prompt or the tool declarations.
- `GET|POST /api/sessions/{id}/review` and `POST .../review/cancel`: running flag, watermark and the Session's last 5 review runs; start answers `REVIEW_OFF`, `REVIEW_RUNNING` or `REVIEW_NOTHING_NEW` as 409. The Session ID is decoded from the raw path like the other Session routes.

## Behavior

- **Shared skills.** The `@skills` group shows [installation-wide proposals](./proposals.md#shared-skill-proposals) without Agent settings. Direct submissions identify the source Session and the reason. Source-Agent filters and the existing decision flow apply.
- **Accept.** A `rebase` preview shows a warning in the detail and Accept opens a confirmation dialog with the change in its current-file context; confirming sends `rebase: true`. A `needs-rebase` outcome (the file changed after the detail loaded) opens the same dialog. A stale proposal shows why and offers only Reject.
- **Note.** Accept becomes Hand off as a task, with a Session selector and an optional note. The selector starts with the row's `handoffSession`, which the server resolves with the rule acceptance uses (`ProposalService.DefaultHandoff`: the Agent's main Session, `main` for the Agent `main`). When the Agent has no main Session it is null: the selector stays empty, the hint says to choose, and Hand off waits for a choice.
- **Titles (user decision, 2026-12-31).** List rows, the detail and a run's proposals start with what accepting does and to what (`ProposalTitle`): "Add to memory · user.md", "Edit skill · development-node", "Suggest a project file change · docs/x.md". A memory edit whose replacements all keep the old text is an addition. The rule follows, then the quote and the basis. Titles wrap; they are never cut.
- **Notes stand apart.** Each Agent group lists direct changes first and notes under Suggested tasks, with one line that names the Session the task goes to and says that accepting changes no file.
- **Foxwarm defects.** Most users can't change Foxwarm, so a note with `target.component` says that it is a problem in Foxwarm itself and offers Copy report: component, rule, reason and details. It doesn't add the source Session, evidence or quote, but the model wrote the rest and may name project details there; it is copied as the page shows it. Handing it to a Session stays possible.
- **Edit and accept.** Each replacement shows the text it replaces and an editable replacement (a new skill file: its content); the server revalidates and an error stays in the panel. Edited decisions show an Edited chip and the applied version.
- **Reject** takes an optional reason, which later reviews see.
- Rules and reasons are plain text except Markdown code spans, which show as inline code with the theme's inline-code fill (`ProposalText`), the same fill assistant replies use.
- The rebase confirmation uses the confirmations' full `bg-fw-overlay` backdrop and focuses Apply; Escape and an outside press cancel.
- Status never comes from Session rows ([D-proposals-review-job](./proposals.md#d-proposals-review-job), [D-request-prefix-stability](../overview.md#d-request-prefix-stability)). Opening or switching a Session sends no proposals request: whether a review runs comes from the shared summary, which other tabs and reloads see too. The bar reads `GET /api/sessions/{id}/review` once, for the result, after a review it showed running has left the summary. Session-switch cost is a tracked concern, so per-Session reads stay off that path.
- The Agent panel and Session review bar share localized run results. `outcome.reason` selects the message, `proposals` counts new proposals (the ones accessible by run), and `outcome.matched` counts matches with existing proposals. Fact runs also show `outcome.reviewed` and `outcome.pending` when known. An empty archive window shows just the no-new-facts message. Hide zero proposal counts. A completed manual review without new proposals or matches gets the no-proposals message. Only generic `failed` adds the original diagnostic; the bar wraps long words and scrolls long results. The Agent panel preserves original `detail` for legacy runs. The Session bar watches freshly finished runs with an outcome; it clears the phone's floating header once, sharing the archived and connection notices' spacing.
- The review bar never takes a Chat down. `normalizeProposalSummary` reads a missing or malformed `openCount` as 0 and `reviewing` as none, and `latestReviewRuns` drops malformed runs; the bar also renders inside its own error boundary, which hides it on failure.
- Scoped identities make no Proposals requests: `WebUiIdentityApp` has no navigation entry, and its Chat mounts no review bar or block review action.
- The static demo (`packages/webui/demo`) answers these reads as an installation with nothing open, no running review and review off for every Agent, unless the snapshot recorded them; decisions, settings and review starts get its read-only notice.

### D-review-process-view

**User decision (2026-12-31).** Reviews and fact promotion keep writing nothing to their Session, and the WebUI shows how a run went in a read-only process view, opened from an Agent's runs, a Session's review bar and the fact-review Session.

- **Source.** `ReviewProcess` reads the [request journal](./model-journal.md#range-reads); no copy is kept. A Session runs one review, and an Agent one fact promotion, at a time, so the run's Session, purpose (`review`, `review-facts`) and time range name its requests without a stored link, for runs from before this view too.
- **Batches.** Iteration 0 with a different instruction starts a batch; a retried first request repeats its instruction. The instruction is the last message of a batch's first request. What precedes it is the Session's own history, shown as a count with a link.
- **Entries.** For each request in order: what it added to the conversation, then every attempt's response or failure. The response record is used rather than its copy in the next request. An answer without tool calls becomes an `answer` entry with its parsed JSON and the wording of the facts it cites. A request without a found result is `missing` (or its response is taken from the next request); the newest request of a running run is still in progress instead. A failure names its model; the overview lists every model that was asked, and the system prompt is the one of the attempt that gave the batch's last answer, because failover can change both. Entries of a running run are only appended, so the page polls from its last position.
- **Instruction parts** are cut at the lines `ReviewPrompts` names. An instruction without them shows as one part.
- **Not kept.** Usage rows outlive hosted retention and the journal off switch, so `not-kept` runs still show result, model, request count and cost. Failed requests leave no usage row, so a run without any rows is `not-kept` too. `none` is only a run that never had a Session (no new facts).
- **Authority.** The routes are administrator-only like all Proposals routes: a process quotes memory files and other Sessions. Text appears as the journal holds it, with secrets masked.
- `ChatTimeline` renders messages, reasoning and tool cards in its detailed view. Tool result strings over 20,000 characters are shortened. A batch keeps its section, open parts and focus while later batches join it.
- The view marks itself `data-system-split-layout="detail"`, so a phone page header's Back leaves it first.

## Copy and i18n

All strings are in the `proposals` catalog area and `sidebar.nav.proposals*`; the Chinese terms for Proposal, Review, Fact promotion and Stale are in the glossary ([WebUI i18n](./webui-i18n.md)). Management updates detached tab titles on locale change.

## Tests

`mainHostProposals.e2e.mjs` runs an owned Main with a scripted provider and fictional Agents: no review read while switching Sessions, review off in the empty state, turning review on from the settings panel, a review from the Session menu with the bar's running and result states, rebase confirmation, edit then accept, reject with a reason, a second review shown in another tab and after its reload, cancelled from that tab with both showing the outcome, and a malformed answer with an unchanged review watermark and visible failure details in the bar and run history. The same browser test covers a rejected match, an empty fact run, a review without proposals, a provider failure, mobile review controls and the phone settings view when capturing screenshots. `proposalsSummary.test.mjs` covers the normalizers and bilingual progress counts. `mainHostScopedAccess.e2e.mjs` checks that a scoped page makes no Proposals request; `webuiDemo.e2e.mjs` opens the demo's Proposals view and has turning review on refused. `FOXWARM_SCREENSHOT_DIR`, `FOXWARM_PROPOSALS_LOCALE` and `FOXWARM_PROPOSALS_THEME` add screenshots. Route authority is covered by `WebUiProposalRoutesTests`.

`mainHostReviewProcess.e2e.mjs` follows a two-batch fact promotion while it runs and after it, on-demand instruction parts, a proposal opened beside the process, both Session entries, a manual review, purged requests and the phone layout. `ReviewProcessTests` (`Backend=neutral`) covers running, failed and cancelled runs, corrections, several batches and paging on both backends.

## Open Questions

None.
