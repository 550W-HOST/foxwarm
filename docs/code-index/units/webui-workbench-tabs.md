# Unit: WebUI Workbench Tabs

Files: packages/webui/src/components/useHeldTabWidths.ts, packages/webui/src/components/WorkbenchPaneContext.tsx, packages/webui/test/mainHostTabStrip.e2e.mjs, packages/webui/test/mainHostTabPointer.e2e.mjs

## Purpose

How a pane's tabs are shown, kept in view, operated and closed. Panes, splitting, dragging and shortcuts are in [WebUI Workbench](./webui-workbench.md).

## Function Index

| Function | File | Description |
|---|---|---|
| `useBelowTabStrip()` | WorkbenchPaneContext.tsx | True for tab content below a pane's strip, where the tab already shows title, icon and Close |
| `useHeldTabWidths(row, tabIds)` | useHeldTabWidths.ts | Keeps tab widths from a press until the pointer leaves the strip, and gives a closed tab's place to the next one |

## Design Decisions

### D-workbench-tab-strip

**[2026-12-28] User decision.** The tab strip is always there. A pane with one tab shows it like any other, and one 40 px row below it holds the content's details (Node, directory) and actions, so opening a second tab or closing it doesn't move the text. What stays fixed is the height: a tab's width, and with it the place of its Close, depends on the tabs beside it. This replaces the [2026-10-01] user decision that a sole tab has no strip and puts its × at the left of the content header, and the header Close, icon drag handle and pane controls built for it.

- **One place per thing.** The tab shows the icon, title and Close. Content below a strip (`useBelowTabStrip`, supplied by the tab-owned content host) doesn't repeat them: `ContentHeader`, Terminal and Management use the 40 px row in the tab's color, and Search starts with its form. Code and Brief have no row of their own.
- **Steady under the pointer.** [2026-12-28] From a press until the pointer leaves the strip (after a tap, one second), tabs keep their widths and the strip doesn't scroll by itself (`useHeldTabWidths`). So the second click of a double-click lands on the same tab, and after a Close the next tab takes the closed one's place and width, with its own Close under the pointer. A key press or a window resize ends it; a drag that leaves the strip ends it when the button is released.
- **Very narrow panes.** A tab's minimum width never exceeds its row, and below 100 px of row the icon goes and the padding shrinks, so the current tab's Close stays whole.
- **Keyboard and screen readers.** The strip is a tab list with one tab stop. Arrow keys, Home and End move focus, Enter or Space selects, Delete closes, and closing a focused tab moves focus to the pane's new current tab.
- **Without a strip.** Popups, Code-embedded leaves and phones keep their own titles, icons and Back.
- **Tab menu.** Right-click, or Shift+F10 / the Menu key on a focused tab, opens the shared tab menu, from the keyboard with focus in it and back to the tab on Escape: Keep, copy, Move to new window and close operations. [2026-12-19, UI walkthrough] Close, Close others and Close all form one group with distinct icons, and none is red: closing a tab loses nothing ([D-webui-menu-presentation](./webui-small-components.md#d-webui-menu-presentation)). A terminal without a backend ID has the popout action disabled.
- **Setup.** Forced Setup refuses closure through App's guard.

### D-workbench-tab-navigation

**Directly selected navigation behavior under [the workbench surface model](../behaviors/workbench-and-chat.md#tabs-select-surfaces-panes-arrange-them).** Explicit tab activation must remain distinguishable from manual strip scrolling. Reveal logic and persisted layout implement that distinction rather than treating every measurement as new navigation.

[2026-10-14] A tab strip reveals its selected tab when that target first becomes available, the active tab changes, or App explicitly requests tab navigation. Explicit navigation to an already-selected offscreen tab still reveals it. [2026-12-28] A selected tab that was in view also stays in view when the strip or a tab changes size (a restored layout settling, a rename, a narrower window); once the reader scrolls it out of view, size changes leave the strip alone. App passes a transient, non-persisted request through the pane; ordinary pane focus synchronizes focus and routing without making that request.

Manual wheel/range scrolling remains in place through Session metadata updates, tab-array reconstruction, split-size publication, and closing an inactive tab. Selecting or moving a tab with activation, restoring a strip, and closing an active tab to its MRU or fallback target retain navigation reveal. Native keyboard focus may scroll its target into view; this is distinct from pane focus or background metadata. The overflow range isolates mouse-down from pane activation without suppressing native focus or range interaction.

### D-workbench-tab-close-mru

[2026-11-28, user decision] Closing the active tab activates the most recently active surviving tab instead of the adjacent neighbor.

- **Scope**: Tab activation history is tracked per pane (`recentTabIds` on each `WorkbenchPaneNode`, newest first), so closing the active tab in a pane with remaining tabs returns to that pane's previous active tab without jumping to another split pane. Workbench pane-focus history (`recentPaneIds` on `WorkbenchPersistedState`, newest first) handles empty-pane removal: when closing the last tab of a focused pane removes that pane in a multi-pane layout, focus returns to the most recently focused surviving pane and its active tab.
- **Missing predecessors and fallback**: Closing or moving an inactive tab prunes it from `recentTabIds`, so closing the active tab skips any predecessor that no longer exists in that pane. When no remaining tab in the pane appears in `recentTabIds` (for example background-inserted tabs or older persisted state without history), selection falls back to the adjacent neighbor rule (same index, or preceding tab when closing the last tab). Empty-pane focus removal falls back to the first surviving pane if no prior pane remains in `recentPaneIds`.
- **Persistence**: Both `recentTabIds` and `recentPaneIds` are stored in the existing `foxwarm_workbench_state_v4` layout without a new storage version, so MRU close order survives reload. Normalization deduplicates, prunes removed IDs, keeps the active tab/focused pane first, and seeds older v4 states lacking history fields.
- **User paths**: Tab-strip Close button, middle-click, tab context-menu Close, keyboard Close (`Enter`/`Space` on focused Close controls or keyboard-invoked tab menu) and, in the Desktop app, Ctrl/Cmd+W ([D-webui-workbench-shortcuts](./webui-workbench.md#d-webui-workbench-shortcuts)) all flow through `closeWorkbenchTab` and `removeTab`.

## Closing and moving tabs

- The pane and tab menus reopen the most recent close operation. The window keeps ten batches in memory, with the original tab positions, pane and active tab. When the pane is gone the batch joins the focused pane in order. If the tab is already open, reopening consumes the entry and focuses its current pane. Moves and automatic cleanup are not user closes. The browser retains its own reopen shortcut.
- The pane menu lists the pane’s tabs when the strip overflows. Choosing one activates and reveals it.
- Moving Management opens its current section. Owners of retained editors confirm potential draft loss through the in-app dialog. A Search move carries query and scope in the URL fragment and reruns a submitted search; a draft stays editable.

## Verification

- `mainHostTabPointer.e2e.mjs` covers double-clicks, closing several tabs at one place, switch-then-drag, clicks whose pointer slips, taps, keeping the current tab in view, very narrow panes, and the keyboard paths of the tabs and both menus, with a layout between presses.
- `mainHostTabStrip.e2e.mjs` checks that text and Close keep their place between one and several tabs, title shortening and rename, split from the menu, the keyboard tab menu, sole-tab and pane drags, narrow panes and reveal, the Session panel, the empty pane, every tab type, the window frame and the phone header.
