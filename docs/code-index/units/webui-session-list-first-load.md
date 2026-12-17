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
| `SessionListLoading({ compact? })` | SessionListCore.tsx | The list's quiet first-load indicator; `compact` is the collapsed rail's tile form |

## Design Decisions

### D-session-list-first-load

[2026-12-17] User request: the mobile Sessions home and the desktop Sidebar showed `No sessions yet.` and `Start a conversation` while the first Sidebar window was still loading or had failed.

- `useBoundedSessionList` keeps the top-level load state per controller. It is `loading` until the current mode and grouping's root window is published by a current-generation replay, then `ready`. A failed replay sets `error` only while the state isn't `ready`: a refresh, realtime invalidation or reconnect that is slow or fails keeps the loaded rows and their state, as before. A mode or grouping change returns to `loading` while the previous rows stay visible until the new window replaces them. A superseded request settles nothing, so an older request failing after a newer one loaded changes nothing. With a search query the state is that query's last settled search, `loading` until it settles.
- Until a root window has been published since mount, the controller exposes no list rows: exact focus/watch rows and unread rows alone would read as a complete list. Search results are shown as soon as they arrive.
- Without visible rows `SessionListCore` shows, by state: `loading`, a small fox spinner with `Loading sessions…` (`role="status"`, `data-session-list-loading`) that fades in after 300ms so quick loads stay quiet; `error`, `Failed to load sessions.` (or `Failed to search sessions.`) with Retry (`data-session-list-load-error`, `data-session-list-retry`), which calls `retryLoad`; `ready`, the existing empty or no-match state. The collapsed rail's own controller shows the compact spinner tile or a Retry icon button below its New session button. Headers, the New session buttons and the mobile navigation stay usable throughout; there is no overlay, minimum display time or extra polling.

## Verification

`mainHostSessionListLoading.e2e.mjs` holds or fails the real Sidebar route on an owned Main: mobile (440×956) loading, real empty, failed first load with Retry, and a failing or slow refresh keeping the rows; desktop tree and Agent groups loading, real empty, failure and Retry, a superseded request failing after a mode change; and the collapsed rail's loading tile and Retry.
