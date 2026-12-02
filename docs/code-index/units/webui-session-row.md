# Unit: webui-session-row

Files: packages/webui/src/components/SessionRowContent.tsx, packages/webui/src/sessionListDensity.ts, packages/webui/src/sessionListFields.ts, packages/webui/src/sessionNode.ts, packages/webui/test/sessionListDensity.test.mjs, packages/webui/test/sessionListFields.test.mjs, packages/webui/test/sessionListDensity.e2e.mjs

## Purpose

Owns Session row presentation across Normal (compact) and Detailed densities, including browser-local density and Detailed-row field preferences, status-line priority resolution, Node indicator formatting, and drag-overlay preview parity. List tree structure, grouping, bounded replay, context menus, and drag/drop live in [webui-session-list](./webui-session-list.md).

## Function Index

| Symbol | File | Summary |
| --- | --- | --- |
| `SessionRowContent(props)` | SessionRowContent.tsx | Title, Agent tag, status line/markers, and Detailed field line shared by real rows and the drag overlay (`preview`) without test hooks |
| `DetailedChildrenToggle(props)` | SessionRowContent.tsx | Detailed-row children disclosure: chevron plus optional `N children · K active` label, placed on the Field, Status or title line; non-interactive in the drag overlay |
| `useSessionListCompact()` / `loadSessionListCompact(storage?)` | sessionListDensity.ts | Browser-local Normal vs Detailed density preference (`foxwarm_session_list_compact_v1`), synchronized across tabs and mounted roots |
| `useSessionListDetailedFields()` / `loadSessionListDetailedFields(storage?)` | sessionListFields.ts | Browser-local Detailed-row Status toggle and field toggles (`foxwarm_session_list_detailed_fields_v1`), synchronized across tabs and mounted roots; options missing from a stored selection keep their defaults |
| `resolveDetailedRowStatus(session, now?)` | sessionListFields.ts | Priority-ordered Detailed status-line resolver (question/approval waiting → `llm-failed` → running/compacting/waiting → idle queued → muted `lastReplyExcerpt`) |
| `getResolvedSessionNodeId(session)` | sessionNode.ts | Effective Node resolution shared with Architecture: running tool `executionNode`, then session `currentNode`, then `master` |

## Behavior

