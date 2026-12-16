# Unit: webui-small-components

Files: packages/webui/src/components/FoxwarmMark.tsx, packages/webui/src/components/MobilePageHeader.tsx, packages/webui/src/components/ContentHeader.tsx, packages/webui/src/components/ContextMenu.tsx, packages/webui/src/components/AgentCreationMenu.tsx, packages/webui/src/agentCreation.ts, packages/webui/src/components/CreateTabButton.tsx, packages/webui/src/components/CodeLaunchButton.tsx, packages/webui/src/components/NodeTargetSelect.tsx, packages/webui/src/components/Select.tsx, packages/webui/src/components/selectKeyboard.ts, packages/webui/src/pointerQueries.ts, packages/webui/src/launcherDraft.ts, packages/webui/src/components/ImageParts.tsx, packages/webui/src/components/RuntimeBusySpinner.tsx, packages/webui/src/components/ReasoningCard.tsx, packages/webui/src/reasoningSummary.ts, packages/webui/src/components/ReloadAppButton.tsx, packages/webui/src/components/Sidebar.tsx, packages/webui/src/components/SpecialBlock.tsx, packages/webui/src/components/SyntaxHighlightedText.tsx, packages/webui/src/components/ThreadLineButton.tsx, packages/webui/src/utils/languages.ts, packages/webui/src/components/backdropDismiss.ts, packages/webui/test/selectDriver.mjs, packages/webui/test/dialogDragSelection.e2e.mjs
Secondary files: packages/webui/src/components/CollapsedSidebar.tsx, packages/webui/src/components/ModelThreadCard.tsx

## Purpose

A collection of small, reusable React UI components and utility functions for the Foxwarm web interface, providing layout primitives (headers, sidebars, context menus), display widgets (syntax highlighting, image previews, processing indicators), and language detection utilities.

## Key Exports

