# Unit: WebUI simple mode

Files: packages/webui/src/WebUiModeRoot.tsx, packages/webui/src/webUiMode.ts, packages/webui/src/SimpleApp.tsx, packages/webui/src/simpleTopic.ts, packages/webui/src/useTopicSubtree.ts, packages/webui/src/components/ModeChoiceScreen.tsx, packages/webui/src/components/SimpleMenu.tsx, packages/webui/src/components/SimpleTopicPanel.tsx, packages/webui/src/components/ProgressCards.tsx, packages/webui/src/components/ChildConversationPanel.tsx, packages/webui/src/i18n/en/simple.ts, packages/webui/src/i18n/zh-CN/simple.ts, dotnet/Foxwarm/Sessions/WebUiMode.cs, dotnet/Foxwarm/Sessions/SessionManager.SimpleMode.cs, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.SimpleMode.cs, templates/agents/simple-mode.md, packages/webui/test/simpleMode.test.mjs, packages/webui/test/mainHostSimpleMode.e2e.mjs, dotnet/Foxwarm.Tests/Sessions/SimpleModeTests.cs, dotnet/Foxwarm.Tests/Sessions/RequestPrefixTests.SimpleMode.cs
Secondary files: packages/webui/src/main.tsx, packages/webui/src/App.tsx, packages/webui/src/components/Chat.tsx, packages/webui/src/components/ChatComposer.tsx, packages/webui/src/components/QuestionCard.tsx, packages/webui/src/components/ToolTimelineItems.tsx, packages/webui/src/sessionQuestionsState.ts, packages/webui/src/components/GlobalUiSettingsMenu.tsx, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Presentation.cs, dotnet/Foxwarm/Sessions/AgentMemory.cs, dotnet/Foxwarm/Sessions/Storage/SessionCatalog.Queries.cs, dotnet/Foxwarm/Sessions/TaskStore.cs

## Purpose

A presentation mode for non-technical users: one conversation, with longer work delegated to child Sessions that show as progress cards, and one dock for every question and approval of that conversation's subtree. The user never needs Agents, Sessions, Nodes or Tasks. Full mode, the workbench, is unchanged and stays one menu item away.

## Design Decisions

### D-webui-simple-mode

[2026-12-09] User request and decisions Q1–Q4; the coordinator's design choices 1–7 were approved by the user. Generic framework capability for file mode, Desktop and hosted; hosted has no code of its own for it.

**User decisions.**
- **Audience (Q1):** new installations (Desktop and self-hosted first runs) and new Cloud tenants can choose simple mode.
- **Switching (Q2):** the user can switch between simple and full mode from the menu.
- **Background work (Q3):** progress cards open a read-only view of the child's conversation.
- **Topics (Q4):** a "new topic" action exists.

