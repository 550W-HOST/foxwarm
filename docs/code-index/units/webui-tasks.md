# Unit: WebUI Tasks

Files: packages/webui/src/components/StatusBadge.tsx, packages/webui/src/components/TasksView.tsx, packages/webui/src/components/TasksView.css, packages/webui/src/components/SessionSelector.tsx, packages/webui/src/components/TaskCloseDialog.tsx, packages/webui/src/components/TaskWork.tsx, packages/webui/src/taskSessions.ts, packages/webui/test/mainHostTaskClose.e2e.mjs, packages/webui/test/mainHostTaskWork.e2e.mjs, packages/webui/test/taskSessions.test.mjs
Secondary files: packages/webui/src/index.css, packages/webui/src/components/WorkbenchStatusBar.tsx, packages/webui/src/components/SystemNodes.tsx, packages/webui/src/App.tsx, packages/webui/src/PopupWebUiApp.tsx, packages/webui/src/EmbeddedWebUiApp.tsx, packages/webui/src/popupWebUi.ts, packages/webui/src/workbench/types.ts, packages/webui/src/workbench/utils.ts, packages/webui/src/components/Sidebar.tsx, packages/webui/src/components/CollapsedSidebar.tsx, packages/webui/src/components/SessionList.tsx, packages/webui/test/sessionListAndWorkbenchState.test.mjs

## Purpose

Provides Management's Session tasks section with Table and Board views, manual Refresh, task details, and the three authenticated user actions: create, comment and owner change/release. It observes tasks independently of Session history and adds no Task realtime subscription, card dragging or account/role controls; only the owners' open questions follow the Session list's pushes.

## Key exports and function index

| Symbol | Responsibility |
|---|---|
| `StatusBadge` / `TaskStatusBadge` / `NodeStatusBadge` | Share the existing Tasks badge geometry and semantic tones without sharing Task/Node state models |
| `taskStatusLabel(status)` | A Task status in the active language (`tasks.status.*`); an unknown status shows as stored. Used by the badges, the Board's columns and status counts, and child rows |
| `TasksView` | Own the selected view, bounded task windows, selected task details, loading/error states and manual refresh. A `focus` request (from a Task card's Task ID control through App's `openTask`) switches to All and selects that Task |
| `SessionSelector` | Controlled bounded Session search/exact hydration control shared by task creation and owner changes |
| `readTasks` | Read one deployment-relative JSON endpoint with cancellation and an actionable API error |
| `writeTask` | Send deployment-relative JSON user mutations and surface server task errors |
| `formatTime` / `relativeTime` | Display full local timestamps and compact relative list dates through the [i18n](./webui-i18n.md) formatters |
| `SessionNames` / `SessionReference` | Hydrate bounded Session display names while retaining exact identity, copy, and navigation |
| `useTaskSessions` / `taskNeedsAnswer` | Names and question counts of the Sessions that Tasks name, live for the owners of unfinished ones; whether a Task waits for the user |
| `TaskQuestions` / `TaskDelivery` | The owner's questions answered in place; a completed Task's delivery and changed files |
| `STATUSES` / `LIST_LIMIT` | Select all four status windows with at most 50 tasks each |

## Data and presentation

