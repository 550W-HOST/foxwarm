# Unit: WebUI simple mode

Files: packages/webui/src/WebUiModeRoot.tsx, packages/webui/src/webUiMode.ts, packages/webui/src/SimpleApp.tsx, packages/webui/src/simpleTopic.ts, packages/webui/src/useSessionSubtree.ts, packages/webui/src/components/ModeChoiceScreen.tsx, packages/webui/src/components/SimpleMenu.tsx, packages/webui/src/components/SimpleTopicPanel.tsx, packages/webui/src/components/ProgressCards.tsx, packages/webui/src/components/ChildConversationPanel.tsx, packages/webui/src/i18n/en/simple.ts, packages/webui/src/i18n/zh-CN/simple.ts, dotnet/Foxwarm/Sessions/WebUiMode.cs, dotnet/Foxwarm/Sessions/SessionManager.SimpleMode.cs, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.SimpleMode.cs, templates/agents/simple-mode.md, packages/webui/test/simpleMode.test.mjs, packages/webui/test/mainHostSimpleMode.e2e.mjs, dotnet/Foxwarm.Tests/Sessions/SimpleModeTests.cs, dotnet/Foxwarm.Tests/Sessions/RequestPrefixTests.SimpleMode.cs
Secondary files: templates/main/welcome/simple-en.md, templates/main/welcome/simple-zh.md, packages/webui/src/components/ApprovalCard.tsx, packages/webui/src/sessionApprovals.ts, dotnet/Foxwarm/Sessions/FirstRunWelcome.cs, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Setup.cs, packages/webui/src/main.tsx, packages/webui/src/App.tsx, packages/webui/src/components/Chat.tsx, packages/webui/src/components/ChatComposer.tsx, packages/webui/src/components/QuestionCard.tsx, packages/webui/src/components/ToolTimelineItems.tsx, packages/webui/src/sessionQuestionsState.ts, packages/webui/src/components/GlobalUiSettingsMenu.tsx, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Presentation.cs, dotnet/Foxwarm/Sessions/AgentMemory.cs, dotnet/Foxwarm/Sessions/Storage/SessionCatalog.Queries.cs, dotnet/Foxwarm/Sessions/TaskStore.cs

## Purpose

A presentation mode for non-technical users: one conversation, with longer work delegated to child Sessions that show as progress cards, and one dock for every question and approval of that conversation's subtree. The user never needs Agents, Sessions, Nodes or Tasks. Full mode, the workbench, is unchanged and stays one menu item away.

## Design Decisions

### D-webui-simple-mode

[2026-12-09] The same WebUI and Session behavior applies to file mode, Desktop and hosted tenants. [Operator provisioning](./hosted-operator.md) and [hosted import](./hosted-import.md) initialize a new tenant's choice; catalog and Task queries run on its stores.

