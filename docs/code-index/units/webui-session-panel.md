# Unit: WebUI Session panel

Files: packages/webui/src/sessionPanel.ts, packages/webui/src/sessionPanelData.ts, packages/webui/src/sessionDockRequests.ts, packages/webui/src/components/SessionPanel.tsx, packages/webui/src/i18n/en/sessionPanel.ts, packages/webui/src/i18n/zh-CN/sessionPanel.ts, packages/webui/test/mainHostSessionPanel.e2e.mjs
Secondary files: packages/webui/src/App.tsx, packages/webui/src/components/WorkbenchStatusBar.tsx, packages/webui/src/components/SessionUiSettingsMenu.tsx, packages/webui/src/components/Chat.tsx, packages/webui/src/useSessionSubtree.ts, packages/webui/src/simpleTopic.ts, packages/webui/src/components/ProgressCards.tsx, packages/webui/src/components/SimpleTopicPanel.tsx, packages/webui/src/components/QuestionCard.tsx, packages/webui/src/components/CodeLinkMenu.tsx, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Tasks.cs, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Activity.cs, packages/webui/src/index.css

## Purpose

An optional right side bar of the desktop workbench that shows what surrounds the context Session: the requests waiting on the user across its subtree, its child Sessions, its Tasks and the files it changed or sent. It gives full mode the overview that simple mode's progress cards and topic dock give a topic, without leaving the Chat the user works in.

## Design Decisions

### D-webui-session-panel

[2026-12-12] User-approved design, delivered in phases: the shell, "Needs your answer" and "Child sessions", then Tasks and Files.

**User decisions.**
- Closed by default; opened from the status bar's right-end button, the Session menu or a keyboard shortcut.
- Its open state, width, collapsed sections and toggles are browser-local memory, like other workbench presentation preferences.
- Files shows this Session's files by default; a toggle adds its child Sessions'. Agent memory files are a separate Memory group. Files covers file tools only, not commands run through exec.

**Placement.** An app-level panel at the right of the workbench row, above the status bar and beside the panes, not a pane or a tab: it follows App's context Session (the focused Chat, else the last Chat visited), so focusing another pane's Chat switches it. The row shrinks the panes; the stable content hosts reposition through the existing workbench layout dependency. When the panes would keep less than 640 px, the panel floats over them instead, portaled to the document body because the workbench frame's container query makes it a stacking context below the body-portaled content layer. A floating panel closes on Escape inside it, a press elsewhere in the app or focus moving into an iframe (Code), and after it opens a Chat (a child row or Show), so the Chat isn't left underneath; menus and dialogs portaled outside the app root don't close it. The left edge resizes it (280–480 px, pointer or arrow keys). A pointer drag keeps the mode it started in and switches on release, because switching mid-drag would unmount the separator holding the pointer capture. Mobile has no panel.

