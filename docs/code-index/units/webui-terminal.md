# Unit: webui-terminal

Files: packages/webui/src/components/TerminalView.tsx, packages/webui/src/terminalInput.ts, packages/webui/src/components/TerminalVirtualKeyboard.tsx, packages/webui/src/components/TerminalVirtualKeyboard.css, packages/webui/src/terminalVirtualKeyboard.ts, packages/webui/src/terminalPinchZoom.ts, packages/webui/src/terminalTarget.ts, packages/webui/src/terminalShortcuts.ts, packages/webui/src/terminalRegistry.ts, packages/webui/src/components/TerminalList.tsx

## Purpose

Renders an interactive terminal session in the browser using xterm.js, connecting to a cwd-based backend terminal via WebSocket. It handles terminal creation/reuse, input/output streaming, resize events, lifecycle management, and the mobile-first Web/native/collapsed keyboard surface.

## Key Exports

- `default` (TerminalView) — React component for embedding a live terminal session
- `default` (TerminalVirtualKeyboard) — complete US-ASCII virtual keyboard bound to a public xterm input surface
- `encodeTerminalVirtualKey(...)` — pure VT sequence encoder for printable, editing, navigation, and F1-F12 keys
- `loadTerminalKeyboardMode(...)` — resolves persisted or pointer-aware default keyboard mode
- `terminalPinchFontSize(...)` — calculates baseline-relative, clamped mobile pinch font size
- `attachTerminalPinchZoom(...)` — installs and cleans up coalesced two-touch xterm zoom handling
- `loadTerminalFontSize(...)` / `persistTerminalFontSize(...)` — read and write the one global browser-local terminal font preference
- `terminalFontSizeShortcutDelta(...)` — recognizes desktop Ctrl plus physical Minus/Equal font steps
- `terminalShortcutAction(...)` / `attachTerminalUnloadGuard(...)` / `copyTerminalText(...)` — Terminal-owned physical shortcuts and the focused-terminal page-close prompt
- `parseTerminalRegistry(...)` / `requestTerminalKill(...)` / `terminalKillConfirmation(...)` — running-terminal list data and the shared kill request
- `default` (TerminalList) — running-terminal rows with open and kill actions, rendered in the Sidebar Nodes menu and the mobile Terminal tool
- `RunningTerminalCount` — the running-terminal count on the Sidebar Nodes button and the mobile Terminal tool

## Function Index

| Function | Location | Description (one phrase) |
|----------|---------------------|--------------------------|
| `TerminalView(props)` | TerminalView.tsx | Main component managing terminal lifecycle, WebSocket connection, and UI rendering |
| `useEffect` (xterm setup) | TerminalView.tsx | Initializes xterm.js Terminal instance, FitAddon, ResizeObserver, delayed/font-ready fit passes, and resize notification helper |
| `useEffect` (terminal connection) | TerminalView.tsx | Creates or reuses a terminal and replaces connection-local input listeners for each manual attempt |
| `attachTerminalInput(...)` / `replayTerminalBacklog(...)` | terminalInput.ts | Buffer input for one attach attempt and suppress terminal query replies while xterm parses replayed output |
| `start()` | TerminalView.tsx | Resolves the remembered or initial terminal ID through lookup/list/create and wires up the current WebSocket |
| `requestedTarget` (useMemo) | TerminalView.tsx | Normalizes the initial node and cwd into one terminal identity |
| `findTerminalForTarget(...)` | terminalTarget.ts | Finds only an exact normalized node/cwd match for reuse |
| `TerminalVirtualKeyboard(props)` | TerminalVirtualKeyboard.tsx | Renders fixed special keys and stable-height ABC/123/More pages with integrated mode controls |
| `TerminalKeyboardHeaderControl(props)` | TerminalVirtualKeyboard.tsx | Provides pane-local Web-keyboard re-entry while Native or Collapsed mode hides the body |
| `emitKey(...)` | TerminalVirtualKeyboard.tsx | Encodes a key against current public xterm modes and calls `term.input(..., true)` |
| `onPointerDown(...)` / `onPointerUp(...)` | TerminalVirtualKeyboard.tsx | Implements release-to-send, pointer cancellation, and bounded repeat gestures |
| `changeMode(...)` | TerminalVirtualKeyboard.tsx | Persists Web/native/collapsed mode and synchronously configures the xterm textarea |
| `encodeTerminalVirtualKey(...)` | terminalVirtualKeyboard.ts | Encodes printable/control/Alt and mode-aware VT special-key sequences |
| `nextShiftState(...)` | terminalVirtualKeyboard.ts | Applies one-shot, quick-double-tap lock, and unlock Shift transitions |
| `clampTerminalFontSize(...)` / `loadTerminalFontSize(...)` / `persistTerminalFontSize(...)` | terminalPinchZoom.ts | Owns the rounded 5–24px global localStorage preference boundary |
| `terminalPinchDistance(...)` / `terminalPinchFontSize(...)` | terminalPinchZoom.ts | Measures two touches and derives a rounded 5–24px size from the gesture baseline |
| `attachTerminalPinchZoom(...)` | terminalPinchZoom.ts | Handles standard two-touch events, coalesced option updates/refits, cancellation, and cleanup |
| `terminalFontSizeShortcutDelta(...)` | terminalPinchZoom.ts | Maps Ctrl plus physical Minus/Equal keydown events to one-pixel steps |
| `terminalShortcutAction(...)` | terminalShortcuts.ts | Maps a keydown to copy, native paste, word erase or font reset, or leaves it to xterm |
| `attachTerminalUnloadGuard(...)` | terminalShortcuts.ts | Registers `beforeunload` only while xterm's textarea has focus and the view is attached, off Apple platforms and outside Desktop hosts |
| `copyTerminalText(...)` | terminalShortcuts.ts | Copies through the browser copy command, falling back to the Clipboard API |
| `parseTerminalRegistry(...)` / `terminalShellName(...)` | terminalRegistry.ts | Normalize `/terminals` rows and format list details; the row age uses `formatAge` ([WebUI i18n](./webui-i18n.md)) |
| `requestTerminalKill(...)` | terminalRegistry.ts | Sends the terminal DELETE; an already missing terminal counts as ended |
| `TerminalList(props)` | TerminalList.tsx | Renders running terminals (cwd, Node, PID, shell, age, Open badge) with always-visible kill controls |
| `RunningTerminalCount(props)` | TerminalList.tsx | Muted count of running terminals for a Terminal entry; nothing at zero or before the first list |
| `startNewTerminal()` / `killTerminal()` | TerminalView.tsx | Closed-state New terminal action and the confirmed header kill |