- `MobilePageHeader` — Transparent progressive-blur mobile heading with positive-height parent-local measurement; an optional `leading` slot (System's Back action) precedes the title.
- `ContentHeader` — Page/section header with icon, title, optional back button and actions; its sole-tab Workbench close/icon controls and empty-header pane drag entry are owned by [Single-tab headers](./webui-workbench.md#single-tab-headers)
- `ContextMenu` — Portal-based positioned context menu with keyboard/click-outside dismissal, section headers, separators, notes (a short sentence explaining nearby items, such as why one is disabled) and checked radio/toggle items
- `CollapsedSidebar` — Fixed-width collapsed sidebar rail: expand, stacked Setup gear/settings dropdown, System/Tasks/Search icons, then New session and root-session avatar buttons
- `AgentCreationMenu` — Shared Agents `+` control and single new-session/new-agent modal flow, including Agent tags plus inline validation/loading/error states
- `agentCreation` helpers — Client validation and request-body helpers that omit an empty session ID so the backend generates the existing random name
- `CreateTabButton` — Split button (Code-embedded sidebar) or inline form (`inlineOptions`, the mobile Terminal tool) for creating terminal tabs with custom node/path options; with `terminalList`, its dropdown and the mobile inline form also list running terminals ([TerminalList](./webui-terminal.md))
- `CodeLaunchButton` — the mobile Code tool's inline form for opening Code at a remembered node/path and controlling the global new-window default; its option says "new window" in app windows and "new browser tab" in the browser ([app windows](./webui-app.md#app-windows-and-new-window-copy)). Desktop launches come from the [Sidebar Nodes menu](./webui-sidebar-navigation.md#d-sidebar-navigation).
- `NodeTargetSelect` — Shared capability-aware Code/terminal node selector, built on `Select`
- `Select` — The WebUI's only choice control ([D-webui-shared-select](#d-webui-shared-select)): `field` takes its look from the adjacent inputs' classes, `toolbar` is the compact filter control; options are `{ value, label, disabled? }`
- `reduceSelectKey` / `typeaheadIndex` / `stepEnabledIndex` — Pure keyboard model of the desktop list (`selectKeyboard.ts`)
- `usePrimaryPointerCoarse` / `isPrimaryPointerCoarse` — The WebUI's `(pointer: coarse)` touch check (`pointerQueries.ts`), shared by `Select` and `SessionListCore`
- `ImageParts` — Renders safe image attachments from legacy inline data or current authenticated blob URLs
- `useBackdropDismiss(onDismiss)` — Click-to-dismiss handlers for a modal's backdrop element or native modal `<dialog>` (`backdropDismiss.ts`); see [Backdrop dismissal](#backdrop-dismissal)
- [Runtime status](./webui-runtime-status.md) owns ProcessingStatus and queue controls.
- `QueuedMessageStatus` — Separate muted queue-count/dequeue footer, aligned by its owning timeline
- `RuntimeBusySpinner` — Shared decorative busy ring for list rows, collapsed rail, and timeline runtime status
- `ReasoningCard` — Collapsible card displaying AI reasoning/thinking Markdown through the shared model-thread-card chrome; an optional Search reveal opens only its body without changing manual disclosure.
- `ReloadAppButton` — Button that clears service workers and caches before hard-reloading
- `FoxwarmMark` — Decorative gradient fox mark shared by the Sidebar brand row and theme preview, with a per-instance SVG gradient ID
- `Sidebar` — Main application sidebar with session list, navigation, and settings
- `SyntaxHighlightedText` — Lightweight regex-based syntax highlighter for code snippets
- `ThreadLineButton` — Vertical thread-line toggle button for expand/collapse interactions
- `SpecialBlock` / `MermaidDiagram` — per-block rendered/raw/copy UI shared by display LaTeX and lazy strict Mermaid rendering
- `inferSimpleLanguage` — Maps file paths to a simplified language enum
- `SimpleLanguage` (type) — Union type of supported language identifiers

## Function Index

| Function | Lines (approx) | Description |
|----------|----------------|-------------|
| `ContentHeader({ ... })` | ~15–55 | Renders a page header with icon, title, back button, and action slots |
| `ContextMenu({ ... })` | ~40–130 | Positioned dropdown menu with portal rendering and viewport clamping |
| `Select({ ... })` | `Select.tsx` | Coarse pointer: transparent native select over the drawn trigger; otherwise the combobox trigger plus `SelectList` |
| `SelectList({ ... })` | `Select.tsx` | Combobox button, portaled listbox, placement, dismissal and keyboard handling for fine pointers |
| `reduceSelectKey(state, key, options)` | `selectKeyboard.ts` | Maps one key to open/active/commit/handled for the select-only combobox |
| `getSessionInitial(session)` | (CollapsedSidebar.tsx) | Derives a single visible initial/avatar from display name or session id |
| `CollapsedSidebar({ ... })` | (CollapsedSidebar.tsx) | Renders the compact rail with expand/new-session buttons and top root sessions |
| `AgentCreationMenu({ ... })` | (AgentCreationMenu.tsx) | Opens New session directly, selects its Agent with wrapping tags, and switches the same modal to New agent from the trailing `+` tag |
| `buildSessionCreationBody(agentId, sessionId, runtime)` | (agentCreation.ts) | Omits blank session IDs so random backend naming remains authoritative |
| `CreateTabButton({ ... })` | ~50–110 | Split button with dropdown form for custom terminal tab creation |
| `selectLauncherDraftNode(draft, nodeId)` | `launcherDraft.ts` | Preserve a same-node draft or reset a changed node's path to `/` |
| `ImageItem({ part, label })` | `ImageParts.tsx` | Resolves deployment-relative blob URLs, enforces safe-raster inline policy, and reports load failure |
| `ImageParts({ ... })` | `ImageParts.tsx` | Renders a grid of image thumbnails or download-only attachment links |
| `ProcessingStatus` | Integration | See [runtime status](./webui-runtime-status.md) for canonical operation labels, poses and details. |
| `extractOpenAIReasoningSummaryTitles(text)` | ~55–68 | Extracts bold-formatted summary titles from reasoning text |
| `getReasoningPreview(text)` | ~70–75 | Returns collapsed preview text for reasoning card header |
| `RuntimeBusySpinner({ className })` | RuntimeBusySpinner.tsx | Renders the shared small busy ring with scoped stepped CSS rotation |
| `ReasoningCard({ ... })` | ~78–120 | Expandable card rendering markdown reasoning with debounce support |
| `hardReloadApp()` | ~5–15 | Unregisters service workers, clears caches, then reloads the page |
| `ReloadAppButton({ ... })` | ~18–35 | Button component wrapping hardReloadApp with loading state |
| `Sidebar({ ... })` | Sidebar.tsx | Brand row with settings and collapse, the navigation row with the Nodes menu, and the session list ([D-sidebar-navigation](./webui-sidebar-navigation.md#d-sidebar-navigation)) |
| `buildCodeRegex(language)` | ~50–75 | Constructs a tokenizing regex for a given language |
| `classifyToken(language, value)` | ~77–90 | Determines token kind (keyword, string, comment, etc.) from matched text |
| `SyntaxHighlightedText({ text, filePath, language? })` | memo | Tokenizes and wraps code text in colored spans; YAML goes through `tokenizeYaml` (`yamlTokens.ts`, [tool argument text](./webui-tool-timeline.md#d-webui-tool-call-argument-text)) |
| `ThreadLineButton({ ... })` | ~10–30 | Accessible full-height thread gutter toggle with a fixed aligned 2px line and responsive 14px/18px hit width |
| `SpecialBlock({ kind, label, raw, children })` | `SpecialBlock.tsx` | Reusable special-rendering surface with exact raw view/copy feedback |
| `MermaidDiagram({ source })` | `SpecialBlock.tsx` | Lazy static Mermaid rendering with pre-render network/interaction rejection, dedicated SVG sanitization, theme refresh, and bounded error recovery |
| `inferSimpleLanguage(filePath)` | ~30–95 | Maps file extension/name to a SimpleLanguage value |
| `basename(filePath)` | ~25 | Extracts lowercase filename from a path |
| `extension(filePath)` | ~26–29 | Extracts file extension including the dot |
| `keywordPattern(words)` | ~30 | Builds a word-boundary alternation regex string from keyword list |

## Dependencies

- `./chatShared` — `MessagePart` type, `getCollapsedReasoningPreview`, `handleMarkdownLinkClick`, `renderMarkdown`, `ToolTag`
- `./SessionListCore` — `SessionListCore` component and `Session` type
- `./GlobalUiSettingsMenu` — Setup gear split button and settings menu used in Sidebar
- `./AgentCreationMenu` / `../agentCreation` — Shared creation menu/modals and request validation helpers
- `../utils/languages` — `inferSimpleLanguage`, `SimpleLanguage` type
- `../config` — deployment-relative `makeApiUrl` for authenticated blob delivery

## Behavior

- `ContextMenu` entries: items, `{type:'separator'}` (role `separator`) and `{type:'header', label}` (`data-context-menu-header`, a non-interactive section label). An item with `checked` is a `menuitemcheckbox` by default (`selection: 'toggle'`) or a `menuitemradio` with `selection: 'radio'`. Checked items get accent text and a visible trailing mark (`data-context-menu-mark`): a check for radio, a filled check box for toggles; unchecked toggles show an empty box and unchecked radios nothing. Callers group one-of choices under a header instead of adding their own check icons. An item's `trailingControl` (Notify on idle's `always`) uses the toggle mark itself, and its main item then shows no second mark.
- `ContextMenu` uses `createPortal` to render outside the component tree, calculates position with `useLayoutEffect`, and auto-dismisses on outside click, focus moving into an embedded frame, Escape, or resize, never on scroll ([D-webui-menu-anchoring](#d-webui-menu-anchoring)). It opens either at a `point`, where it stays, or at an `anchor` element (`preferredPlacement` `bottom-start` or `bottom-end` aligns it), which it follows while open. Callers pass the trigger element itself, not a snapshot of its box. Its vertical flip/clamp, dismissal and trigger tracking come from the shared `menuPositioning.ts` helpers, which `Select` also uses; `MENU_SURFACE_CLASS` and `SelectionMark` give both the same popup surface and radio check.
- `Select` (fine pointer): the trigger is a `type="button"` with `role="combobox"`, `aria-haspopup="listbox"`, `aria-expanded`, `aria-controls` and `aria-activedescendant`; focus stays on it while the list is open. A primary press opens or closes the list; a label click only focuses it. The button carries the current `value` attribute, the caller's `id`, `aria-label` and `data-*` attributes, so labels, disabled fieldsets and `element.value` checks keep working. The trigger sizes to its longest label, as a native select does. The `foxwarm-select` class joins `select` in the theme and component-treatment control rules in `index.css`.
- `Select` list: a `role="listbox"` portal (the open modal `<dialog>` around the trigger, otherwise the body) with `role="option"` rows, `aria-selected` on the current value, `aria-disabled` rows that cannot be chosen, the accent label plus radio check of `ContextMenu`, and a 320px maximum height. It opens below the trigger, flips above when only that side fits, otherwise shrinks to the larger side, clamps horizontally, and centers the selected option. Keys: arrows, PageUp/PageDown, Home/End, type-ahead (600ms window; a repeated character cycles), Enter/Space/Alt+ArrowUp choose; Escape closes without a change and does not reach the enclosing dialog or popover; Tab closes without a change and moves focus on. Outside presses, blur and resize close it; scrolling does not, and the list follows its trigger when the trigger moves, without scrolling its options back to the active one; choosing the current option is not a change. Presses inside the list stop at the list, so enclosing popovers with document outside-press handlers (Tasks relationship filter, Terminal/Code launchers) stay open.
- `Select` (coarse pointer): the same drawn trigger with a transparent native `<select>` covering it, which owns focus, labels, `data-*` attributes and the system picker.
- Browser fixtures drive the Select through `selectDriver.mjs` (`chooseSelectOption`, `readSelectOptions`) instead of `page.select`. The driver presses the trigger once and fails with the covering element when something else (such as the entry splash before `waitForWebUiReady`) would receive the press. The mode follows the primary pointer, not the viewport width: a phone-width fixture without touch emulation still gets the drawn list. Presence checks that hold in both modes target the `aria-label` (or the caller's `data-*` attribute), which the trigger and the native select both carry; no fixture targets a `select` element or calls `page.select`.
- `AgentCreationMenu` portals only its full-page dialog to document.body, leaving its trigger and component state in their existing owner; the [Workbench overlay boundary](./webui-workbench-content.md#d-workbench-stable-content) explains the stacking contract.
- `AgentCreationMenu` makes the shared Agents `+` open New session without an intermediate menu. The current Agent (or first available Agent) is selected by default in an accessible wrapping tag group. Each Agent tag shows the Agent's display name, else its ID, with the ID and description in its tooltip (`data-creation-agent=<id>`); the selected Agent's description shows below the tags (`data-creation-agent-description`, up to three lines) ([2026-12-13, user request](./dotnet-webui-agents-setup.md#agent-display-name-and-description)); a final `+` tag switches the one modal to New agent. Optional **Session ID** and **Runtime** sit behind a collapsed **More options** disclosure that each opening resets ([2026-11-26, user decision 2 on the OOBE review]); the dialog then focuses Create. Cancel, Escape, or backdrop dismissal from New agent returns to New session without losing its Agent, optional Session ID draft or disclosure state. Successful Agent creation retains the existing callback contract, which may create and navigate to that Agent's main Session; it does not implicitly resume the pending Session draft. An empty Agent registry keeps New session disabled but leaves New agent reachable. New agent embeds the shared Agent settings form and New session names the selected Agent's start location ([D-webui-agent-settings-form](./webui-system-agents.md#d-webui-agent-settings-form)); the dialog reads `/nodes` once per opening for Node names. A `creationRequest` (`SessionCreationRequest`: `agent` and optional `parent`) opens the same dialog with presets: the Sidebar's `Create child session` opens it as `New child session`, showing the parent and preselecting its Agent, and an Agent group's `+` preselects only the Agent; the optional fourth creation-callback argument carries `parentSessionId` into `buildSessionCreationBody`.
- `CollapsedSidebar` filters to unarchived root sessions, shows at most 20 avatars, highlights the active session, displays the canonical busy ring or static waiting dot at top-right, and independently displays unread idle completion at bottom-right with accessible title/name text. The unread contract is canonical in [webui-session-list](./webui-session-list.md#design-decisions).
- `ReasoningCard` debounces content updates, detects OpenAI-style bold summary titles for collapsed preview, and renders full markdown when expanded. Its chrome comes from the shared `ModelThreadCard` owned by [webui-timeline-thread-cards](./webui-timeline-thread-cards.md). It accepts original-index reasoning run members, keeps separate Markdown/search bodies, retains any existing count beside its icon and in its tooltip/accessible name, and permits an empty card. Optional message-level reasoning tokens use the existing Tool-duration text style at the trailing header edge. [Canonical reasoning display contract](../modules/webui-timeline.md#d-webui-contiguous-reasoning-cards).
- `ReasoningCard` exposes semantic CSS hooks (`foxwarm-reasoning-card`, `foxwarm-reasoning-card-*`, `foxwarm-reasoning-header`, `foxwarm-reasoning-tag`, `foxwarm-reasoning-preview`, `foxwarm-reasoning-body`) so optional UI style layers can retheme reasoning surfaces without duplicating reasoning rendering logic.
- `ThreadLineButton` keeps its negative-left placement and 2px line aligned to the card edge while using a 14px hit width below `sm` and 18px at `sm` and above. The outer strip remains clickable; the 2px removed from the card/text side reduces accidental interception. Its shared overflow and interaction contract is canonical in [D-webui-timeline-overflow-boundary](./webui-chat-timeline.md#d-webui-timeline-overflow-boundary).
- `ImageParts` renders PNG/JPEG/GIF/WebP through direct same-origin authenticated URLs with lazy loading, opens the shared [image viewer](./webui-image-preview.md) instead of a browser tab, exposes active/unsafe formats as download links, and shows an explicit unavailable state for transport-marked legacy failures or load errors. Canonical persistence and transport behavior: [image blob lifecycle](../threads/image-blob-lifecycle.md).
- Runtime rows and message-aligned queue actions follow [Session runtime presentation](../threads/session-runtime-presentation.md).
- In the console component treatment, both finished and processing Reasoning cards use the neutral panel/input/hover/border/text grammar; processing may use the stronger neutral hover surface but does not claim the blue semantic allocation reserved for System cards. The canonical color allocation is [D-webui-thread-card-color-allocation](./webui-timeline-thread-cards.md#d-webui-thread-card-color-allocation).
- `hardReloadApp` performs a destructive cache/service-worker purge before triggering `window.location.reload()`.
- `SyntaxHighlightedText` performs client-side regex tokenization without external highlighting libraries; classification is heuristic-based per language.
- `SpecialBlock` owns only per-block disclosure, copy state, and format-specific compact chrome, while its rendered child owns the format-specific work. Its LaTeX variant is transparent and borderless and removes the nested KaTeX display margin; Mermaid retains the labeled panel chrome. `MermaidDiagram` dynamically imports Mermaid on demand and keeps malformed model output recoverable through the parent block's exact Raw view. The canonical parser, security, header, spacing, and control-visibility contract is [D-webui-assistant-special-blocks](./webui-chat-shared.md#d-webui-assistant-special-blocks).
- `CreateTabButton` manages local dropdown state with click-outside detection and syncs terminal defaults from props via effects; it no longer displays a session/default-context hint because terminal creation is cwd/node-based.
- Its fixed 20rem dropdown also has a viewport-relative maximum width so the same split button remains usable inside the narrow Code-embedded sidebar.
- Main `CreateTabButton` and `CodeLaunchButton` selectors show approved offline/incompatible nodes disabled, preserve a stale selected node as unavailable, and apply service-specific requirements through `NodeTargetSelect`. The Code-embedded leaf does not receive the selectable node list because its fixed host message has no target fields.
- Selecting a different node in either main launcher dropdown updates the local draft node and resets its draft path to `/`; switching again resets again, while rerenders, node-list refreshes, same-node selections, and external default synchronization do not trigger this reset or persist the draft. Code also clears its local path error on an actual node change.
- `CodeLaunchButton` validates absolute POSIX paths before opening, shows inline errors for invalid input, and exposes controlled node/path/open-mode callbacks so `App` owns global persistence.

Sidebar and collapsed-rail settings delegate Setup (gear) and Logs actions to App, which also supplies `setupActive` to both; mobile delegation belongs to SessionList. The Logs contract is documented in [WebUI Logs](./webui-logs.md).

### Backdrop dismissal

[2026-12-15] A modal that closes on a backdrop click closes only when the primary press and its release were both on the backdrop: the overlay element itself, or for a native modal `<dialog>` the area outside the dialog's box (its `::backdrop`; the dialog's own padding, border and scrollbar don't count). A text selection that starts in the dialog and is released on the backdrop therefore keeps the dialog and, where the browser keeps it (Firefox for native dialogs; Chromium clears a selection while the pointer is over `::backdrop`), the selection. A press on the backdrop released inside, and secondary-button clicks, keep it too. Dismissal stays on `click`, so the release never reaches what lies under the backdrop; touch taps, Escape and close buttons are unchanged. `useBackdropDismiss` implements this for the file viewer, the sent version dialog, New nodes, Delete node and the mobile Workspace tools dialog; overlays that close on `mousedown`/`pointerdown` on the backdrop itself already ignore drags that start inside and keep their handlers. `dialogDragSelection.e2e.mjs` mounts those five components and drives real mouse drags, backdrop clicks, Escape and a touch tap.

## Integration

- `Sidebar` composes `SessionListCore`, `AgentCreationMenu`, `SidebarNavRow`, the Nodes menu and `GlobalUiSettingsMenu` to form the app's primary navigation surface; `CollapsedSidebar` is the desktop collapsed-state counterpart wired by `App.tsx` to the same session open/new-session callbacks.
- `ReasoningCard` and `ThreadLineButton` are used within chat message rendering to display collapsible AI thinking blocks.
- `ProcessingStatus` and `ImageParts` plug into the chat view to show session activity and inline images.
- `ContentHeader` is a generic layout primitive used across detail/settings pages.
- `SyntaxHighlightedText` uses `inferSimpleLanguage` for file-path language detection unless a `language` is given. Python and Ruby comments start with `#` (Python's `//` is floor division); other C-like languages keep `//` and `/* */`.

## Design Decisions

### D-webui-shared-select

[2026-11-23] User decision: every choice control in the WebUI is the shared `Select`; native selects next to our controls looked like a different design. With a fine pointer the trigger opens our drawn list; with a coarse primary pointer (`(pointer: coarse)`, the WebUI's existing touch check) the same trigger opens the system's native picker through a transparent native select over it. The closed state looks the same in both. The list reuses the context-menu placement, dismissal and surface rather than a separate popover mechanism, and renders into an open modal dialog when the trigger is inside one. No native `<select>` appears outside `Select.tsx`.

Controls in one toolbar row share a height. System toolbars (Sessions, Timers, Usage, Activity) use 36px: the toolbar Select, search and date inputs, and the Usage/Activity period segmented groups. The Tasks filter row uses 32px for its search, Agent Select, relationship button and view toggle.

### D-webui-menu-anchoring

[2026-12-10] User decision: scrolling and content updates never close a menu or popover. An open menu anchored to an element follows that element when it moves (any scroll, rows arriving above it, its own resize), placed and clamped into the viewport as at opening; a menu opened at a pointer position stays where it opened. Outside presses, Escape, viewport resize, focus moving into an embedded frame and choosing an item still close it. This replaces the 2026-08-14 rule that closed rect-anchored menus on any captured scroll (and `Select` when its trigger moved), which closed the Sidebar display menu during a streaming Chat and row menus when Sidebar rows arrived.

`useAnchorBox` (`menuPositioning.ts`) reads the trigger's box once per animation frame while open, because layout shifts without a scroll fire no event; a trigger that left the document or isn't displayed keeps its last box. It applies to every `ContextMenu` with an `anchor` (Sidebar display menus, Session row menus from the row button or keyboard, Sidebar mobile tools, Tasks and Setup mobile options, Nodes and MCP row menus, the composer send-options menu, the delivery-note menu, Workbench tab menus opened from the keyboard), to `Select` lists, to the System usage-pie popover and to the timeline usage panels ([D-webui-timeline-usage-panels](./webui-chat-timeline.md#d-webui-timeline-usage-panels)). `placeAnchoredMenuVertically` takes `prefer: 'above'` for panels that open above their trigger. `mainHostMenuDismissal.e2e.mjs` covers the Sidebar menus during a streaming turn and row changes, and the remaining dismissals.

### D-runtime-busy-indicators

[2026-10-01] Normal and Detailed Session rows and the collapsed rail retain their outlined busy ring. Waiting stays a static warning-colored dot in these navigation surfaces; unread completion remains an independent accent dot. Queue-only/idle states do not acquire a busy ring. Timeline poses, semantic colors and explicit operation labels follow [Session runtime presentation](../threads/session-runtime-presentation.md).

`RuntimeBusySpinner` uses CSS transform rotation with a one-second cycle and `steps(20, end)` for 20 visible angle changes per second. Reduced motion disables rotation while retaining the ring. This scopes the stepped animation to runtime activity without changing unrelated loading spinners or adding timers; it does not measure power consumption or guarantee compositor frame scheduling.

Conversation and Detailed use the same explicit runtime facts and details under [Session runtime presentation](../threads/session-runtime-presentation.md).

Mobile header geometry and fallback behavior follow the [mobile shell contract](../threads/webui-mobile-shell.md). Runtime rows no longer own Stop; see [composer running action](./webui-chat-composer.md#d-composer-running-action).

[2026-11-03, user decision] With `directCreate` (Sidebar toolbar and mobile Session list), the trigger creates a Session directly in `main` when the Agent registry is exactly `main` and the Setup status reports no alternative runtime; a split options control beside it (`New session options`, following the Code/Terminal row pattern) opens the full New session dialog, so Agent choice, Agent creation, Session ID and runtime stay reachable. Until the status check confirms no alternative runtime, and whenever a second Agent exists or Claude Code is available, `+` opens the dialog as before and no options control is shown. A failed direct creation opens the dialog with the error. Other reuse sites keep the dialog-only trigger.

`AgentCreationMenu` includes a creation-only runtime selector (Foxwarm, Claude Code, then the configured [ACP runtimes](./session-acp-runtime.md) by label, each disabled while unavailable), reset to Foxwarm when opening a new Session dialog. It fetches the authenticated Setup status capability on each entry into New Session using the deployment-relative API path. External runtimes are disabled until this opening's check reports them available, so checking, unavailable, failed requests and missing capability data all show the same concise "unavailable" option. [2026-11-02, user decision] The dialog shows no checking text or explanation (not even in a tooltip): asynchronous status must not change the centred dialog's height and move controls under a pointer. Returning from New agent preserves the draft but rechecks availability, and a selected unavailable runtime disables submission and shows as the unavailable option. No poll or launch probe runs in the browser. All reuse sites share this behavior. The existing creation callbacks carry its optional third argument through Main, embedded and architecture views. The body helper omits the default runtime and blank name; [external runtime behavior](./session-claude-runtime.md) owns server validation and model/login authority.
