# Unit: WebUI Session panel

Files: packages/webui/src/sessionPanel.ts, packages/webui/src/sessionDockRequests.ts, packages/webui/src/components/SessionPanel.tsx, packages/webui/src/i18n/en/sessionPanel.ts, packages/webui/src/i18n/zh-CN/sessionPanel.ts, packages/webui/test/mainHostSessionPanel.e2e.mjs
Secondary files: packages/webui/src/App.tsx, packages/webui/src/components/WorkbenchStatusBar.tsx, packages/webui/src/components/SessionUiSettingsMenu.tsx, packages/webui/src/components/Chat.tsx, packages/webui/src/useSessionSubtree.ts, packages/webui/src/simpleTopic.ts, packages/webui/src/components/ProgressCards.tsx, packages/webui/src/components/SimpleTopicPanel.tsx, packages/webui/src/components/QuestionCard.tsx

## Purpose

An optional right side bar of the desktop workbench that shows what surrounds the context Session: the requests waiting on the user across its subtree and its child Sessions. It gives full mode the overview that simple mode's progress cards and topic dock give a topic, without leaving the Chat the user works in.

## Design Decisions

### D-webui-session-panel

[2026-12-12] User-approved design, delivered in phases; this records phases 1–2 (the shell, "Needs your answer" and "Child sessions").

**User decisions.**
- Closed by default; opened from the status bar's right-end button, the Session menu or a keyboard shortcut.
- Its open state, width and collapsed sections are browser-local memory, like other workbench presentation preferences.

**Placement.** An app-level panel at the right of the workbench row, above the status bar and beside the panes, not a pane or a tab: it follows App's context Session (the focused Chat, else the last Chat visited), so focusing another pane's Chat switches it. The row shrinks the panes; the stable content hosts reposition through the existing workbench layout dependency. When the panes would keep less than 640 px, the panel floats over them instead, portaled to the document body because the workbench frame's container query makes it a stacking context below the body-portaled content layer. A floating panel closes on Escape inside it, a press elsewhere in the app or focus moving into an iframe (Code), and after it opens a Chat (a child row or Show), so the Chat isn't left underneath; menus and dialogs portaled outside the app root don't close it. The left edge resizes it (280–480 px, pointer or arrow keys). A pointer drag keeps the mode it started in and switches on release, because switching mid-drag would unmount the separator holding the pointer capture. Mobile has no panel.

**Shortcut.** Ctrl+Alt+B by physical key (Control+Option+B on macOS). Cmd+Option+B is Chrome's Bookmark Manager on macOS and Ctrl/Cmd+Shift+B the bookmarks bar; a press with AltGraph held is left to the keyboard layout, since Windows reports AltGr as Ctrl+Alt and some layouts type characters with AltGr+B. It is global, including in the composer, but skips a key already handled (`defaultPrevented`) or part of IME composition.

**Data.** One subtree read, `GET /api/sessions/{id}/subtree`, shared with simple mode through `useSessionSubtree` (list-stream deltas for the Session and its descendants, and a 15 s visible-page poll that also finds new children). No new server route.

**Needs your answer.** The subtree's other Sessions' open questions and pending approvals in one dock (`QuestionDockView`), each labelled with its Session and answered through that Session's own routes, as in simple mode's topic dock. The context Session's own requests stay in its Chat's dock; the panel shows their count and a Show action that opens that Chat and asks its dock to expand on the first request (`requestSessionDock`, which waits for a Chat that is still mounting).

**Child sessions.** The descendants as a tree, siblings ordered and classified as simple mode's progress cards (failed, waiting, running, done, stopped). Rows show the progress-card state icon, name, a Node chip when the child's Node differs from the context Session's, the age of the last message and the Sidebar's Detailed status line. Work that needs a look (running, waiting, or failed or stopped and not opened since it ended, using simple mode's per-root card memory) is listed with the ancestors that place it; the rest sits behind "Show finished (n)". The server's descendant limit applies; a truncated subtree says how many are shown. A row opens that Session in the workbench.

## Open Questions

- Phases 3–4 (Tasks and Files sections) follow; their data contracts are not part of this decision yet.

## Function Index

| Symbol | File | Notes |
|---|---|---|
| `useSessionPanelPreference` | sessionPanel.ts | Browser-local open state, width, collapsed sections and Show finished, synchronized across roots and tabs |
| `sessionPanelMode` | sessionPanel.ts | Docked while the panes keep 640 px, otherwise overlay |
| `sessionPanelChildRows` | sessionPanel.ts | Tree rows in display order, collapsing finished work |
| `isSessionPanelShortcut` | sessionPanel.ts | Ctrl+Alt+B by `code`, excluding AltGraph, repeats, handled keys and IME composition |
| `requestSessionDock` / `listenSessionDockRequests` | sessionDockRequests.ts | Show in a Chat's dock, held until that Chat mounts |
| `SessionPanel` / `SessionPanelFrame` | components/SessionPanel.tsx | Sections; docked or floating frame with resize and dismissal |
