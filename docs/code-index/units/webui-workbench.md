# Unit: webui-workbench

Files: packages/webui/src/components/WorkbenchStatusBar.tsx, packages/webui/src/components/WorkbenchLayout.tsx, packages/webui/src/components/WorkbenchPane.tsx, packages/webui/src/components/WorkbenchTabs.tsx, packages/webui/src/components/WorkbenchTabHeader.tsx, packages/webui/src/components/WorkbenchPaneDragArea.tsx, packages/webui/src/components/WorkbenchTabErrorBoundary.tsx, packages/webui/src/components/useWorkbenchTabMenu.tsx, packages/webui/src/workbench/store.ts, packages/webui/src/workbench/types.ts, packages/webui/src/workbench/utils.ts, packages/webui/src/workbenchShortcuts.ts, packages/webui/test/workbenchShortcuts.test.mjs, packages/webui/test/sessionListAndWorkbenchState.test.mjs

## Purpose

Manages a multi-pane workbench UI with tabbed panels, tab and whole-pane drag-and-drop, direction-aware pane collapse, resizable split layouts, and persistent state. Provides the layout tree structure, tab management store, and rendering components for a VS Code-style tabbed shell. [Workbench and Chat](../behaviors/workbench-and-chat.md) owns action/resource consequences; this unit retains layout algorithms, persistence normalization, gestures and source/test navigation.

## Key Exports

- `WorkbenchLayout` — recursive component rendering split/pane layout tree with resizable panels
- `WorkbenchPane` — layout chrome with tab bar, collapsed/empty drop zones, toolbar controls, and an empty content slot
- Shared slot geometry and tab-owned contents are documented in [Workbench content hosts](./webui-workbench-content.md).
- `WorkbenchTabErrorBoundary` — leaf boundary that contains one tab's render failure and offers explicit Retry/Close actions
- `WorkbenchTabs` — single-row sortable inset editor tabs with the shared tab menu
- `WorkbenchTabRevealRequest` — transient App navigation intent for revealing a tab, including an already-selected tab
- `WorkbenchStatusBar` — desktop icon/count footer for running Sessions, loaded waiting Sessions, active and open tasks (`N active · M open`), online/total Nodes, installation token usage for today or this month, focused-Chat cumulative usage, and the `Terminal panel` toggle
- `WorkbenchTabHeaderProvider`, `WorkbenchTabClose`, `WorkbenchTabIcon`, `WorkbenchPaneControls` — pane-owned sole-tab controls, tab drag handle, and pane toolbar for content headers
- `WorkbenchPaneDragArea`, `WorkbenchHeaderDragArea`, `isWorkbenchPaneDragBlankTarget` — shared existing-DND activation restricted to actual empty header/chrome containers
- `useWorkbenchTabMenu` — existing Keep/copy/popout/close actions shared by strips and header icons
- `useWorkbenchStore` — Zustand store with all workbench state and actions
- `WorkbenchTab`, `WorkbenchLayoutNode`, `WorkbenchPaneNode`, `WorkbenchSplitNode`, `WorkbenchPersistedState`, `WorkbenchDropTarget` — core types, including `chat`, `terminal`, `vscode`, `agents`, `search`, `logs`, `tasks`, `nodes`, and `setup` tab records
- `createPaneNode`, `createSplitNode`, `createWorkbenchId`, `findPaneNode`, `findPaneContainingTab`, `getPaneIds`, `getPaneNodes`, `getFlattenedTabIds`, `mapLayoutTree`, `removePaneFromLayout`, `replacePaneWithSplit`, `normalizePersistedWorkbenchState`, `normalizeRecentIds`, `findPaneBelow` — layout tree utilities

## Function Index

