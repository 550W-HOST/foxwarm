# Unit: webui-settings-menu

Files: packages/webui/src/components/GlobalUiSettingsMenu.tsx, packages/webui/src/components/SessionUiSettingsMenu.tsx, packages/webui/src/chatPreferences.ts, packages/webui/src/contextScrollbarSettings.ts, packages/webui/src/components/menuPositioning.ts, packages/webui/test/mainHostMenuDismissal.e2e.mjs

## Purpose

Renders the global sidebar settings split button (gear opens Setup; attached dropdown holds color mode, reload, and Logs) plus the per-Chat session-header dropdown for browser-local input/chat display preferences and Debug.

## Key Exports

- `GlobalUiSettingsMenu` — default-exported React component rendering the Appearance gear plus its attached settings dropdown
- `SessionUiSettingsMenu` — per-Chat header menu (a bottom sheet on a phone) for timeline view (phone only; the desktop header has its own switch), tool card titles (Detailed and Grouped), usage badges, Full width, minimap or turn-scrollbar visibility, and, under Advanced, direct-user metadata visibility, the send key and Debug
- `clampAnchoredMenuHorizontally` — pure preferred-alignment + viewport-gutter clamp helper
- `readHorizontalViewportBounds` — intersects the layout/body bounds with the current visual viewport
- `placeAnchoredMenuVertically`, `menuPortalContainer`, `useMenuDismissal`, `useAnchorBox` — shared vertical flip/clamp-or-shrink, modal-dialog-aware portal target, outside-press/frame-focus/Escape/resize dismissal, and trigger tracking used by `ContextMenu` and `Select` ([D-webui-menu-anchoring](./webui-small-components.md#d-webui-menu-anchoring))
- `listenForFocusIntoFrame` — the frame-focus part of that dismissal, also subscribed by every popover with its own outside-press listeners (below) ([webui-small-components](./webui-small-components.md#d-webui-shared-select))
- Both menus use the existing send-mode union (`'modEnter' | 'enter'`) at their component boundary.
- `TimelineView` — the single display-mode union shared by every Timeline consumer; `readChatPreferences` defaults to Conversation, reads valid viewport-specific modes before the supported desktop legacy grouping boolean, and `setTimelineView` writes only the current viewport family's key (`foxwarm_timeline_view_v1` or `foxwarm_mobile_timeline_view_v1`). App, popup, embedded and scoped identity Chat roots all use this hook; standalone Chat also defaults to Conversation. See [D-webui-timeline-view](../modules/webui-timeline.md#d-webui-timeline-view).
- `GlobalUiSettingsMenuProps` — props interface for the required Appearance action, optional Logs action, `setupActive`, `toolbar`/`rail` variant, and preferred menu alignment/side

## Function Index

| Function | Lines (approximate) | Description (one phrase) |
|----------|---------------------|--------------------------|
| `GlobalUiSettingsMenu(props)` | ~20–end | Split button: Appearance gear, attached dropdown trigger, and dropdown panel |
| `SessionUiSettingsMenu(props)` | `SessionUiSettingsMenu.tsx` | Session-header Chat preference menu with a collapsed Advanced group and local minimap/turn-rail synchronization |
| `clampAnchoredMenuHorizontally(options)` | (menuPositioning.ts) | Keeps the preferred start/end placement when possible and otherwise clamps both horizontal edges |
| `readHorizontalViewportBounds()` | (menuPositioning.ts) | Reads body/layout/visual-viewport horizontal bounds for zoom-aware placement |
| `placeAnchoredMenuVertically(options)` | (menuPositioning.ts) | Below, else above, else clamped (or, with `shrinkToFit`, limited to the larger side) |
| `menuPortalContainer(anchor)` | (menuPositioning.ts) | The open modal `<dialog>` containing the anchor, otherwise `document.body` |
| `listenForFocusIntoFrame(onDismiss)` | (menuPositioning.ts) | Calls `onDismiss` when focus moves into an iframe of the page while the document keeps focus; returns the unsubscribe |
| `useMenuDismissal(options)` | (menuPositioning.ts) | Closes an anchored menu on outside press, focus moving into a frame, optional Escape and resize; never on scroll. Presses are seen in the capture phase, so controls that stop their press still dismiss; presses inside the menu or `insideRefs` (such as a toggling trigger) don't. Calls the owner's latest `onDismiss` without subscribing again each render |
| `useAnchorBox(element, active)` | (menuPositioning.ts) | The trigger's viewport box while a menu is open, measured before the first paint and then once per animation frame; a detached or undisplayed trigger keeps its last box |

## Dependencies

- `./ReloadAppButton` — button component that triggers a full app reload

## Behavior

- The control is one gear button ([D-webui-settings-placement](../modules/webui.md#d-webui-settings-placement)) inside the bordered `data-global-ui-settings-split` frame: `Open settings` (tooltip `Settings`) with `aria-haspopup="dialog"`, `aria-expanded`, and `aria-controls` pointing at the open panel, a non-modal `role="dialog"` named `Settings`. The panel starts with `Appearance settings…` (`data-open-appearance`), which calls `onOpenSetup` and closes the panel, then color mode and Application. The `toolbar` variant is 34px square at the header height; the `rail` variant (collapsed sidebar) is 32px.
- Manages open/closed state of the dropdown menu with click-outside and Escape key dismissal via document event listeners; Escape returns focus to the chevron part. The panel follows the chevron in DOM order, so Tab from the open chevron enters the menu.
- Provides only the frequent `Auto` / `Light` / `Dark` color-mode control, a `SegmentedControl` like Appearance's (`data-color-mode`); its rows (Appearance settings…, the Application items) share one inset, icon size and text size. Management's Appearance section repeats color mode above its palette preview and exclusively owns theme-family and portable file management.
- The session-header menu provides the Detailed / Grouped / Conversation `timelineView` radio group on the phone only (the desktop Chat header's view switch owns it there, [D-chat-header-launch-actions](./webui-chat.md#d-chat-header-launch-actions)), `showUsageBadge`, Conversation-only `Show inter-agent messages` and `Show commentary` switches (both default on), browser-local `Full width` (default on), `Show minimap` (Detailed and Grouped) or `Show turn scrollbar` (Conversation, default on) with its sub-option `Show all turns` (default off), and, under a collapsed **Advanced** group at the bottom, `Show user message metadata`, the **Send shortcut** choice and **Debug info** ([2026-11-26, user decision 2 on the OOBE review]: rarely used entries move out of the main list; [2026-12-07, user request]: the send key, usually set once, joins them). `Show all turns` is indented under `Show turn scrollbar` behind a left guide line and is rendered only while the rail is shown, like the Conversation-only switches, because the range applies only to a mounted rail; its stored value is kept while hidden. On mobile (`mobile`), `showUsageBadge` moves to the top of Advanced instead of the Chat list ([2026-12-04, user request]); it is the same `role="switch"` row (`data-session-ui-show-usage`) and writes the same shared preference, which the mobile timeline honors like desktop ([mobile shell](../threads/webui-mobile-shell.md#d-mobile-list-and-chat-preferences)). Conversation follows its [scroll display](../modules/webui.md#d-webui-conversation-scroll-display) and shows `Show turn scrollbar` in place of the minimap toggle. Detailed and Grouped disable that toggle only when minimap is the sole enabled context display, so their scrollbar/minimap preferences cannot become both disabled.
- [2026-12-14, user decision] In Detailed and Grouped, a **Tool card titles** radio group (`data-session-ui-tool-titles`; `Summary` / `Command`) follows the timeline view group. Summary (default) makes a collapsed tool card's header show the summary its call states instead of its command ([D-webui-tool-card-titles](./webui-tool-timeline.md#d-webui-tool-card-titles)). Conversation hides the group because its headers don't follow it. The choice is browser-local in `toolCardTitles.ts` (owned by [webui-tool-timeline](./webui-tool-timeline.md)), which the menu and the cards read directly; a same-page event and `storage` events keep every root in step.
- The send-key choice is a `role="radiogroup"` named `Send shortcut` with `Cmd/Ctrl+Enter` and `Enter` radios; its stored preference and installation default are owned by [the composer](./webui-chat-composer.md). The menu detects macOS/iOS to display the correct modifier key label (Cmd vs Ctrl) through `modifierKeyLabel` in `sendKey.ts`.
- The two Conversation switches appear in that order immediately above Full width and retain their values across Timeline changes. They use `useChatPreferences` and its storage-event synchronization across ordinary, popup and embedded roots, with no backend/Session settings. Off means folded into Activity, not deleted; commentary classification and communication authority follow [Timeline view](../modules/webui-timeline.md#d-webui-timeline-view).
- `Full width` is stored with the other browser-local Chat preferences and synchronized through storage events across App, popup, and embedded roots. Turning it off bounds and centers the Chat column (Timeline and Composer) at 880px; it does not resize the viewport, minimap, or individual timeline cards.
- `useChatPreferences` is the single browser-local owner used by ordinary and embedded Chat roots. Setters write the established keys and update their own root; `storage` events update other roots without writeback effects or stale echoes.
- [2026-12-09] On the standalone administrator page only, a `Switch to simple mode` row follows Open logs and saves the installation mode ([D-webui-simple-mode](./webui-simple-mode.md#d-webui-simple-mode)); simple mode's account menu switches back, and Management › Appearance's Interface mode switches either way. The phone shell, which has no UI settings menu, offers the same row in its workspace tools menu ([mobile shell](../threads/webui-mobile-shell.md)).
- Application rows are Reload WebUI, then Open logs (when available). The gear opens Appearance. Tasks uses [direct navigation](./webui-tasks.md#d-webui-tasks-navigation) instead of a row here. Rows place the Reload refresh and Logs document icons before their labels; Reload has no trailing icon.
- The global menu closes automatically after color-mode change, Logs activation, or a gear click. Both menus close on Escape/outside click and when focus moves into an embedded frame; opening Debug also closes the session menu.
- [2026-12-03, coordinator decision] Popovers dismissed by outside presses also close when focus moves into an iframe of the page, such as the embedded Code workbench: presses and keys inside a frame never reach the parent document, so the frame taking focus (a window `blur` after which the document still has focus and `document.activeElement` is an `IFRAME`) stands in for both. A blur of the whole window, such as switching applications or browser tabs, leaves `document.hasFocus()` false and keeps the popover. `useMenuDismissal` (ContextMenu, Select) includes it; the Nodes popover, both settings menus, NodePicker, the model selector popup, the status-bar and processing-status popups, running commands, the token-usage popup, the Tasks filters, SessionSelector and the mobile terminal menu subscribe `listenForFocusIntoFrame` beside their own listeners. The Code bridge carries only `open`, `ready` and `response` messages, so Escape pressed inside Code isn't forwarded; Code taking focus, programmatically or by a click, is what closes the popover.
- `menuAlign` remains the preferred start/end alignment rather than an absolute promise. While open, the component measures the trigger/menu against the body and visual viewport, preserves the preferred alignment when it fits, and translates the menu only enough to keep an 8px horizontal gutter on both edges.
- Horizontal placement stays live while the menu is open, so viewport resize, sidebar width/position changes, scroll, browser zoom/pinch zoom, and menu width changes are re-clamped without closing the menu. Menu height-only changes do not alter horizontal placement.
- The session-header menu uses the same placement helpers and intersects the viewport with its nearest Chat root, so a narrow split pane shrinks and clamps the menu inside the pane's clipping boundary.
- The menu keeps its existing in-tree absolute positioning and z-index rather than moving into a global portal, so Code iframe/stacking behavior and unrelated dropdowns/popovers are unchanged.
- The normal and Code-embedded sidebars prefer `menuAlign="end"`; the collapsed rail uses `variant="rail"` with `menuAlign="start"`. Placement is measured against the frame. When `setupActive` is true (App: Appearance or Logs is the current view, expanded and collapsed; Code-embedded: Setup target), the gear and its border get the accent selected treatment and the Appearance row carries `aria-current="page"`.

## Integration

- `GlobalUiSettingsMenu` connects only the compact color-mode control to the shared browser-local runtime and delegates Appearance/reload/Logs. Chat/App owns the session-header menu's existing browser-local preference state. Instance name/tab icon are server-backed WebUI settings edited in Setup Appearance.
- Theme-family and file-management ownership is documented in [D-webui-theme-controls](./webui-theme-system.md#d-webui-theme-controls).
- Delegates app reload to `ReloadAppButton`.
- Delegates the gear and `Open logs` through the corresponding callbacks, and labels reload `Reload WebUI`. The expanded and collapsed sidebars open the Logs section; the Code-embedded sidebar opens the existing popup leaf. Logs ownership is documented in [WebUI Logs](./webui-logs.md).
- Code launch actions are intentionally not exposed here; the dedicated sidebar Code split button is the primary entry and owns launch-mode configuration.
- Designed to sit in a toolbar/header and align its dropdown via the `menuAlign` prop.
- Placement and authority are canonical in [D-webui-settings-placement](../modules/webui.md#d-webui-settings-placement).
- The browser preference fixture asserts the React root and visible session-options trigger before reading the effect-published preference probe; document `load` alone does not establish mounted-UI readiness.

## Design Decisions

- [2026-11-12; updated 2026-12-16] Appearance is one click from the sidebar header through the gear's primary action rather than a menu row or another navigation row; canonical in [D-webui-settings-placement](../modules/webui.md#d-webui-settings-placement).

- [2026-07-22] Global UI settings placement is preferred-alignment plus viewport clamping: preserve the current start/end alignment when there is room, but if either horizontal edge would leave the body/visual viewport, shift the whole menu inside an 8px safe gutter even though it no longer aligns with the trigger corner. Apply this to ordinary desktop/mobile and Code-embedded sidebars without changing other popovers or iframe stacking.

Mobile-specific navigation, headers, and preferences follow the [mobile shell contract](../threads/webui-mobile-shell.md); desktop data and workbench owners remain unchanged.