- `GET /api/tasks?status=<status>&limit=50` is read once for each of `open`, `active`, `completed`, and `cancelled`. Unfiltered API reads include only unfinished tasks, so the UI selects terminal statuses explicitly too. Table and Board share these four bounded windows (at most 200 tasks), ordered by descending `updatedAt` with ID tie-breaking. Work is the default scope and shows Open/Active, History shows Completed/Cancelled, and All shows all four statuses. Scope status counts describe the actually loaded window; bounded omitted counts remain secondary information instead of the primary summary. The route also takes `sessionId`, which limits the list to the Tasks that Session created or owns (the task tool's `current-session` scope, aliases included, resolved through the catalog without loading the Session; empty is 400, an unknown Session 404); the [Session panel](./webui-session-panel.md) uses it, with `offset` (HTTP only, like `limit`: the rows after that many in the same order, `omitted` counting the rest) to page through one status.
- Table has Task, Status, Owner, and Updated columns. Titles use two bounded lines; Board titles use three. Owner labels are hydrated through bounded `/session-list/by-id` batches with exact-ID fallback; Agent metadata is a secondary line. Creator, full identity, descriptions, and results belong to details rather than every list row. Copy/navigation retain canonical Session IDs. Narrow tables become compact two-column rows instead of forcing horizontal document scrolling.
- The two-level header separates Refresh/New task from Work/All/History scope, loaded-window search, Agent selection, relationship-filter popover, and Table/Board icon controls. Search and Agent filters operate only on the bounded loaded windows; hidden/not-loaded counts remain secondary. Matching uses explicit owner/creator Agent metadata, never an inferred Agent from an ID.
- Clicking a title or card reads `GET /api/tasks/:id`. The detail response is `{ task, children, childrenOmitted, notes, notesOmitted }`; the panel shows description, immutable parent ID, owner, result, bounded children and notes. Note authors display `User` or the canonical Session ID from the explicit author projection. A child title selects that child's details. Text is rendered as React text, not HTML. On narrow viewports, selected details use a fixed full-screen dialog so they are immediately visible instead of being placed after a long list and can be closed with the existing close control; desktop keeps the side-panel layout without modal semantics.
- `New task` is the primary header action and opens a controlled form for title, description, optional owner Session and notification. Its full-page form and the narrow detail dialog portal to document.body under the [Workbench overlay boundary](./webui-workbench-content.md#d-workbench-stable-content); desktop details remain in the pane. The owner selector remembers the last successfully submitted owner in Tasks-local browser storage; failed or cancelled submissions do not change that default. Creation is a User action and never sends a selected Session as the creator.
- Task details provide a controlled owner selector with release, notification checkbox, and save action, plus a User comment form that may notify the current owner. Comments remain allowed for completed/cancelled tasks; owner changes follow the server terminal-state rule. User mutations refresh the selected detail/list after success and display delivery warnings/errors without pretending the selected Session authored the action.
- `SessionSelector` searches `/api/session-list/search` (ranked, [global search backend](./webui-global-search.md#backend-contracts)) through bounded catalog projections, hydrates a selected ID through `/api/session-list/by-id`, shows real Agent metadata and canonical IDs, and uses latest-request cancellation. It is independent of the Sidebar tree and contains no authorization or account semantics.
- Each list/detail effect cancels its previous request on refresh, selection change or unmount. An obsolete response cannot publish state. Refresh rereads both the bounded list and the selected detail. An empty list says what Tasks are and how they appear (`EmptyState`); filters that hide every Task get one line instead. Loading, empty and failure states remain visible and a later Refresh retries failed reads.
- URLs use `makeApiUrl`, including encoded detail IDs, preserving deployment prefixes. No task or note is copied into Chat history.

- Detail width responds to the actual Tasks pane through ResizeObserver: at least 760 px gives a side inspector and narrow panes use a focused modal with Tab containment. Escape/outside pointer dismiss transient controls and restores list focus. Obsolete reads and mutations cannot replace another task's draft or details.
- Completed bounded status reads publish exact `open`/`active` API totals to the desktop status bar through a same-page count event; this does not add task realtime subscriptions.

Table/Board and the filter row use the shared centered reading column and outer gutter without reserving minimap space. Filters use the full section width. The table adapts to the actual list column left beside the inspector (compact below 570 px). The pane-wide heading/actions and independently sized modal dialogs keep their existing roles. Geometry is canonical in [D-webui-shared-content-width](../modules/webui.md#d-webui-shared-content-width).

### Shared status badges

Tasks Table, Board, details and the status-bar task preview use the same `TaskStatusBadge`, including normal status labels, the existing five-pixel dot, five-pixel radius and 11px type. Page badges retain 3px/7px padding and an 18px line height; status-bar popup badges use a compact local override with 1px/5px padding and a 16px line height. Open/Cancelled remain muted, Active uses accent, and Completed uses success.

Node status labels reuse that visual component with Online/Offline wording and accent/muted tones. Upgrade required stays a separate warning badge; protocol explanations remain visible. This shares presentation only, not status meanings, counts, availability or permissions. Global `index.css` owns the small shared rules so a first popup has complete styling without importing or previously visiting the lazy Tasks page. Long row titles truncate while badges retain their readable width.

## Workbench integration

The [Management Center](./webui-management.md) owns the section's slots, tab placement, legacy links and popup behavior. `active` gates the full-window detail and new-task portals; hidden pages leave focus to the foreground. Header actions use the active host, including the mobile page header.

## Design decisions

### D-webui-tasks-user-actions

[2026-10-07] Session tasks offers Table, Board, task details, manual Refresh, and create, comment, owner, complete and cancel user actions. User author identity is distinct from owner Session identity; no selected Session is used as the User actor. The UI adds no claim control, card dragging, account/role platform or task-specific realtime transport. Ordinary authenticated WebUI access retains its existing full-access contract.

[User decision, 2026-12-24; replaces the 2026-10-07 rule that left completing and cancelling to Agents] The details of an open or active Task offer **Complete…** and **Cancel task…**, whether or not it has an owner; nothing has to be claimed first. `TaskCloseDialog` confirms, with an optional result or reason, and keeps a failed save's message and text. Its dismiss button beside "Cancel task" reads "Keep task". The dialog sits outside the Tasks section, so Escape closes it without closing the details. Closed Tasks show neither action. Who hears about it: [Task closing notifications](./tasks-timers.md#d-tasks-close-notifications).

### D-webui-tasks-attention-delivery

[User decision, 2026-12-29] **Needs your answer.** An unfinished Task whose owner has an open question or pending approval carries that mark, in the words of the Sessions list's section, beside its unchanged status. Such Tasks come first, and the count above the list filters them. The [Session panel](./webui-session-panel.md) marks its Task rows from its subtree read. Only the owner's own requests count: a child's are marked on the child's Task. Several unfinished Tasks of one owner are all marked, since a question belongs to a Session and names no Task. The details answer it in place with the shared `QuestionDockView`, through the Session's own question and approval routes; no Task state is added.

- Members answer here as they already can in Chat, for the Sessions in their scope.
- `GET /api/tasks/waiting` starts from the Sessions with open requests and returns their unfinished Tasks (at most 200), so one older than its status window is still listed and counted. It is read with the list, and again alone when the set of Sessions with open requests in the page's Session list changes (`TaskActions.waitingSessions`), so an unloaded Task joins by itself.
- The page has no Task subscription. The details' Task is read again when its owner's questions change and before an answer is sent. If the owner changed or the Task ended, nothing is sent and the page says so. What the details read, with both Agents, also replaces the Task's list row. In the Session panel, an owner outside the subtree has no mark.

[User decision, 2026-12-29] **What a completed Task left.** Its details lead with the result and hide the owner form. Then come unfinished subtasks, **Delivered**, **Sent during the task** and **Changed during the task**; an empty group is absent.

- Delivered has only the commits that `<foxwarm-commit />` markers in the result name. A bare hash stays text, and the `task` tool's description says nothing about markers.
- Sent and changed files are not called a delivery: the Sessions may have worked on something else too. Changed files follow the [turn files](./webui-turn-files.md) rules (file tools only, code folded, a sent file not repeated).
- `GET /api/tasks/{id}/files` reads both from the activity index (`ActivityIndex.PeriodFiles`) for the last owner and its descendants, from `ownerAssignedAt` (creation when absent) to completion, at most 100 files of each kind, each saying for itself that it has more. The database groups the calls by the files they name before the limit, so a file changed thousands of times hides no other; the existing per-Session file indexes serve it. It is for administrators, like every file list; members see the rest of the Task.

### D-webui-tasks-navigation

[2026-12-16, user decision] Session tasks is next to Sessions in Management on desktop and phone. The desktop Sidebar, rail and phone bottom bar have no separate Tasks entry. The [status bar](./webui-workbench.md) keeps a preview with clickable Task rows and a link to the list. Task cards, Session panel and search results use the same `openTask` path to reveal the section, switch to All and select the requested Task. The embedded Sidebar reaches Session tasks through Manage.

## Tests

- `mainHostTaskWork.e2e.mjs` covers the mark, its filter, answering in place, and a completed Task's groups on desktop and phone.
- `mainHostTaskClose.e2e.mjs` completes an unowned Task on a desktop and cancels an owned one on a phone.
- `mainHostManagement.e2e.mjs` covers status-bar detail navigation, split layout and phone detail, `mainHostSearchTab.e2e.mjs` and `mainHostSessionPanel.e2e.mjs` exercise linked Tasks, and `sessionListAndWorkbenchState.test.mjs` restores old tabs.

Mobile-specific navigation, headers, and preferences follow the [mobile shell contract](../threads/webui-mobile-shell.md); desktop data and workbench owners remain unchanged.