| Function | Lines (approx) | Description |
|----------|----------------|-------------|
| `ResizeHandle({ direction })` | ~16–19 | Renders styled separator handle for resizable panels |
| `LayoutPanel(props)` | WorkbenchLayout.tsx | Applies fixed-pixel constraints to collapsed panels and restores the recorded expanded size after the panel library registers new constraints |
| `WorkbenchLayout(props)` | WorkbenchLayout.tsx | Recursively renders split groups and passes each pane's direct parent direction to its chrome |
| `PaneDropZone(props)` | WorkbenchPane.tsx | Droppable edge/center overlay for the existing DND context |
| `PaneDropTargets(props)` | WorkbenchPane.tsx | Shows tab/session drop targets or edge-only whole-pane targets, excluding the dragged pane itself |
| `WorkbenchPaneDragArea(props)` | WorkbenchPaneDragArea.tsx | Registers one enabled pane header/chrome with existing `type: 'pane'` drag data; only marked empty containers activate it |
| `isWorkbenchPaneDragBlankTarget(target)` | WorkbenchPaneDragArea.tsx | Recognizes an explicitly marked layout-container hit inside an enabled pane drag area, excluding descendant controls and text |
| `WorkbenchHeaderDragArea(props)` | WorkbenchTabHeader.tsx | Projects sole-tab pane ID and desktop/multi-pane eligibility into the existing content header row |
| `ToolbarButton({ title, disabled, onClick, children })` | ~40–50 | Styled icon button for pane toolbar actions |
| `WorkbenchPane(props)` | WorkbenchPane.tsx | Renders expanded tabs/slot or content-free collapsed chrome, plus shared pane controls and collapsed/empty drop targets |
| `WorkbenchTabErrorBoundary` | WorkbenchTabErrorBoundary.tsx | Contains one tab render failure, logs diagnostics, and exposes explicit Retry/Close controls |
| `TabIcon({ type })` | ~38–42 | Returns icon component based on tab type |
| `isHorizontallyFullyVisible(element, container)` | ~44–49 | Checks if element is fully visible within container bounds |
| `getNormalizedWheelDelta(event, container)` | ~51–60 | Normalizes wheel event delta across delta modes |
| `copyTextToClipboard(text)` | useWorkbenchTabMenu.tsx | Copies text to clipboard with fallback to execCommand |
| `getTabCopyId(tab)` | useWorkbenchTabMenu.tsx | Returns copyable identifier for a tab |
| `getTabCopyPath(tab)` | useWorkbenchTabMenu.tsx | Returns copyable cwd for terminal tabs |
| `TabStripRow(props)` | ~92–165 | Renders the pane's single row of sortable tabs |
| `SortableTab(props)` | ~167–230 | Individual draggable/sortable tab element with interactions |
| `WorkbenchTabs(props)` | ~main export | Full single-row tab bar with shared menu and toolbar |
| `useWorkbenchTabMenu(options)` | useWorkbenchTabMenu.tsx | Owns shared tab menu state, entries, pointer and keyboard anchors |
| `WorkbenchTabClose(props)` | WorkbenchTabHeader.tsx | Calls the exact pane-owned tab close callback without starting a drag |
| `TabDragHandle(props)` | WorkbenchTabHeader.tsx | Registers the sole-tab icon in the existing DND context and exposes tab actions |
| `WorkbenchTabIcon(props)` | WorkbenchTabHeader.tsx | Uses a draggable icon only inside a single-tab Workbench provider |
| `WorkbenchPaneControls()` | WorkbenchTabHeader.tsx | Places the pane-owned toolbar in the existing sole-tab content header |
| `setPaneCollapsed(paneId, collapsed)` | store.ts | Changes only pane collapse state, preserving tab records and resource lifecycles |
| `movePaneToEdge(sourcePaneId, targetPaneId, edge)` | store.ts | Removes the source pane's old layout position and docks the intact node beside the target |
| `readJsonStorageItem(key)` | ~16–22 | Safely reads and parses JSON from localStorage |
| `loadLegacyWorkbenchState()` | ~24–34 | Migrates legacy v3 tab storage to v4 layout format |
| `getDefaultWorkbenchState()` | ~36–48 | Returns initial state, migrating legacy data if present |
| `insertIntoArray(items, value, index)` | ~75–81 | Immutably inserts value at index in array |
| `removeFromArray(items, predicate)` | ~83–89 | Immutably removes first matching item, returns removed index |
| `getPaneAfterTabRemoval(pane, tabId)` | store.ts | Computes pane state after removing a tab, preferring surviving per-pane MRU history before neighbor fallback |
| `getInsertedPane(pane, tabId, options)` | store.ts | Computes pane state after inserting a tab at position and updating per-pane MRU order on activation |
| `normalizeRecentIds(recent, activeId, validIds)` | utils.ts | Deduplicates and prunes MRU ID lists to valid IDs with the active ID first |
| `createWorkbenchId(prefix)` | ~5–10 | Generates unique ID with crypto.randomUUID or fallback |
| `createPaneNode(tabIds, activeTabId, id, collapsed)` | utils.ts | Creates a pane node, defaulting collapse state to false |
| `createSplitNode(direction, children, sizes, id)` | ~22–35 | Creates a new split layout node with normalized sizes |
| `isPaneNode(node)` | ~37 | Type guard for pane nodes |
| `isSplitNode(node)` | ~41 | Type guard for split nodes |
| `getPaneIds(node)` | ~45–47 | Collects all pane IDs from layout tree |
| `getPaneNodes(node)` | ~49–51 | Collects all pane nodes from layout tree |
| `getFlattenedTabIds(node)` | ~53–55 | Gets all tab IDs across all panes |
| `findPaneNode(node, paneId)` | ~57–64 | Finds a pane node by ID in the tree |
| `findPaneContainingTab(node, tabId)` | ~66–73 | Finds the pane containing a specific tab |
| `findFirstPane(node)` | ~75–84 | Returns the first pane in depth-first order |
| `findPanePath(node, paneId, path)` | ~86–98 | Returns path of split/index pairs to reach a pane |
| `findPaneBelow(node, paneId)` | ~100–113 | Finds the pane visually below a given pane in column splits |
| `mapLayoutTree(node, updater)` | ~115–123 | Recursively maps/transforms all nodes in layout tree |
| `normalizeLayoutNode(node)` | ~125–147 | Deduplicates tab IDs, collapses single-child splits |
| `removePaneFromLayout(node, paneId)` | ~149–178 | Removes a pane and collapses parent splits |
| `replacePaneWithSplit(node, paneId, direction, newSibling, position)` | ~180–193 | Replaces a pane with a new split containing original + sibling |
| `sanitizeTabsById(tabsById, root)` | ~195–276 | Removes orphaned and unsupported tabs not referenced in layout |
| `workbenchShortcut(event, platform)` / `shortcutPlatform()` | workbenchShortcuts.ts | The workbench shortcut a keydown asks for under [D-webui-workbench-shortcuts](#d-webui-workbench-shortcuts), and the command-modifier platform (the Desktop host's, else the browser's) |
| `workbenchShortcutLabel(shortcut, platform)` | workbenchShortcuts.ts | The sidebar, Session panel and search keys as the platform names them, for tooltips and menus |
| `terminalFocused(doc)` | workbenchShortcuts.ts | Focus is in a terminal, which keeps Ctrl/Cmd+K |
| `isCloseWindowShortcut(event, platform)` / `installWindowShortcuts()` | workbenchShortcuts.ts | The Windows app's Ctrl+Shift+W, and its capture-phase listener for every root, which sends `close-window` |
| `modalUiActive(doc)` / `isHistoryButton(button)` | workbenchShortcuts.ts | A shown modal dialog, or focus in a popover form, which turns the layout shortcuts off; the mouse's back and forward buttons |
| `listenForCloseWindow(frame)` | workbenchShortcuts.ts | Ctrl+Shift+W in the embedded Code frame's same-origin window sends `close-window` after Code's dispatch, when Code left it alone |
| `normalizePersistedWorkbenchState(state)` | ~278–290 | Full normalization of persisted state; filters removed/unsupported tab types |

## Dependencies

- `../workbench/types` — all type definitions used across components and store
- `../workbench/utils` — layout tree manipulation utilities used by the store
- `./ContextMenu` — context menu component and types used in WorkbenchTabs

## Behavior

- Desktop App encloses Sidebar and pane surfaces in rounded, theme-token-based inset panels with small functional resize gutters. Corner styling never clips Sidebar dropdowns; split widths, DND targets, and Code iframe lifecycle remain owned by their existing mechanisms. Mobile and embedded leaf views remain edge-to-edge.
- The current editor tab joins the content-header surface without an intervening border or scrollbar gutter; inactive tabs sit on the quieter strip. Close slots keep their width but show on current/hover/focus tabs (always on coarse pointers). Tab overflow retains wheel scrolling; an idle-hidden, keyboard-operable overlay range controls the horizontal scroll position without reserving a stripe between the current tab and content.
- The 24px desktop status bar occupies only the right workbench column; Sidebar remains full height and mobile has no status footer. Short icon/label/count controls use visibly stronger hover/selected surfaces and open viewport-clamped upward popovers, never direct tab navigation, except Running, which opens System › Overview ([D-live-overview](./live-overview.md#d-live-overview)). Running uses the existing bounded global summary, waiting explicitly refers to loaded Sessions, and online/total Nodes reuse App's complete Node targets; connection state is independent of protocol compatibility. Task counts read exact API totals with `limit=1` per open/active status, refresh once per minute only while visible and on visibility return, and synchronize immediately with same-page Tasks reads. Failed/unavailable counts are hidden rather than shown as zero; pending reads, timer, and event listeners are released on unmount. Total reads the installation usage ledger for its chosen period ([status bar Total](./webui-token-usage-details.md#status-bar-total)) and refreshes on realtime usage events, not by polling; focused-Chat usage uses the exact current Session row and disappears on non-Chat focus. Both share [TokenUsageDetails](./webui-token-usage-details.md), including Cached/Input/Output percentages, and add no global Session hydration. They describe cumulative usage, not current request context size. Narrow desktop columns collapse short labels while keeping accessible names and counts. Session popovers reuse bounded loaded rows. Nodes renders every entry in the existing normalized directory order within a locally scrolling list, keeping its Online/Total summary and `Open in System › Nodes` action visible. Its footer shows online/total; the connection count includes incompatible online Nodes, whose upgrade warning remains separate. Opening Tasks reads at most three rows per active/open status; closing or switching cancels the read. Tasks, Nodes and Total popovers include explicit `Open Tasks` / `Open in System › Nodes` / `Open in System › Usage` actions that dismiss the preview and activate or create the ordinary singleton tab, including expansion of its collapsed pane. A Waiting popover row shows a wait's stated reason in place of the state name ([D-runtime-wait-reason](../threads/session-runtime-presentation.md#d-runtime-wait-reason)). The Waiting popover ends with `Open in System › Sessions`, which opens the System Sessions list filtered by Waiting (`SystemView` `sessionsRequest`). The task count reads `N active · M open` (open means created and not yet claimed; the former `active/unfinished` ratio was ambiguous). The `Terminal panel` control (panel icon) toggles the lower terminal pane, distinct from the sidebar `Terminal` entry, which creates a terminal tab. Empty/failed preview data leaves the entry available. Task/Node row statuses use the [shared Tasks badge presentation](./webui-tasks.md#shared-status-badges), with separate connection and upgrade labels. Compact popup sections use the existing border token rather than border-muted, so section dividers remain distinct from Default dark surface; Tasks omits an empty preview section rather than retaining blank spacing. Escape/outside pointer dismisses, and Escape restores trigger focus.

- The store persists to localStorage under `foxwarm_workbench_state_v4` using Zustand's persist middleware, with legacy migration from v3 keys.
- Tab operations (upsert, remove, reorder, move) immutably transform the layout tree and tab registry, maintaining active tab fallback logic when tabs are removed. User activation (`activateTab`, `setPaneActiveTab`, or an activating insert/move) clears the target pane's collapsed state, including when the requested tab is already active; background insertion and route/hydration bookkeeping can preserve collapse explicitly.
- App renders an empty pane as `Start a conversation` with a `New session` action that creates a Session in `main`. After the first-run OOBE save App adds an inactive `main` chat tab beside Setup ([first run](./dotnet-webui-agents-setup.md#first-run-default-session)).
- Tab labels use RTL direction so long titles truncate at the start; the label text is wrapped in LRM marks so IDs such as `1103_9t0ea` keep their written order instead of bidi-reordering to `9t0ea_1103`.
- Splitting a pane creates a new split node wrapping the original pane and a new sibling pane; empty panes are automatically removed from the tree after tab moves.
- `normalizeLayoutNode` collapses single-child splits and deduplicates tab IDs on every tree mutation.
- Drag-and-drop uses `@dnd-kit` with sortable tabs within rows and droppable zones on pane edges/center for cross-pane moves and splits.
- Tab and whole-pane drag overlays draw the strip's tab through the same `WorkbenchTabVisual` that `SortableTab` renders (icon, title, preview italics, active styling, inert close mark), inside `WorkbenchTabDragPreview` (`aria-hidden`, non-interactive). A tab overlay mirrors whether the dragged tab is its pane's active tab; a pane overlay shows the pane's active tab (or its first) plus `+N` for the others and is centred on the pointer, because its drag starts from a wide header. The framed tab rules in `index.css` are scoped to `.foxwarm-desktop-workbench-shell` or `[data-workbench-tab-overlay]`, so the overlay, which renders outside the shell, gets the same framed look.
- While any `@dnd-kit` drag (tab, pane or Session) is active, `App` sets `data-fw-dragging` on the document element and removes it when the shared drag state clears (drop, Escape cancel, drop outside every target). One `index.css` rule makes every element's cursor `grabbing` and disables text selection under that attribute; the overlays also carry `cursor-grabbing select-none`. It sets no `app-region`, and iframe tabs keep their own cursor inside the frame.
- The tab Close button isolates pointer-down from tab dragging and mouse-down from pane activation; pointer motion within that small control cannot start a drag or move the target through pane navigation. Enter/Space on Close retain native button activation rather than selecting the parent tab. The rest of the tab remains draggable and keyboard-selectable. Middle-button Close requires a matching tab press/release; release outside the row, pointer cancellation, or window blur clears the local gesture.
- Wheel events on tab strips are intercepted to enable horizontal scrolling. Automatic reveal respects [Tab navigation and manual scrolling](#d-workbench-tab-navigation); scroll metrics and resize observation do not request navigation.
- Sole non-Code tabs omit the strip in every expanded pane and put applicable pane controls in the existing content header. Code retains its single-tab strip. Under a [window frame](./webui-window-frame.md#d-window-frame) every pane keeps its strip, because the strips form the window's title row ([2026-11-14] user decision). Collapse, whole-pane drag, and `Close pane` are absent when the entire workbench has only one pane, regardless of its tab count; split controls and ordinary tab drag/Close retain their existing behavior. A lone pane that was already collapsed still exposes expansion. Header behavior is owned by [Single-tab headers](#single-tab-headers).
- Collapse and whole-pane movement are defined by [Pane collapse](#d-workbench-pane-collapse) and [Whole-pane dragging](#d-workbench-pane-drag). Neither operation invokes tab resource Close.
- Stable content, admission, positioning, and tab error isolation are owned by [D-workbench-stable-content](./webui-workbench-content.md#d-workbench-stable-content). A thrown tab render leaves the tab strip, Sidebar, and other tabs mounted; its fallback offers explicit Retry and ordinary tab Close when closable. Forced Setup and empty panes show no ineffective Close action; Retry never loops automatically.
- Context menus support keep (promote from preview), copy ID/path, close, and bulk close operations.
- Context menus also expose `Move to new window` for every tab type. A terminal draft keeps the item disabled until it has a backend terminal ID. App owns popup/confirmation/route behavior and removes the tab through the ordinary layout-only store action without invoking its separate resource-close lifecycle.
- Bulk close operations still run each tab's ordinary resource and component close lifecycle. `Close others` preserves its target tab, while `Close all` may leave the pane empty and a forced Setup tab remains protected. Route fencing and final publication are canonical in [D-webui-app-route-close](./webui-app.md#d-webui-app-route-close).
- Tab-level pinning has been removed. Persisted v4 and migrated v3 records may still contain a legacy `pinned` key; normalization accepts the record, strips that key, and future writes preserve the existing tab order in one row.
- Persisted state normalization intentionally drops old `workspace` and `file` tab records; preserves current `vscode`, `agents`, `search`, `logs`, `tasks`, `nodes`, and `setup` tabs (normalizing Code and deriving each History title from its optional draft query); and prunes panes that only referenced removed tab types. The legacy `system:search` tab remains readable. New History instances use independent IDs and retain their query draft metadata for routing, moving, closing, and restore; archive results are not written to localStorage. Their History icon matches the footer history-clock icon.
- Chat previews use the same `chat:<sessionId>` ID as kept tabs; `preview` is a presentation/reuse flag, not a separate tab identity. Persisted old previews whose ID does not name their Session (including legacy random IDs) are discarded along with their layout references. Current canonical previews and kept tabs survive reload; unrelated tabs remain intact.

Tasks tab identity, read-only bounded display and popout semantics are documented in [WebUI Tasks](./webui-tasks.md).

The System tab's sections, the normalization of saved former Nodes tabs and popout semantics are documented in [WebUI System](./webui-system-view.md); Nodes directory/onboarding ownership in [WebUI Nodes](./webui-nodes.md).

Logs tab identity, bounded display and popout semantics are documented in [WebUI Logs](./webui-logs.md).

### Single-tab headers

- Each sole non-Code tab has a content-header Close control and an icon drag handle. Chat and Setup use `ContentHeader`; Terminal, Agents, History, Logs, Tasks, and Nodes retain their own header layout. Terminal's compact X and adjacent terminal icon fit inside its existing status row.
- The tab-owned content host projects the current pane context with the exact tab, ordinary close/menu callbacks, and pane toolbar only while the strip is hidden. `WorkbenchPaneControls` places Collapse/Expand and Close beside the content header's existing actions; `WorkbenchHeaderDragArea` makes its actual empty layout space eligible for whole-pane movement, without a second title bar, Move button, or reserved drag slot. These Workbench controls/drag areas are absent from popup and Code-embedded leaf roots. Setup suppresses its duplicate right-side tab Close in this mode; forced OOBE still refuses closure through App's existing guard.
- Only the icon registers `useDraggable` with the existing tab ID and `{ type: 'tab', paneId }` data. The strip and icon never register the same ID simultaneously. Header/title/Close are not drag activators; Close isolates pointer-down. App's existing drag-end, Keep, overlay, and center/edge drop semantics remain unchanged.
- Icon click, context menu, or Shift+F10 opens the shared existing tab menu, retaining Keep, copy, Move to new window, and close operations. A terminal without a backend ID retains the existing disabled popout action. Header X uses App's ordinary resource-close and route-fencing lifecycle, not Back navigation.

### D-workbench-tab-navigation

**Directly selected navigation behavior under [the workbench surface model](../behaviors/workbench-and-chat.md#tabs-select-surfaces-panes-arrange-them).** Explicit tab activation must remain distinguishable from manual strip scrolling. Reveal logic and persisted layout implement that distinction rather than treating every measurement as new navigation.

[2026-10-14] A tab strip reveals its selected tab when that target first becomes available, the active tab changes, or App explicitly requests tab navigation. Explicit navigation to an already-selected offscreen tab still reveals it. App passes a transient, non-persisted request through the pane; ordinary pane focus synchronizes focus and routing without making that request.

Manual wheel/range scrolling remains in place through Session metadata updates, tab-array reconstruction, split-size publication, and closing an inactive tab. Selecting or moving a tab with activation, restoring a strip, and closing an active tab to its MRU or fallback target retain navigation reveal. Native keyboard focus may scroll its target into view; this is distinct from pane focus or background metadata. The overflow range isolates mouse-down from pane activation without suppressing native focus or range interaction.

### D-workbench-tab-close-mru

[2026-11-28, user decision] Closing the active tab activates the most recently active surviving tab instead of the adjacent neighbor.

- **Scope**: Tab activation history is tracked per pane (`recentTabIds` on each `WorkbenchPaneNode`, newest first), so closing the active tab in a pane with remaining tabs returns to that pane's previous active tab without jumping to another split pane. Workbench pane-focus history (`recentPaneIds` on `WorkbenchPersistedState`, newest first) handles empty-pane removal: when closing the last tab of a focused pane removes that pane in a multi-pane layout (including sole-tab content-header Close), focus returns to the most recently focused surviving pane and its active tab.
- **Missing predecessors and fallback**: Closing or moving an inactive tab prunes it from `recentTabIds`, so closing the active tab skips any predecessor that no longer exists in that pane. When no remaining tab in the pane appears in `recentTabIds` (for example background-inserted tabs or older persisted state without history), selection falls back to the adjacent neighbor rule (same index, or preceding tab when closing the last tab). Empty-pane focus removal falls back to the first surviving pane if no prior pane remains in `recentPaneIds`.
- **Persistence**: Both `recentTabIds` and `recentPaneIds` are stored in the existing `foxwarm_workbench_state_v4` layout without a new storage version, so MRU close order survives reload. Normalization deduplicates, prunes removed IDs, keeps the active tab/focused pane first, and seeds older v4 states lacking history fields.
- **User paths**: Tab-strip Close button, middle-click, sole-tab content-header Close, tab context-menu Close, keyboard Close (`Enter`/`Space` on focused Close controls or keyboard-invoked tab menu) and, in the Desktop app, Ctrl/Cmd+W ([D-webui-workbench-shortcuts](#d-webui-workbench-shortcuts)) all flow through `closeWorkbenchTab` and `removeTab`.

### D-webui-workbench-shortcuts

[2026-12-14, user decisions] The workbench's own shortcuts follow VS Code, with the command modifier (Cmd on Apple platforms, Ctrl elsewhere; the Desktop host's platform when one frames the page). One App `keydown` listener on the window handles the layout shortcuts through `workbenchShortcut`, by physical key (`code`), only with the desktop layout, whose tabs are visible; below the mobile breakpoint they do nothing, and so does the macOS File › Close Tab:

- **Sidebar.** Ctrl/Cmd+B shows or hides the sidebar, as its collapse and expand buttons do; their tooltips name the key through i18n. It works in browsers too, not on mobile.
- **Session panel.** Ctrl+Alt+B, Cmd+Option+B on macOS, toggles the [Session panel](./webui-session-panel.md); Control+Option+B stays, because Chrome on macOS opens its Bookmark Manager on Cmd+Option+B.
- **Close tab.** In the Desktop app, Ctrl/Cmd+W closes the focused pane's active tab through `closeWorkbenchTab`, so it returns to the previous tab ([D-workbench-tab-close-mru](#d-workbench-tab-close-mru)) and leaves the Setup tab open during first-run Setup. It never closes the window, also not for the last tab. An app window has no tabs: there it closes the window. In a browser the key stays the browser's.
- **Close window.** In the Windows app, Ctrl+Shift+W closes the window as its title-bar close button does (the main window hides to the notification area) through the frame's `close-window` message ([D-window-frame](./webui-window-frame.md#d-window-frame)). It is the window's command, not a layout shortcut: `installWindowShortcuts` adds it for every WebUI root (the workbench, Simple mode, identity pages and app windows) at every width, in the capture phase, so a dialog that stops every key doesn't block it. The macOS app's File › Close Window gets Shift+Cmd+W ([macOS menus](./desktop-macos.md#menus-and-shortcuts)), and its File › Close Tab sends `foxwarm-close-tab` for a Cmd+W the page left alone. Alt+F4 and the Windows system menu are unchanged.
- **Search.** [2026-12-14] User decision ([D-webui-global-search](./webui-global-search.md#d-webui-global-search)): Ctrl+K, Cmd+K on Apple platforms, opens the global search palette and closes it when open (the palette handles the key itself). Control+K on macOS stays the text fields' kill-line. It works in browsers, which bind Ctrl+K to address-bar search but let pages take it, and in the Desktop apps. A focused terminal keeps it (`terminalFocused`): off macOS xterm sends Ctrl+K to the shell, and on macOS Cmd+K is the terminal's to clear. Code keeps it in its own document, where it starts chords.
- **Mouse back and forward buttons** move through the window's history, which tab activation fills with `#tab/<id>` routes. WebView2 does this itself; the macOS host delivers the buttons to the page ([macOS](./desktop-macos.md#menus-and-shortcuts)).
- **Dialogs and popover forms.** [2026-12-14] Coordinator decision from review: while a modal dialog is shown (`[aria-modal=true]` or `dialog:modal`, rendered and not hidden), wherever focus is, or while focus is in a popover form (`dialog`, `[role=dialog]`, `[role=alertdialog]`, `[role=menu]`, `[role=listbox]`), B, Alt+B, K and W do nothing, also through `foxwarm-close-tab` (`modalUiActive`). So a form such as New session or New task isn't unmounted with its draft or a tab closed under it. A modal counts regardless of focus because focus isn't always inside it: a dialog moves focus into itself a moment after it opens, and a click on its blank space moves focus to the body. Ordinary inputs and the composer aren't excluded.
- **Side buttons don't activate a pane.** A press with the back or forward button over another pane, and any focus it moves, doesn't focus that pane (`isHistoryButton` in `WorkbenchPane` and `WorkbenchContentHost`): activating it first would push its route, so the step would return to where it started and drop the forward entries.
- **Focused content keeps its keys.** The handler skips a key already handled (`defaultPrevented`), part of IME composition, or typed with AltGraph (Windows reports AltGr as Ctrl+Alt, and some layouts type characters with AltGr+B). A held key acts once; its repeats are consumed so that they neither repeat the action nor fall through to the browser or the macOS menu bar. Code runs in its own document and keeps Ctrl/Cmd+W (its editors), Ctrl/Cmd+B and its mouse-button editor history. Only Ctrl+Shift+W reaches the window from Code, when Code leaves it alone: a listener on the embedded frame's same-origin window (`listenForCloseWindow`) and, in a Code window, Code's page script ([Code](./code-services.md)) decide after the key's dispatch, since Code's own listeners come later and handle a binding or a pending chord with `preventDefault`. The terminal keeps Ctrl+W and Ctrl+B off macOS, because xterm cancels the control keys it sends to the shell (D-webui-terminal-shortcuts in [Terminal design decisions](./webui-terminal.md#design-decisions)); Cmd keys aren't xterm's, so on macOS Cmd+W in a terminal closes its tab.

### D-workbench-pane-collapse

**Directly selected layout operation under [resource lifetime separation](../behaviors/workbench-and-chat.md#mounted-visible-and-running-are-independent).** Collapse hides layout space without invoking tab/resource Close. Store normalization and header controls implement that effect; restoring geometry does not authorize component recreation.

The pane toolbar exposes Collapse only when the workbench has multiple panes. Collapse uses a horizontal minimize line; Expand keeps its direction-aware expansion icon and remains available for a collapsed pane even when it is the only pane, including a persisted collapsed root or a pane left after its siblings close; clicking a collapsed tab also expands it. A pane's direct parent split sets the direction: row splits use a narrow vertical tab list, column splits use a horizontal tab bar, and a single root pane defaults to the horizontal bar. Fixed-pixel panel constraints release space to siblings; expansion restores the pane's recorded size after the panel library applies its new constraints. Separator dragging does not silently collapse panes. Stored split sizes are not overwritten while a direct child pane is collapsed, so reload retains a reasonable expansion size. Live Group defaults are reseeded only when the child topology changes, not on every size publication. When all direct children are collapsed panes, compact chrome is rendered without a resizable Group rather than forcing a tab bar to fill the empty space.

[Collapse and resource behavior](../behaviors/workbench-and-chat.md#tabs-select-surfaces-panes-arrange-them) retains tab records without invoking resource Close. Collapsed chrome admits only labels, controls and DND targets; content admission follows [the stable host](./webui-workbench-content.md#d-workbench-stable-content).

Pane `collapsed` state is saved in the existing v4 layout. Normalization defaults missing or non-true values to expanded and preserves true values while pruning obsolete tabs, without a new storage version.

### D-workbench-pane-drag

[2026-10-14] Actual empty space in the desktop pane's tab strip or sole-tab content header drags the entire pane, including its ID, ordered tab records, active tab, and collapse state. There is no dedicated Move icon/button or invisible fixed-width placeholder. Only explicitly marked layout containers activate pane dragging; descendant tabs/icons, buttons, inputs, menus, title text, and body content keep their own interactions. Empty tab-list/chrome space retains the same entry in collapsed row/column panes. A lone pane has no pane-drag entry regardless of tab count.

Pane dragging uses the existing DND context, sensor, overlay, pane edge highlights, and layout-tree removal/split helpers. Header blank-area presses do not navigate the old active tab. Divider-resize handling retains priority at its boundary. Left/right/top/bottom edges dock the intact pane beside the target; center and tab-row targets do not merge or swap panes. Self-drops and cancellation leave the layout unchanged. A moved collapsed pane derives its chrome direction from its new direct parent split.

With a [window frame provider](./webui-window-frame.md#d-window-frame), pane drag keeps this blank space ([2026-11-13] user decision). A tab strip without pane drag (a lone pane) moves the window instead, and the strip nearest the window controls reserves their overlap plus a 40 px window-drag gap; `WorkbenchPaneDragArea` marks these rows with `frameRow`.

[Pane movement consequences](../behaviors/workbench-and-chat.md#tabs-select-surfaces-panes-arrange-them) differ from ordinary tab/Sidebar reorder, Keep and center/edge actions; the existing DND dispatch keeps those paths separate.

### D-workbench-terminal-panel

[2026-10-12] Desktop Terminal launch belongs to the leftmost status-bar control. It opens a lower ordinary workbench pane, initially around 260px (bounded to 25–50% of its source pane), or reuses an exact normalized node/cwd target. With no terminal tab for the target, it first reopens a running terminal of that exact target that no tab shows, so Close/toggle cycles do not accumulate shells. Restored terminal tabs sharing the focused editor are docked below it; a terminal already dragged into another pane is reused there rather than moved back. New panel sizing is optional in `splitPaneWithNewTab`/`dockTabToPaneEdge`; ordinary splits retain 50/50 defaults. Without master, the target comes from the Session's Node or the first Node that can host a terminal; with none, the control opens a status popup with the [no-Node notice](./hosted-capabilities.md#d-hosted-code-terminals) and the System › Nodes action (`terminalNotice`).

[Terminal panel action/resource behavior](../behaviors/workbench-and-chat.md#tabs-select-surfaces-panes-arrange-them) distinguishes toggle/collapse from Close. The panel reuses pane/tab DND, divider sizing and v4 persistence. Terminal-only Close closes those tabs, detaching their PTYs, and never migrates them; disposed connection starts cannot create replacement PTYs after an awaited lookup. Mixed-pane migration and mobile Session-options dispatch remain separate paths.

## Tests

Responsive fixtures use one coherent geometry sample after the native scrollbar gutter is published. Desktop/mobile actions wait for their destination shell and resolve the current control while preserving actual pointer input and iframe identity checks. Tasks/Nodes popup actions use stable locator geometry because completion of the bounded preview can move the action after the popup first appears. Runtime/queue probes seed their intended Timeline preference, clear unrelated composer drafts through the editor, and keep HTTP history metadata consistent with injected realtime state so post-command refreshes do not fabricate idle transitions.

- Minimap divider/reading-column probes select Detailed explicitly; fresh-default probes retain Conversation. Full width is selected by its accessible switch name, independently of mode-specific settings order. A DOM-visible menu doesn't settle that accessibility-tree query, so probes wait for the switch itself before reading it.
- Overflowing multi-pane tab probes use real wheel, mouse press/release, divider dragging, and Tab/Enter/Space input. They cover metadata and pane-focus scroll preservation, explicit same-ID and changed-ID reveal, range interaction, matching/canceled middle gestures, initial restoration, keyboard Close, and MRU active-close selection across strip Close, middle-click, keyboard Close, sole-tab content-header Close, multi-pane removal, missing predecessors, and reload persistence. Keyboard probes enter the target strip before walking native Tab order, so unrelated mounted Chat controls do not consume the traversal budget.
- Header-space probes exercise the actual blank strip/sole-tab/collapsed entry, preserved pane records and cancellation, all distinct sole-tab header layouts, title/input/button exclusion, minimize versus expansion icons, and absence of a Move control or reserved slot. Existing Terminal movement retains its resource lifecycle.
- Stable content lifecycle, geometry, request/DOM identity, and moved-content error-boundary tests are documented in [Workbench content hosts](./webui-workbench-content.md#tests).
- Pane browser probes cover row/column/nested collapse geometry, space release and size restoration, selected-tab expansion, reload, simultaneous collapsed panes, recovery of a persisted or remaining lone collapsed pane, single-pane control visibility independent of tab count, real Terminal detachment and kept Code unmounting without resource Close, the same kept Code iframe across collapse/expand including inactive Code, whole-pane movement across nested splits, collapsed direction after movement, and Escape cancellation. `sessionListAndWorkbenchState.test.mjs` covers persisted v4 tab normalization.

## Integration

- `WorkbenchLayout` receives a `renderPane` callback for pane chrome and empty registered content slots. App separately projects the stable tab-owned content list into `WorkbenchContentLayer`; geometry and lifecycle ownership are canonical in [D-workbench-stable-content](./webui-workbench-content.md#d-workbench-stable-content).
- `useWorkbenchStore` is consumed by parent orchestration components to open chat, terminal, Agents, Setup, Search, Logs, Tasks, Nodes, and Code tabs, manage focus/collapse, and handle drag-end events that call `moveTabToPane`, `dockTabToPaneEdge`, `splitPaneWithTab`, or `movePaneToEdge`.
- The `reconcileTabs` action allows external systems (e.g., session managers) to bulk-update tabs and layout atomically.
- Drop target types (`WorkbenchDropTarget`) define the contract between drag-end handlers and store actions.

### D-workbench-text-controls

[2026-10-12] Text-entry controls use a small bounded corner radius, normal weight, semantic text/placeholder colors, and the manifest's dedicated control typography. The 16px focus-zoom floor is touch-only, not a desktop-wide override. Built-in composer radii and typography are reduced through their manifests; body and code typography remain independent. Code-editor inputs (`.foxwarm-code-editor`) and its controlled fallback are excluded from form-control overrides. This common rendering path applies to imported themes without theme-ID CSS branches.

Focused desktop panes retain neutral borders without the old accent ring. Focus ownership, routing, keyboard behavior, and active-tab indicators remain intact; this avoids a clipped colored outline appearing only at rounded pane corners. Chrome palette roles and the independent mode choices are owned by [D-webui-theme-v3-chrome](./webui-theme-system.md#d-webui-theme-v3-chrome).

The status bar itself is transparent and does not paint a full-width plate. Individual controls retain hover/focus/open highlights; theme status-surface data is an interaction base, not a permanent footer fill. Gallery and detailed previews use the same transparent footer treatment.

Mobile-specific navigation, headers, and preferences follow the [mobile shell contract](../threads/webui-mobile-shell.md); desktop data and workbench owners remain unchanged.