**Setting** (approved design choice). `mode: simple | full` in the WebUI settings document (`state/webui.json`, per installation; the tenant's document in hosted mode). Absent, unreadable or unknown means `full`, so existing installations are unchanged. The administrator WebUI writes it through `POST /api/webui/settings`; no new permission and no browser-local override. Scoped WebUI identities, popups and embedded roots are out of scope and keep their own roots.

**Presentation only** (approved design choice). Simple mode hides; it never grants. Every action it hides stays reachable in full mode, and its answers and decisions go through the existing per-Session question and approval routes with their tool-authorization and approver checks.

**First run** (approved design choice). After the existing first-run step (the first models save), one screen asks how to use Foxwarm, Simple preselected. The first save records `modeChoice: pending` beside `sendKeyDefault`; the settings read presents it as `modeChoicePending` until a mode is saved. An installation that already has Sessions never gets the record, so never sees the screen.

**Topics** (approved design choice). A topic is a top-level Session of the default Agent (`main`); "New topic" creates one. The page shows the current topic (browser-local memory of the last one, otherwise the newest). The header menu lists earlier topics newest first by display name. Topics are ordinary Sessions, visible in full mode; memory carries across them through Agent memory.

**Progress cards** (approved design choice). Derived from the topic's descendants: display name (falling back to the Task title), state and last activity. States, in priority order: failed (`llm-failed` or a final retry), waiting for the user (open question or pending approval), running, done (idle without a Task or with a completed one) and stopped (idle with a cancelled or unfinished Task, including a user Stop). Opening a card shows that Session's Conversation view read-only in a side panel (desktop) or full-screen sheet (phone): no composer, header, queue, review, Stop or Continue controls, and its timeline question and approval cards cannot open an answer form. Closing is its only action.

**One dock** (approved design choice). The topic's dock holds its own questions and approvals and those of all its descendants, each foreign item labelled with the owning Session's display name. Answers go to the owning Session. The backend subtree query `GET /api/sessions/{id}/subtree` serves cards and dock and is general enough for the full UI to reuse.

**Behaviour section** (approved design choice; coordinator-authored copy). While the mode is simple, the default Agent's top-level Sessions get `templates/agents/simple-mode.md` as a framework block right after the bundled base. Children and other Agents get no special prompt. The block belongs to the stable system prompt ([D-request-prefix-stability](../overview.md)): the mode is read only when a snapshot is built. A mode change rebuilds the snapshots of topics active in the last hour once; others adopt it through the existing inactivity refresh before their next turn. Nothing is added per request.

**Notifications.** Idle and question notifications follow the topic only, with the existing browser-local modes.

## Function Index

| Symbol | File | Role |
| --- | --- | --- |
| `WebUiModeRoot` | WebUiModeRoot.tsx | Standalone administrator root: `App` in full mode or while first-run Setup is pending, `SimpleApp` in simple mode, `ModeChoiceScreen` over either while the choice is pending |
| `useWebUiMode` / `loadWebUiMode` / `reloadWebUiMode` / `saveWebUiMode` / `parseWebUiModeSettings` | webUiMode.ts | Page-wide mode state read from `/api/webui/settings`; `switchable` only on the standalone root |
| `SimpleApp` | SimpleApp.tsx | Header (title, New topic, menu), the topic's Chat (`surface="simple"`), progress cards and dock above its input, the read-only child panel, Models settings overlay |
| `progressState` / `orderProgressCards` / `fetchTopicSubtree` / `fetchTopics` / `createTopic` / `chooseTopic` | simpleTopic.ts | Card states and order, subtree and topic reads, topic creation and choice |
| `useTopicSubtree` | useTopicSubtree.ts | Reads the subtree on list-stream notices for the topic and its descendants, coalesced, with a visible-page poll as backstop |
| `topicDockItems` / `SimpleTopicPanel` | components/SimpleTopicPanel.tsx | Merges the topic's own dock items with its descendants' groups; approvals first |
| `QuestionDockView` / `ownDockItems` / `DockItem` | components/QuestionCard.tsx | Dock for any item set; items carry their owning `sessionId` and optional `ownerLabel` |
| `WebUiMode` | WebUiMode.cs | Reads the mode from the settings document; `DefaultAgent` is `main` |
| `AgentMemory.SimpleModeApplies` | AgentMemory.cs | Top-level Session of the default Agent while simple |
| `SessionManager.SubtreeViewAsync` / `TopicRows` / `RefreshSimpleModeSnapshotsAsync` | SessionManager.SimpleMode.cs | Subtree view, topic rows, one-time snapshot rebuild after a mode change |
| `SessionCatalog.AgentRoots` / `SubtreeQuestionSessions` | SessionCatalog.Queries.cs | Unarchived roots of an Agent; subtree Sessions whose projection has open requests |
| `TaskStore.SessionTasks` | TaskStore.cs | Each Session's attached Task, else its newest owned Task |

## API

- `GET /api/webui/settings` additionally presents `mode` (`simple` or `full`) and `modeChoicePending`. `POST` accepts `mode`; a recorded mode clears the pending choice; the receipt adds `refreshedSessions`.
- `GET /api/sessions/{id}/subtree?limit=` (administrator; default 50, at most 100): `{ version, sessionId, root, total, truncated, sessions: [presentation + task?], requests: [{ sessionId, displayName, parentSessionId, revision, waitingQuestionIds, questions (open), approvals (pending, with canDecide) }] }`. Requests cover the root and all descendants, at most 32 Sessions.
- `GET /api/session-list/topics?limit=` (administrator; default 20, at most 50): the default Agent's unarchived top-level Session presentations, newest first.

## Tests

`simpleMode.test.mjs` (card states and order, parsing, topic choice, mode parsing); `SimpleModeTests` (subtree contents, Task lookup, settings and first-run record, routes, unknown modes); `RequestPrefixTests.Simple_mode_*` (section only for the default Agent's top-level Sessions, prefix stable across ordinary turns, no change until the one rebuild); `mainHostSimpleMode.e2e.mjs` (first-run choice, both switches, new and earlier topics, cards through running, waiting, done, failed and stopped, read-only views, child question and approval answered from the dock).

## Open Questions

- A child that ends `llm-failed` or is stopped sends its parent no event unless the parent waits on it (wait liveness wakes such a waiter). The card shows the state; whether the parent model needs a dedicated notice is undecided.
- The first-run welcome text, shown as the first topic, explains Sessions, Agents and Nodes.