**User decisions.**
- **Audience (Q1):** new installations (Desktop and self-hosted first runs) and new Cloud tenants can choose simple mode.
- **Switching (Q2):** the user can switch between simple and full mode from the menu. Switching to simple mode or closing its settings overlay checks the [Models draft](./webui-setup-view.md#d-setup-save-feedback) before discarding it.
- **Background work (Q3):** progress cards open a read-only view of the child's conversation.
- **Topics (Q4):** a "new topic" action exists.

**Setting** (approved design choice). `mode: simple | full` in the WebUI settings document (`state/webui.json`, per installation; the tenant's document in hosted mode). Absent, unreadable or unknown means `full`, so existing installations are unchanged. The administrator WebUI writes it through `POST /api/webui/settings`; no new permission and no browser-local override. Scoped WebUI identities, popups and embedded roots are out of scope and keep their own roots.

**Presentation only** (approved design choice). Simple mode hides; it never grants. Every action it hides stays reachable in full mode, and its answers and decisions go through the existing per-Session question and approval routes with their tool-authorization and approver checks.

**First run** (approved design choice). After the existing first-run step (the first models save), one screen asks how to use Foxwarm, Simple preselected. The first save records `modeChoice: pending` beside `sendKeyDefault`; the settings read presents it as `modeChoicePending` until a mode is saved. An installation that already has Sessions never gets the record, so never sees the screen. [2026-12-09, coordinator decision] The welcome follows the chosen mode: while the choice is pending the models save creates no Session, and the choice creates the first topic, with the simple welcome (`templates/main/welcome/simple-{en,zh}.md`, language chosen as for the ordinary welcome from the page language) in simple mode and the ordinary welcome in full mode, then opens it. The choice creates it whether or not a models save came first (hosted tenants with platform models record the pending choice themselves).

**Topics** (approved design choice). A topic is a top-level Session of the default Agent (`main`); "New topic" creates one. The page shows the current topic (browser-local memory of the last one, otherwise the newest). The header menu lists the topics, the current one marked, newest first by display name. Topics are ordinary Sessions, visible in full mode; memory carries across them through Agent memory. While `main` is frozen for an Agent transfer, conversations are paused: a notice with Resume, and no New topic or input; resuming starts the topic a first visit couldn't, once its first topic request has found none ([WebUI Agent transfers](./webui-agent-transfers.md#frozen-agents-where-agents-are-listed)).

**Progress cards** (approved design choice). Derived from the topic's descendants: display name (falling back to the Task title), state and last activity. States, in priority order: failed (`llm-failed` or a final retry), waiting for the user (open question or pending approval), running, done (idle without a Task or with a completed one) and stopped (idle with a cancelled or unfinished Task, including a user Stop). Opening a card shows that Session's Conversation view read-only in a side panel (desktop) or full-screen sheet (phone): no composer, header, queue, review, Stop or Continue controls, and its timeline question and approval cards cannot open an answer form. Closing is its only action.

[2026-12-09, coordinator decision] Finished work doesn't pile up. The strip shows running and waiting work, failed or stopped work, and work that finished after the user's latest message in the topic. Older finished work collapses into one chip, "{count} finished", that expands the full list in place. A failed or stopped card stays until the user has opened it once or written again after it ended. The browser keeps that memory per topic (`foxwarm_simple_cards_v1`): the time of the latest user message seen in the topic's loaded history (rows with a sender, client message ID or question answer) and the opened cards with their last activity, so a later failure shows again. The card whose view is open stays in the strip.

**One dock** (approved design choice). The topic's dock holds its own questions and approvals and those of all its descendants, each foreign item labelled with the owning Session's display name. Answers go to the owning Session. [2026-12-09, coordinator decision] Approvals there read as plain requests: the line "“{name}” needs your approval", then the request's own `summary` argument, or else a tool-category phrase (run a command, change files, call an external service, take an action). Tool name, Node, working directory, rules and arguments sit behind one collapsed Details disclosure; the note field is "Note (optional)"; Approve and Reject are unchanged. This is the `simple` presentation of `ApprovalDecisionForm`; full mode's form is unchanged. The backend subtree query `GET /api/sessions/{id}/subtree` serves cards and dock and is general enough for the full UI to reuse.

**Behaviour section** (approved design choice; coordinator-authored copy). While the mode is simple, the default Agent's top-level Sessions get `templates/agents/simple-mode.md` as a framework block right after the bundled base. Children and other Agents get no special prompt. The block belongs to the stable system prompt ([D-request-prefix-stability](../overview.md)): the mode is read only when a snapshot is built. A mode change rebuilds the snapshots of topics active in the last hour once; others adopt it through the existing inactivity refresh before their next turn. Nothing is added per request. A failed or stopped Task owner notifies the Task's creator ([owner failure or Stop](../behaviors/collaboration-and-tasks.md#when-does-a-task-change-notify-or-start-a-session)), which the section asks the topic to relay.

**Notifications.** Idle and question notifications follow the topic only, with the existing browser-local modes.

**Search** ([D-webui-global-search](./webui-global-search.md#d-webui-global-search), 2026-12-14 user decision). A search button in the header, and Ctrl/Cmd+K, open global search's `simple` palette: topics by name and the conversations of every topic, background work included, without IDs or references. A hit in background work names its topic (`in <topic>`) and opens the topic with that work's read-only view, scrolled to the message. A message the conversation no longer holds opens the topic with a short notice. The palette's contract is in the [global search unit](./webui-global-search.md).

## Function Index

| Symbol | File | Role |
| --- | --- | --- |
| `WebUiModeRoot` | WebUiModeRoot.tsx | Standalone administrator root: `App` in full mode or while first-run Setup is pending, `SimpleApp` in simple mode, `ModeChoiceScreen` over either while the choice is pending |
| `useWebUiMode` / `loadWebUiMode` / `reloadWebUiMode` / `saveWebUiMode` / `parseWebUiModeSettings` | webUiMode.ts | Page-wide mode state read from `/api/webui/settings`; `switchable` only on the standalone root |
| `SimpleApp` | SimpleApp.tsx | Header (title, search, New topic, menu), the topic's Chat (`surface="simple"`), progress cards and dock above its input, the read-only child panel, the search palette, Models settings overlay |
| `progressState` / `orderProgressCards` / `fetchTopicSubtree` / `fetchTopics` / `createTopic` / `chooseTopic` | simpleTopic.ts | Card states and order, subtree and topic reads, topic creation and choice |
| `useSessionSubtree` | useSessionSubtree.ts | Reads the subtree on list-stream notices for the Session and its descendants, coalesced, with a visible-page poll as backstop; shared with the [Session panel](./webui-session-panel.md) |
| `partitionProgressCards` / `loadCardMemory` / `storeCardMemory` | simpleTopic.ts | Strip versus collapsed finished cards, and the browser-local memory behind it |
| `approvalPlainSummary` / `approvalActionKind` / `approvalModelSummary` | sessionApprovals.ts | A request in plain words for the simple approval presentation |
| `topicDockItems` / `SimpleTopicPanel` | components/SimpleTopicPanel.tsx | Merges the topic's own dock items with its descendants' groups; approvals first |
| `QuestionDockView` / `ownDockItems` / `DockItem` | components/QuestionCard.tsx | Dock for any item set; items carry their owning `sessionId` and optional `ownerLabel` |
| `WebUiMode` | WebUiMode.cs | Reads the mode from the settings document; `DefaultAgent` is `main` |
| `AgentMemory.SimpleModeApplies` | AgentMemory.cs | Top-level Session of the default Agent while simple |
| `SessionManager.SubtreeViewAsync` / `TopicRows` / `RefreshSimpleModeSnapshotsAsync` | SessionManager.SimpleMode.cs | Subtree view, topic rows, one-time snapshot rebuild after a mode change |
| `SessionCatalog.AgentRoots` / `SubtreeQuestionSessions` | SessionCatalog.Queries.cs | Unarchived roots of an Agent; subtree Sessions whose projection has open requests |
| `TaskStore.SessionTasks` | TaskStore.cs | Each Session's attached Task, else its newest owned Task |

## API

- `GET /api/webui/settings` additionally presents `mode` (`simple` or `full`) and `modeChoicePending`. `POST` accepts `mode` (and `locale` beside it, which only selects the welcome language); a recorded mode clears the pending choice, and answering a pending choice adds `firstSessionId` (the created first topic, or `null`); the receipt adds `refreshedSessions`.
- `GET /api/sessions/{id}/subtree?limit=&offset=` (administrator; default 50, at most 100; `offset` skips that many descendants in the same newest-first order, for the [Session panel](./webui-session-panel.md)'s later pages, which carry no requests): `{ version, sessionId, root, total, truncated, sessions: [presentation + task?], requests: [{ sessionId, displayName, parentSessionId, revision, waitingQuestionIds, questions (open), approvals (pending, with canDecide) }] }`. Requests cover the root and all descendants, at most 32 Sessions.
- `GET /api/session-list/topics?limit=` (administrator; default 20, at most 50): the default Agent's unarchived top-level Session presentations, newest first.

## Tests

`simpleMode.test.mjs` (card states and order, finished-card partition, plain approval summaries, parsing, topic choice, mode parsing); `SimpleModeTests` (subtree contents, Task lookup, settings and first-run record, the deferred welcome with and without a models save, routes, unknown modes); `RequestPrefixTests.Simple_mode_*` (section only for the default Agent's top-level Sessions, prefix stable across ordinary turns, no change until the one rebuild); `mainHostSimpleMode.e2e.mjs` (first-run choice creating the welcome topic, a pending choice without a models save, both switches, new and earlier topics, cards through running, waiting, done, failed and stopped, finished cards collapsing after opening and after a user message, read-only views, the plain approval with its details, child question and approval answered from the dock); `mainHostSearchTab.e2e.mjs` (search: topics by name only, conversation hits with their topic, a hit in background work opening its view at the message, a topic hit and a topic row).