## Dependencies

- `../config` — `API_BASE_PATH`, `makeWebSocketUrl` (server endpoint configuration)
- `@xterm/xterm` public `input`, `paste`, `textarea`, `modes`, `options.fontSize`, selection, focus, and blur APIs

## Behavior

- On mount, creates an xterm.js Terminal with a FitAddon and the active theme variant's generated xterm palette, then attaches a ResizeObserver to auto-fit and send resize messages over WebSocket. Initial/font-ready/window resize fit passes are repeated so the PTY dimensions converge after fonts and pane layout settle.
- Subscribes to the shared theme runtime and updates the live xterm palette in place when theme family, color mode, or system mode changes. Palette adaptation is owned by [webui-theme-system](./webui-theme-system.md).
- On mount, resolves a terminal ID by: checking an explicit `initialTerminalId`, listing existing terminals for exact normalized node-and-cwd reuse, or creating a new one via POST with the requested `nodeId`, `cwd`, `cols`, and `rows`. It never substitutes `master` for a valid requested remote node.
- A remembered or initial terminal ID whose lookup returns 404 is a terminal that ended: the view shows the closed state with `[terminal is no longer running]` and creates nothing. Other lookup failures are errors with Reconnect. In any closed state, the header's New terminal action clears the remembered ID and creates a fresh PTY for the same Node and cwd in the same view; it does not show the Disconnected notice.
- While a terminal is attached, the header's Kill control (right side, before pane controls; 28px on coarse pointers) confirms with `terminalKillConfirmation`, sends the DELETE and reports `onTerminalKilled`. App closes the tab; a popup leaf keeps the view, which then shows the PTY exit. `onTerminalClosed` reports the exit code of a PTY exit observed while attached.
- Opens a WebSocket to `/terminals/stream`, forwarding user keystrokes and xterm binary-input events as `input` messages and writing received `output` data to xterm.
- User input enters through xterm. Virtual keys call public `term.input(encoded, true)` and paste calls public `term.paste(text)`; the keyboard does not call backend APIs or xterm private members.
- Uses the browser WebSocket implementation, which automatically answers the server's protocol-level keepalive pings; no application-level ping/pong message handling is needed.
- Handles `ready` (with backlog replay), `output`, `exit`, and `error` WebSocket message types, updating component status accordingly.
- Unexpected WebSocket closure marks the view disconnected without clearing its PID/node metadata or calling the PTY-exit callbacks. A compact red Disconnected label and Reconnect action follow the PID in the existing wrapping header; connected views add neither. The action remains disabled while reconnecting and becomes available again after failure.
- Reconnect is manual. It keeps xterm, looks up the remembered terminal ID (including one created in this view), fences stale socket events and replay callbacks, and restores resize forwarding. PTY exit and unmount do not start reconnect.
- From attach or Reconnect, the view buffers xterm `onData` and `onBinary` through lookup, creation, socket setup and backlog replay. After xterm parses the `ready` backlog it sends queued input in order, then forwards live input. Replies to historical terminal queries are suppressed during parsing; keys typed while the write is scheduled are retained.
- Each attempt holds up to 16,384 UTF-16 code units. Overflow discards the whole batch, ignores further input until ready, and asks the user to retype it. Attach failure, PTY exit and detach discard pending input. Typing while Disconnected before clicking Reconnect is ignored, so a later attach cannot execute an abandoned command.
- Invokes callbacks (`onTerminalReady`, `onTerminalClosed`, `onSessionsChanged`) at appropriate lifecycle points.
- Cleans up WebSocket, xterm instance, and ResizeObserver on unmount or session change.
- On coarse-pointer devices with no saved preference, defaults to the Web keyboard; on fine-pointer desktops, defaults collapsed so the physical keyboard remains normal. The explicit Web/native/collapsed choice is browser-local and persists under `foxwarm.terminalKeyboard.mode`.
- Web mode makes xterm's textarea read-only with `inputmode=none` so tapping the terminal does not summon the mobile IME or native form accessory bar. Native mode restores the textarea and focuses it synchronously from the integrated bottom-row control. Native and Collapsed modes hide the keyboard body and expose one compact keyboard icon in the existing terminal header; on fine-pointer desktops, Collapsed mode leaves the textarea's normal input behavior intact.
- The fixed special bar contains Esc, Tab, one-shot Ctrl/Alt, arrows, and More. ABC and 123 pages use four familiar phone-keyboard rows; their bottom row is page switch, Native, Space, Collapse, Enter. Shift is one-shot or double-tap locked and changes visible labels. More replaces the body at the same height with three rows containing Home/End/PgUp/PgDn, Insert/Delete, Copy/Paste, and F1-F12 plus the same bottom controls, whose page key returns to More's source page.
- Pointer keys send only on valid release. Backspace, Delete, arrows, and PgUp/PgDn instead begin after a 350 ms hold and repeat every 60 ms, with one-shot modifiers retained for the gesture and consumed only when it ends. Drag-out, pointer cancellation, lost capture, reset, and unmount stop the gesture without a release send.
- Copy writes the current nonempty xterm selection and gives concise inline feedback when unavailable; paste reads the Clipboard API and uses `term.paste` without consuming modifiers. No textarea fallback is created.
- The keyboard is a flex child of the terminal pane, so its fixed body and integrated safe-area bottom row naturally participate in ResizeObserver/FitAddon refits. In Native mode, the header re-entry control compares its stable, untransformed anchor bottom with the `visualViewport` visible bottom and moves only by their local overlap; visual-viewport, window, and anchor resizes recompute it so split panes do not inherit a global full-keyboard translation.
- The keyboard's visual hierarchy is neutral and iOS-inspired rather than literal: warm-gray wells, light character keys, darker utility/modifier/page keys, restrained radius/shadow/spacing, neutral pressed and modifier states, and charcoal/gray dark-mode equivalents. Terminal keyboard controls do not use blue accents.
- Each newly created browser Terminal loads one global browser-local font preference from `foxwarm.terminal.fontSize`; absent or invalid data falls back to 14px, finite values are rounded to 0.5px and clamped to 5–24px. Pinch and desktop shortcut changes update the active Terminal and this one localStorage key. Already-mounted sibling terminals intentionally keep their current size until recreated; there is no same-window synchronization event or per-terminal/node/tab preference.
- Two-touch pinch gestures attached only to the xterm host scale from the gesture's starting distance and font size, round to 0.5px steps, and clamp to 5–24px. Effective changes persist, write public `term.options.fontSize`, then use the existing FitAddon/PTY resize notifier at most once per animation frame. One-touch events are untouched; an active pinch prevents browser defaults and stops propagation before xterm's document-level touch gesture handling, including its terminating event, so pinch translation cannot scroll/select or leave stale tap state. Touch-count changes, cancellation, remount, and unmount clear pending work.
- While xterm owns a physical keydown, Ctrl plus physical Minus decreases the active terminal by 1px and Ctrl plus physical Equal increases it by 1px. These events prevent browser zoom and return false from xterm's public custom-key handler so no keystroke/control byte reaches the PTY. Effective changes persist and use the normal fit/resize path; min/max repeats remain consumed but perform no redundant option write, refit, storage write, or synchronization.
- Ctrl+0 resets the terminal font to 14px through the same path. Off Apple platforms, Ctrl+C with an xterm selection copies it and clears the selection, so the next Ctrl+C sends ^C; Ctrl+Shift+C copies (and keeps Chromium's inspector shortcut away) and Ctrl+Shift+V is left to the browser, whose paste event reaches xterm's own paste listener without a clipboard permission. Ctrl+Backspace sends ^W, the VS Code mapping, because browsers keep Ctrl+W. Ctrl+V stays ^V and macOS keeps Cmd for copy/paste. Copy uses the browser copy command with a document capture listener, so it works on plain-HTTP origins, and falls back to the Clipboard API.
- Browsers close the page on Ctrl+W without delivering the key. Off Apple platforms and outside the Desktop hosts (which deliver Ctrl+W to the page like any key), a `beforeunload` listener is registered only while xterm's textarea has focus and the view is attached, so the browser asks before Ctrl+W, close or reload leaves a focused terminal; blurring the terminal removes it. Automation that reloads after typing into a terminal blurs it first.

## Running-terminal list

`TerminalList` renders in the [Sidebar Nodes menu](./webui-sidebar-navigation.md#d-sidebar-navigation) and, below the new-terminal form, in the mobile Terminal tool dialog (`CreateTabButton` `terminalList`). App supplies the registry, refreshed whenever the menu or dialog opens and after this window's lifecycle events (create, PTY exit, kills). Terminals that start or end elsewhere (another window or device, a detached shell exiting) have no event source, so App also refreshes every 30 seconds and when the page becomes visible again, skipping hidden pages; a sequence number keeps an older response from overwriting a newer one. There is no new backend route. Rows are newest first and show the cwd (truncated from the start), Node, PID, shell name and age, plus an Open badge for terminals a tab of this window shows. Selecting a row opens or focuses that terminal's single tab through the ordinary terminal placement and closes the menu or dialog. Each row's always-visible kill control (44px on coarse pointers) confirms and kills; the list stays open. Lifecycle contract: [D-code-terminal-lifecycle](../threads/code-integration.md#d-code-terminal-lifecycle).

**Directly requested (2026-11-22; moved 2026-12-03).** The Sidebar Nodes button shows the number of running terminals after its icon (`RunningTerminalCount` as the `SidebarNavRow` entry's `trailing`), styled like the Session group counts and hidden at zero, so the count is visible without opening the menu; the rail Nodes button shows it as a corner badge. The mobile Workspace tools menu shows the same count on its Terminal item; the dialog's list heading keeps its own `· N`.

## Integration

- Communicates with the backend terminal service via REST (`/terminals` CRUD) and WebSocket (`/terminals/stream`).
- Accepts callbacks from a parent component to signal terminal readiness, PTY exit with its code, header kill, and terminal list changes.
- No longer provides a workspace opener button; terminal stays independent after the WebUI workspace feature removal.
- Designed to be embedded in the WebUI workbench shell; chat/session context may provide an initial node and cwd, but backend terminal creation no longer receives or stores a session id.

## Design Decisions

- [2026-07-09] WebUI terminal callers were updated to stop passing/depending on `sessionId`; persisted legacy terminal tab fields such as `contextSessionId` are tolerated as extra stored data but are ignored by current terminal logic.
- **[2026-10-16] Terminal disconnection feedback belongs after the PID in the existing header.** Show red Disconnected text and a small manual Reconnect button, not another banner or toast. While this action is offered or pending, omit the usual gray status field to avoid duplicate connection feedback. Connected terminals add no notice; ordinary initial connection, connected, and PTY-closed states retain their status field. Preserve the existing header's compact dimensions, narrow wrapping, pane dragging, Collapse-without-delete, and ordinary Close lifecycle.
- <a id="d-webui-terminal-mobile-virtual-keyboard"></a> **[2026-08-18] Mobile terminal input uses a complete WebUI-rendered US-ASCII keyboard rather than a special-key-only bar.** Its immutable contract is a fixed Esc/Tab/Ctrl/Alt/`← ↓ ↑ →`/More bar with no Shift; exactly three stable-height ABC, 123, and More bodies; one-shot Ctrl/Alt and one-shot-or-double-lock Shift; and release-to-send with bounded repeat only for Backspace/Delete/arrows/PgUp/PgDn. ABC/123 integrate page switch, Native, Space, Collapse, and Enter in the safe-area bottom row; More uses three content rows plus the same controls and returns to its source page. There is no separate footer. Native/Collapsed re-entry is one compact, pane-local keyboard icon in the terminal header. The neutral iOS-inspired hierarchy uses enlarged QWERTY labels and Backspace icon, slightly roomier row spacing with minimal non-safe-area bottom padding, extra Shift/Z and M/Backspace separation, a roughly 1.5x-wider Enter balanced by a narrower Space, darker utility keys, neutral dark-mode equivalents, and no blue accents. Web mode suppresses the native mobile textarea keyboard without `disableStdin`; Native restores and synchronously focuses it. Virtual input must stay on supported xterm public APIs and the existing `onData` WebSocket pipeline, with pure tested VT encoding and no private xterm members, new backend protocol, configurable layouts, macros, extra pages, CJK Web keyboard, haptics, gestures, or Kitty protocol in V1.
- <a id="d-webui-terminal-shortcuts"></a> **[2026-11-21, user] Terminal shortcuts follow desktop terminal conventions off macOS.** Ctrl+W asks before the page closes while a terminal has focus (browsers do not let the page cancel it); Ctrl+C copies when there is a selection and otherwise sends ^C; Ctrl+Shift+C/V copy and paste. macOS (Cmd) behavior is unchanged. Ctrl+Backspace and Ctrl+0 are implementation additions consistent with VS Code.
- <a id="d-webui-terminal-mobile-pinch"></a> **[2026-08-18] Terminal font size uses one global browser-local preference shared by mobile pinch and desktop Ctrl shortcuts.** Each newly created Terminal loads `foxwarm.terminal.fontSize`, with 14px as the absent/invalid fallback and a rounded 5–24px range. Changes affect only the active mounted Terminal and update that one localStorage key; already-open sibling terminals intentionally do not synchronize and will load the preference only when recreated. Mobile zoom uses standard two-touch events and public xterm `options.fontSize`, derives every update from the gesture's starting distance and font size to avoid cumulative drift, and coalesces changes before the existing FitAddon and PTY resize path. One-finger terminal scroll/selection and virtual-keyboard gestures remain unchanged; active-pinch events and their terminator are contained before xterm's document gesture handling. While xterm owns the keyboard event, Ctrl plus physical Minus/Equal applies a 1px decrement/increment, prevents browser zoom, and suppresses PTY input. Bounds consume the shortcut without redundant writes, refits, or persistence. There is no backend/session state, per-terminal preference, visible control, Ctrl+0, or Meta shortcut.

## Workbench header integration

Connection startup checks disposal before creating a missing PTY, so hiding or closing a pane during lookup cannot create a replacement after unmount. Desktop panel placement and distinct Collapse/Close semantics are governed by [D-workbench-terminal-panel](./webui-workbench.md#d-workbench-terminal-panel).

The normal sole-tab header controls and empty-header pane movement use [Single-tab headers](./webui-workbench.md#single-tab-headers). Standalone and embedded leaf roots retain their existing navigation and do not own Workbench tabs.

`workbenchPreview.e2e.mjs` exercises controlled socket drops, compact red after-PID placement at wide/narrow sizes, retry failure, stale events, remembered IDs for existing and newly created remote terminals, input held until manual reconnect completes, discarded disconnected input, backlog query suppression, resize recovery, and PTY exit. Resize recovery compares the reconnected narrow grid with the original fitted wide grid, then requires that exact wide grid on the current socket rather than assuming a fixed column count. Its existing collapse/Close and pane-movement cases cover the unchanged resource lifecycle.

`terminalInput.test.mjs` exercises delayed backlog parsing with xterm, live query replies, abandoned attempts and overflow.

`terminalList.e2e.mjs` drives the built App against a fixture registry: no automatic tabs, list rows and Open badges, open/focus of a single tab, detach-only Close with backlog reattachment, confirmed and dismissed kills from the list and header, the ended-terminal state with New terminal, exit-code tab handling, the copy/paste/^C/^W shortcuts through real Chromium key input and clipboard, the `beforeunload` guard (focused only; not on macOS or with a Desktop host frame; a real reload prompt), the touch-sized mobile list with the count on the Terminal tool, and the Nodes button count (shown without opening the list, updated by a local create, by a visibility refresh after terminals end elsewhere, singular label, hidden after the last kill). `terminalShortcuts.test.mjs` covers the shortcut and guard decisions and registry formatting.

`terminalPinchZoom.e2e.mjs` exercises the original pinch helper against real xterm instances with native Chromium touch input. Offscreen control hosts clip their unfitted screens, and each pinch verifies that both contact points hit the active terminal. The corpus covers baseline scaling, pinch containment against a control terminal, global preference reload, 5–24px bounds, desktop shortcut persistence and PTY-input suppression, and ordinary single-touch scrolling after pinch.