- Normal (compact) rows render a single-line title, Agent tag, question badge, archived/unread/remote-node markers, descendant busy indicator, and canonical runtime status dot/spinner.
- Detailed rows render three fixed parts: Title line (with relative last-activity time via `formatRelativeTime` ([WebUI i18n](./webui-i18n.md))), Status line (fixed priority, shown by default and hideable with the `Status` toggle, omitted when empty), and Field line (user-selectable fields in fixed order, separated by `·`, truncated from the end at narrow widths, omitted when no enabled field has content). A row with children leads the Field line with its children control, otherwise the Status line, otherwise the title line ([D-webui-session-list-detailed-rows](#d-webui-session-list-detailed-rows)).
- Detailed rows are compact: 6px vertical padding, an 18px title line, 15px Status and Field lines (a three-line row is 60px in the default theme) and the 2px inter-row gap of Normal rows. Themes that set their own small-text line height (console treatment) may add a pixel per line. Tree connectors meet the middle of the title line (15px).
- The drag overlay renders the same `SessionRowContent` with `preview={true}`, preserving density, title, Agent tag, status line/markers, and Detailed field selection (with a non-interactive children summary) without `data-session-*` hooks.
- Both density and Detailed field preferences stay browser-local (no backend writes) and fall back to defaults on missing, malformed, or blocked `localStorage`.

## Design Decisions

### D-webui-session-list-density

[2026-09-15; updated 2026-09-25] Sidebar Normal density is the default single-line presentation with retained tree controls and accessible canonical runtime-status indicators in semantic theme colors; Detailed renders the multi-line layout ([D-webui-session-list-detailed-rows](#d-webui-session-list-detailed-rows)). The existing browser-local storage key (`foxwarm_session_list_compact_v1`) and explicit `true`/`false` meanings remain unchanged, while missing/invalid/unavailable storage selects Normal. Density changes presentation only: order, parent relationships, selection, unread attention, context menus, and mobile touch behavior keep their existing authority. `sessionListDensity.e2e.mjs` mounts the real list in an isolated synthetic browser fixture and covers defaults, persistence/synchronization, runtime states, shared Normal/Detailed/rail/timeline busy rings versus waiting/unread dots, stepped animation and reduced motion, themes, tree controls, search/order independence, row drop targets, and coarse-pointer affordances without live backend data.

### D-webui-session-list-detailed-rows

[2026-12-02] User decision. Detailed rows have three parts in fixed places, while Normal (compact) density is unchanged:

1. **Title line.** Title (retaining the Claude Code runtime label, unread dot and archived tag), question badge, Agent tag, and the relative last-activity time (`formatRelativeTime`) at the right end.
2. **Status line.** Always shown when it has content and not configurable, selecting the first applicable case: (a) a question or tool approval waiting on the user (using the existing attention label, or existing question text if present, without adding backend data); (b) `llm-failed` failure summary; (c) running, compacting, or waiting with the existing runtime indicator, live activity or summary, elapsed time from `busyStartedAt` while active, and `· N queued` when queued; (d) `N queued` while idle; (e) muted plain-text `lastReplyExcerpt` when idle, or omitted when absent.
3. **Field line.** User-selectable fields in fixed order, separated by `·` with no gap for hidden/absent fields and truncated from the end at narrow widths: model key (default on), Node name for every Node including `master` (default on), cwd (default off), cost (default on), running background commands (default off), children disclosure with busy count (default on), and Session ID (default off). `N msgs` and the separate Session ID line are removed.

[2026-12-03] User decision, refining the layout above:

- **Compact spacing.** Detailed rows use about 6px vertical padding, tight line heights and the Normal rows' inter-row gap (three-line row 60px instead of 84px in the default theme). Coarse-pointer and mobile-list touch targets (row menu button, Normal-row sizes) are unchanged.
- **Children control placement.** For a row with children, the children control is always the first item of the Field line, regardless of field order: a chevron that points right when collapsed and down when expanded, followed by `N children · K active` (`K active` in the accent colour) when the Children field is on. With the Children field off, the chevron alone leads the Field line (accessible label and title `Show N children` / `Hide children`, with `· K active` in the title). When no Field line renders, the chevron leads the Status line; when that is hidden or empty too, it leads the title line, and rows without children reserve the same 16px slot there while the list shows trees and both the Status line and every field are off, so titles stay aligned. Rows without children show no control.
- **Highlight.** Expansion is shown by the chevron direction alone: no persistent highlight after a mouse click, a subtle hover background, and an inset `focus-visible` ring that the truncating Field line cannot clip. The control inherits the line's font size and line height, because some themes size buttons separately. On coarse pointers, an absolutely positioned `::before` overlay gives it a 32×32px hit area centred on the chevron in every placement, without changing row height or layout and without reaching the row menu button; taps there toggle the branch rather than select the row (2026-12-03, coordinator addition). Normal (compact) rows keep their own disclosure column unchanged.
- **Status toggle.** The `Fields` submenu starts with a `Status` toggle (default on), separated from the fields by a divider and stored in the same browser-local selection; stored selections without the key keep the Status line on. With the Status line hidden, the title line shows the Normal rows' runtime indicator (busy ring, waiting dot, `llm-failed` danger dot) before the activity time, and question or approval attention keeps its title-line badge.

Field customization uses on/off checkboxes in fixed order inside the display-options `Fields` submenu, enabled only for Detailed density. Selection is stored browser-locally under `foxwarm_session_list_detailed_fields_v1` and synchronized across tabs and mounted roots without backend writes. The last reply excerpt is a single new nullable presentation column (`last_reply_excerpt`) in Main's `state/catalog.sqlite`, maintained on committed model replies (and lazily backfilled on demand when an owner loads history) with no bulk startup scan and no Session-list search indexing ([catalog schema](./session-catalog-schema.md)).

### D-webui-session-list-node-indicator

[2026-09-17; naming updated 2026-09-25; Detailed row updated 2026-12-02] Normal session rows show the remote-node indicator whenever their effective node is not `master`. Resolution is shared with the Architecture view through `packages/webui/src/sessionNode.ts` (`getResolvedSessionNodeId`): the running tool `executionNode` wins, then the session `currentNode`, then `master`. In Normal rows, the indicator is a muted thin-stroke server glyph carrying `data-session-node`, an accessible `Node: <id>` label, and the same tooltip; it renders nothing for `master` and reserves no space when absent, placed in the trailing indicator group after the pin/archive/unread items and before the descendant branch icon and own status indicator. In Detailed rows, Node is a selectable field (default on) in the Field line showing the resolved Node name for every Node, including `master` ([D-webui-session-list-detailed-rows](#d-webui-session-list-detailed-rows)). Because the tool node wins while a remote tool runs, the displayed Node can change for shared-runtime sessions during a turn.
