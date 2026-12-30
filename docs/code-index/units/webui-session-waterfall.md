# Unit: webui-session-waterfall

Files: packages/webui/src/sessionWaterfall.ts, packages/webui/src/components/SessionWaterfallView.tsx, packages/webui/src/components/SessionTimeline.tsx, packages/webui/src/i18n/en/waterfall.ts, packages/webui/src/i18n/zh-CN/waterfall.ts, packages/webui/test/sessionWaterfall.e2e.mjs, packages/webui/test/fixtures/waterfallData.mjs
Secondary files: packages/webui/src/sessionSequence.ts, packages/webui/src/components/useSequencePaging.ts, packages/webui/src/components/SystemView.tsx, packages/webui/src/index.css

## Purpose

Renders the Waterfall form of the Management Timeline defined by [D-session-waterfall-view](../threads/session-sequence-view.md#d-session-waterfall-view), over the pages and live updates of [`useSequencePaging`](./webui-session-sequence.md).

## Function index

| Symbol | Responsibility |
|---|---|
| `SessionTimeline` | Waterfall / Columns switch, remembered in `foxwarm.timeline.view`; the lazy entry `SystemView` loads |
| `buildWaterfallModel` | Sessions with their calls in time order, nested under the nearest shown ancestor; running work from runtime state; `partial` text left out |
| `isWork` | False for an approval wait, which every count, sum, running time and "slowest" leaves out |
| `buildTimeScale` | Time to pixel mapping: proportional segments and folded idle ones |
| `latestStretchStart` / `fittingSpan` | Where the latest stretch of work began, and the smallest zoom step that shows it |
| `timeTicks` | Clock-aligned ticks of the visible part |
| `waterfallItems` | Calls or groups of short calls for one Session, by scale only |
| `waterfallRows` | Session-only edge margin, visible call summaries and detail rows, explicit expansion by stable key over the default tree |
| `waterfallTotals` | Counts and sums with how many calls lack a token count or cost |
| `busyIntervals` / `intervalsMs` | Merged running time of a set of calls |
| `SessionWaterfallView` | Following, zoom, drag, older-page loading, row virtualization, both scroll anchors, keyboard, totals |
| `describe` / `Bars` | A row's icon, texts and figures, and its bars |

## Behavior

- Manual expansion belongs to the Management host’s timeline scope. Switching to Chat and returning restores the expanded rows without retaining live subscriptions.
- `sequenceCalls` combines the immutable first failure of a model request with the next event or incoming message in that Session after pages and live updates merge. A model response (including its first partial segment) immediately following within ten minutes is treated as recovery; the interval ends at that response. This bounds inferred work because the archive cannot distinguish a manual continuation from an automatic retry. All other failures get a short marker. Only a tail failure with current state `llm-failed` is labelled terminal. Failure markers count toward errors and calls but never missing usage or cost. Both timeline views use the same classification.

- One element scrolls both ways; the name cells and the axis are sticky. Bars, ticks and rows outside the visible part aren't rendered.
- Axis labels never cover each other: the current time's label starts at its line, clear of an idle stretch that ends there, and a tick keeps its label only with room for it before the next fold or the current time.
- A Session row always covers its own work and every visible descendant in the loaded time range and current filter. Expansion changes the rows below it. The bars and duration use the union of working intervals; the cost adds each visible call once, including parallel calls. The separate call summary under a parent draws only that Session's individual bars and gives its own duration and cost. Approval waits remain visible but are excluded from the composition, count, duration and cost. Short groups keep their full membership for expansion across the window edge.
- **Row figures:** placement uses the rendered width including the localized badge. A resize of the label (for example a theme font change) can move it before or onto the bar or back into the name cell.
- **Horizontal place:** while following, the end of the axis; otherwise the time in the middle of the window (or under the pointer when zooming) keeps its position while pages are prepended, folds change or the zoom changes. Project that anchor on the new scale before deriving rows so the first frame does not evict the vertical anchor.
- **Trimming:** back at the newest activity, distant pages are dropped only as far as the remaining ones still reach half a window beyond the point where older pages load (`trimOlder(covers)`), so trimming never causes a load. Columns passes no condition and keeps three pages.
- **No history yet:** when the first page is empty, the axis begins at the minute of the first activity that arrives.
- **Tokens** count as complete only when cached, input and output counts were all recorded; otherwise the recorded part is shown with "+", or nothing when that part is zero.
- **Vertical place:** a layout effect compares the rows before and after and adjusts the scroll position and a top spacer, both set directly on the elements in the same frame. Only a row that was in view can hold the place; when none of them remains, the position is limited to where the new rows are. At rest at the top while following, the tree simply starts at the top.
- Order is stable: child Sessions sort by when they were created, not by the oldest loaded call.
- Automatic loading of older pages stops after several pages that add no width and leaves "Load earlier activity": in the axis header, or on a phone as a button over the lower left of the rows.
- **Keyboard:** the tree grid keeps focus and names the current row with `aria-activedescendant`. Up, Down, Page Up, Page Down, Home and End move; Right and Left expand, collapse and step in or out; Space toggles; Enter opens; Shift with Left or Right moves through time; + and - zoom. Ctrl with the wheel zooms, and dragging the bars with a mouse moves through time.
- Running bars move unless reduced motion is requested.

## Tests

`approvalWaiting.test.mjs` covers approval waits in the model and the shared waiting state; `mainHostApprovalWaiting.e2e.mjs` follows a real held turn through the title, status bar, Session list, Management and the waterfall. `sessionWaterfall.e2e.mjs` runs the view over a fictional hour of work: rows entering and leaving with the row being read in place, figures never over a bar and a stub for every crossing bar at each step, the folded idle stretch, totals with a missing price, own and subtree cost, groups and virtualization, keyboard, live growth, a phone, the Connected filter, page trimming without repeated requests, incomplete token counts, moving from many rows to few, continuing to load on a phone, and a view opened without history. `FOXWARM_SCREENSHOT_DIR` saves screenshots.
