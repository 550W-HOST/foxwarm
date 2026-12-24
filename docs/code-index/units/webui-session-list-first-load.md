# Unit: webui-session-list-first-load

Files: packages/webui/test/mainHostSessionListLoading.e2e.mjs
Secondary files: packages/webui/src/boundedSessionList.ts, packages/webui/src/components/SessionListCore.tsx, packages/webui/src/components/CollapsedSidebar.tsx, packages/webui/src/components/CollapsedSidebarContainer.tsx, packages/webui/src/components/FoxLoaders.css

## Purpose

The Session list's top-level load state: what the mobile Sessions home, the desktop Sidebar (tree, Flat and Agent/Node groups), the embedded Sidebar and the collapsed rail show before their first root window arrives, after it fails, and while later refreshes run. List structure and bounded replay belong to [webui-session-list](./webui-session-list.md).

## Function Index

| Symbol | File | Summary |
| --- | --- | --- |
| `BoundedListLoadState` | boundedSessionList.ts | `loading`, `ready` or `error` |
| `loadState` / `retryLoad()` | boundedSessionList.ts | The controller's top-level load state for the current mode, grouping and search, and its retry |
| `clearRootView(current, rootTarget)` | boundedSessionList.ts | Drops the previous view's root, group and branch windows when the mode or grouping changes |
| `SessionListLoading({ compact? })` | SessionListCore.tsx | The list's quiet first-load indicator; `compact` is the collapsed rail's tile form |

## Design Decisions

### D-session-list-first-load

[2026-12-17] User request: the mobile Sessions home and the desktop Sidebar showed `No sessions yet.` and `Start a conversation` while the first Sidebar window was still loading or had failed.

- `useBoundedSessionList` keeps the top-level load state of the current view, which is the mode and grouping, or a non-empty search query. It is `loading` until that view's root window (or that query's results) is published by a current-generation request, then `ready`. A failed request sets `error` only while the view isn't `ready`: a refresh, realtime invalidation or reconnect of the same view that is slow or fails keeps its loaded rows and state, as before. A superseded request settles nothing, so an older request failing after a newer one loaded changes nothing.
- A changed view owns none of the previous rows. A mode or grouping change drops the previous root, group and branch windows (`clearRootView`) and loads, or fails with Retry, in their place, so two trees never show at once and a focus row from the old view can't hide the state. A new query shows only its own results once they arrive; until then, or after a failure, neither the previous query's results nor the root rows stand in for them, and the no-match text means that query found nothing. Clearing the query returns to the loaded root window and forgets the last search, so typing the same query again is a new search with its own loading, failure or results. Row data stays in the cache for exact lookups and notification consumers (`knownSessions`).
- The list rows are the view's rows only while it is `ready`: exact focus/watch rows and unread rows alone would read as a complete list.
- Without visible rows `SessionListCore` shows, by state: `loading`, a small fox spinner with `Loading sessions…` (`role="status"`, `data-session-list-loading`) that fades in after 300ms so quick loads stay quiet; `error`, `Failed to load sessions.` (or `Failed to search sessions.`) with Retry (`data-session-list-load-error`, `data-session-list-retry`), which calls `retryLoad`; `ready`, the existing empty or no-match state. The collapsed rail's own controller shows the compact spinner tile or a Retry icon button below its New session button. Headers, the New session buttons and the mobile navigation stay usable throughout; there is no overlay, minimum display time or extra polling.

## Verification

`mainHostSessionListLoading.e2e.mjs` holds or fails the real Sidebar route on an owned Main: mobile (440×956) loading, real empty, failed first load with Retry, and a failing or slow refresh keeping the rows; desktop tree and Agent groups loading, real empty, failure and Retry, a superseded request failing after a mode change; the collapsed rail's loading tile and Retry; with a selected Session, grouped Time mode and ungrouping loading, failing and retrying in place; and the embedded Sidebar's filter showing a failed new query's Retry instead of older results or root rows, no-match only after a successful search, and a loaded query keeping its rows when its refresh fails. During a search retry the fixture holds responses until the click clears the error, so a successful background refresh cannot dismiss Retry first.