**Window frame.** [2026-12-13] Under a Desktop host or the PWA overlay the panel follows [D-window-frame](./webui-window-frame.md#d-window-frame)'s framed layout: a card like the panes, its top level with theirs and its bottom at the status row, with 8 px gutters. Docked, the title-row segment above it is window chrome (a drag surface that holds the window controls when they fall there), so a pane strip that no longer reaches the controls reserves nothing; floating, it starts below the title row, never covers the controls and is never a drag area. Its controls stay in the card, clear of the control zones and out of the drag rectangles. Without a provider the layout is the plain one (6 px gap, from the top of the workbench row). The e2e simulates the Windows and macOS hosts and the overlay, docked and floating, and checks the panel against the pane cards and control zones and the drag rectangles.

**Shortcut.** Ctrl+Alt+B by physical key (Control+Option+B on macOS). Cmd+Option+B is Chrome's Bookmark Manager on macOS and Ctrl/Cmd+Shift+B the bookmarks bar; a press with AltGraph held is left to the keyboard layout, since Windows reports AltGr as Ctrl+Alt and some layouts type characters with AltGr+B. It is global, including in the composer, but skips a key already handled (`defaultPrevented`) or part of IME composition.

**Data.** The subtree read, `GET /api/sessions/{id}/subtree`, shared with simple mode through `useSessionSubtree` (list-stream deltas for the Session and its descendants, and a 15 s visible-page poll that also finds new children). Tasks come from `GET /api/tasks?sessionId=` (the Tasks a Session created or owns, aliases included, as the `current-session` scope of the task tool; an unknown Session is 404). Files come from `GET /api/sessions/{id}/files` over the [activity index](./activity-index.md). All are administrator routes.

**Needs your answer.** The subtree's other Sessions' open questions and pending approvals in one dock (`QuestionDockView`), each labelled with its Session and answered through that Session's own routes, as in simple mode's topic dock. The context Session's own requests stay in its Chat's dock; the panel shows their count and a Show action that opens that Chat and asks its dock to expand on the first request (`requestSessionDock`, which waits for a Chat that is still mounting).

**Child sessions.** The descendants as a tree, siblings ordered and classified as simple mode's progress cards (failed, waiting, running, done, stopped). Rows show the progress-card state icon, name, a Node chip when the child's Node differs from the context Session's, the age of the last message and the Sidebar's Detailed status line. Work that needs a look (running, waiting, or failed or stopped and not opened since it ended, using simple mode's per-root card memory) is listed with the ancestors that place it; the rest sits behind "Show finished (n)". The server's descendant limit applies; a truncated subtree says how many are shown. A row opens that Session in the workbench.

**Tasks.** Unfinished Tasks first (active, then open, newest update first), then the five most recently finished. Rows show the shared Task status badge, title, age and the owner (this Session, another Session by name, or unassigned); a row opens the Task in Tasks. Tasks have no realtime events: the section reads again when the Session's turn ends (its subtree root goes from busy to idle), on the page's own Task changes, when the page becomes visible and every minute. The route resolves the Session through the catalog, so it answers for a Session nothing has opened since a restart, and a list never loads the Session.

**Files.** Changed, Memory and Sent groups, newest first, each showing twelve with "Show all". Paths are relative to the Session's working directory when inside it on the same Node (folder muted, name strong; the tooltip is the full path), with a Node chip for another Node, an Agent chip for another Agent's memory, the call count and age, and with child Sessions included the Session that last changed the file. A row opens the shared file-link menu (View, Open in Code, Download, Copy path); a deleted memory file and a path the index could not locate are listed without one. The section reads again when a Session in its scope appends rows or starts or ends a turn (message count, busy state and last message time; model and tool rows leave the last message time alone), at most every 3 s and always once after the last change, so a running turn's files appear as its tool rows land. While the index backfill is incomplete it says older activity is still being indexed and checks again every 15 s. "Show in conversation" from the design was left out: jumping to a tool row needs seq navigation that works in all three timeline views and through grouped tool rows, more than this phase's budget.

## Open Questions

- "Show in conversation" for file rows (jump to the last call that changed the file).

## Function Index

| Symbol | File | Notes |
|---|---|---|
| `useSessionPanelPreference` | sessionPanel.ts | Browser-local open state, width, collapsed sections, Show finished and Files' child toggle, synchronized across roots and tabs |
| `fetchSessionTasks` / `useSessionTasks` | sessionPanelData.ts | A Session's Tasks, unfinished first then recent finished, and their refresh |
| `useSessionFiles` / `parseSessionFiles` / `panelPath` | sessionPanelData.ts | The Files groups, re-read on scope changes, and cwd-relative display paths on the cwd's Node |
| `sessionPanelMode` | sessionPanel.ts | Docked while the panes keep 640 px, otherwise overlay |
| `sessionPanelChildRows` | sessionPanel.ts | Tree rows in display order, collapsing finished work |
| `isSessionPanelShortcut` | sessionPanel.ts | Ctrl+Alt+B by `code`, excluding AltGraph, repeats, handled keys and IME composition |
| `requestSessionDock` / `listenSessionDockRequests` | sessionDockRequests.ts | Show in a Chat's dock, held until that Chat mounts |
| `SessionPanel` / `SessionPanelFrame` | components/SessionPanel.tsx | Sections; docked or floating frame with resize and dismissal, and its title-row segment and inset under a window frame |
