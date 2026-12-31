# Unit: webui-session-drag

Files: packages/webui/src/sessionListDrag.ts, packages/webui/test/mainHostSessionDrag.e2e.mjs
Secondary files: packages/webui/src/components/SessionListCore.tsx, packages/webui/src/components/dragAccessibility.ts, packages/webui/src/App.tsx, packages/webui/test/mainHostDragOverlay.e2e.mjs

## Purpose

Dragging Session rows out of the [Session list](./webui-session-list.md) into a pane, or onto another row to change the parent. Pane targets, tab drags and the shared overlay belong to the [workbench](./webui-workbench.md).

## Function Index

| Function | File | Description |
|---|---|---|
| `shouldEnableSessionListDrag(requested, primaryPointerCoarse)` | sessionListDrag.ts | Disables row drag affordances when the list opts out or the primary pointer is coarse |
| `useSessionListAutoScroll(dragging)` | sessionListDrag.ts | dnd-kit auto-scroll options for the workbench: when the list may scroll during a drag |
| `sessionRowAt(point)`, `isSessionRowInView(sessionId)` | sessionListDrag.ts | The Session whose row can be seen at a point, and whether a row can be seen in the list |
| `shouldActivateSessionListDrag(enabled, pointerType)` | sessionListDrag.ts | Lets only mouse pointer events activate the dnd-kit row sensor, preventing touch/pen swipe activation |

## Behavior

- Supports drag-and-drop via `@dnd-kit/core` for session reparenting and for opening sessions in workbench panes. The whole session row is draggable (no separate visible handle) while nested controls stop pointer propagation as needed. In `Tree` a row's middle band assigns a child, while the pointer is over the visible part of the list: a row scrolled out behind the sidebar's other parts takes no drop. Moving to the top level is only in the row menu ([D-session-drag-steady](#d-session-drag-steady)). `Flat` has no Sidebar drops. Screen readers hear moves by name (`dragAccessibility.ts`: the Session or tab name and the drop target such as "under …" or "to a new pane on the left"), never internal drag IDs. This is dnd-kit's pointer sensor, not native HTML `draggable`.
- The drag overlay is the row's own `SessionRowContent` (same density, title, Agent tag, status line/markers, and Detailed row field selection with non-interactive child summary) inside a card, built by `renderSession` and handed to `App` through the row's drag data. It carries no interactive disclosure button, menu button, New result dot, descendant marker or selection state, no `data-session-*` hooks, and is `aria-hidden` and pointer-transparent. The real row's DOM and hooks are unchanged. Successful drops settle this shared overlay in place while canceled or no-op drops keep the return animation; [workbench drag-and-drop](./webui-workbench.md) owns that overlay behavior.
- `dragEnabled={false}` keeps all normal selection/search/context-menu behavior but removes draggable row/drop affordances. The mobile full-page `SessionList` and Code's sidebar-only leaf use this because neither exposes a reliable row-drag workflow. `SessionListCore` also disables drag when `(pointer: coarse)` is the primary input and filters touch/pen activations even when drag remains enabled for a mouse.
- The list scroll container declares `touch-action: pan-y` (`touch-pan-y`), so vertical touch movement belongs to native scrolling from the start rather than briefly entering a drag overlay/state.
- Rows in the Pinned section take a dropped Session like any other row ([D-session-drag-pinned](#d-session-drag-pinned)). A pinned Session itself can be dragged into a pane but not reparented until it is unpinned.
- The row a Session was dropped on expands once the server has moved it, so the Session shows under its new parent. A refused move changes no row and shows the reason; the server also decides where the list can't, such as a descendant below rows that aren't loaded. If the user opens or closes that row while the server answers, their choice stands (`prepareOpen`).
- With groups, a drop onto another group's row is disabled, because it would look like a change of Agent or Node. Rows above the groups (Pinned, Needs your answer) belong to none and take a Session from any group; it keeps its Agent and Node, and its row names its Agent when that differs from the parent's.
- The row says that it can be dragged through dnd-kit's description (`workbench.drag.instructions`), for screen readers only. Its hover text is its name ([Session row](./webui-session-row.md)).

## Design Decisions

- [2026-07-20] Vertical touch scrolling in the mobile session list must never enter drag visuals/state. Disable row drag for the mobile/coarse-pointer UI and reject touch/pen drag activation while preserving desktop mouse drag; no long-press mobile drag.

### D-session-drag-steady

[2026-12-31] User decision: dragging a Session never moves the list by itself. The dashed box for moving a child to the top level is gone; it appeared above the list when a drag started, shrank the list and shifted its rows, and the row menu's Move to top level does the same. A row keeps the pointer cursor while pressed and takes the grabbing cursor once the drag starts (`data-fw-dragging`).

The same rule covers what else moved the list or acted unasked:

- **Scrolling.** The list scrolls during a drag only while the pointer is within its width and has moved about a row toward that edge; dnd-kit alone scrolled it for any drag at that height, also outside the sidebar. A drag that ends with its row out of view leaves the list where it is.
- **Drops.** Only the row that can be seen under the pointer takes a drop (`sessionRowAt`, a hit test that ignores the dragged row). Rows scrolled out of the list don't, although their boxes lie behind the toolbar and the areas below, and neither does a row under the [question hint](./webui-session-question-hint.md) that floats over the list.
- **Clicks.** A press opens the row unless it became a drag.

### D-session-drag-pinned

[2026-12-31] User decision, replacing the rule that pinned Sessions and the rows below them take no drop: an ordinary Session can be dropped on a pinned Session, or on a child shown under one, and becomes its child. The old rule kept the pin, a place in the list, from being mistaken for a real top-level parent. The drop doesn't depend on the pin: `POST /api/sessions/{id}/move` writes the target as the real `parentSessionId`, the pin flags stay as they are, and unpinning the parent keeps the child. Dropping on a descendant stays disabled, also for a descendant that is pinned and so not shown below its ancestor.

## Tests

`mainHostSessionDrag.e2e.mjs` drags with a real mouse and compares rows, list box and scroll position every frame, from the middle and both edges of the list; it also covers the cursor, scrolling at the edges, cancelled drags, drops over the toolbar, clicks and dropping on a row. A second test covers drops on pinned rows, grouped and not, and the rows' hover text. A third covers two drops in turn with the number of list requests, a refused move, a late answer and a drop on the question hint. `mainHostDragOverlay.e2e.mjs` covers how the overlay leaves.
