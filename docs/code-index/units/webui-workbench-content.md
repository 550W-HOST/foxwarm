# Unit: WebUI Workbench content hosts

Files: packages/webui/src/components/WorkbenchContentHost.tsx, packages/webui/src/contentResize.ts
Secondary files: packages/webui/src/App.tsx, packages/webui/src/index.css, packages/webui/src/components/WorkbenchPane.tsx, packages/webui/src/components/Chat.tsx, packages/webui/src/components/VscodeWebFrameHost.tsx, packages/webui/src/components/HistorySearchView.tsx

## Purpose

Keeps tab content independent of the mutable pane/split tree while preserving existing semantic visibility and resource lifecycles. Layout, tabs, persistence, and DND actions remain in [Workbench](./webui-workbench.md); App decides content admission and projects the current pane callbacks.

## Exports and functions

- `WorkbenchContentProvider` owns one geometry manager and keeps its context beside the changing desktop/mobile shell in the same DND context.
- `WorkbenchContentSlot` registers the actual expanded pane rectangle without rendering its tab.
- `WorkbenchContentLayer` portals stable tab children to one fixed document-body target.
- `WorkbenchContentHost` supplies positioning, current-pane header/menu/focus/drop behavior, and tab error isolation around the real renderer.
- `ContentBeforeResizeContext` and `useContentBeforeResize` provide one leaf-local pre-resize callback and a query for applied host layout; independent popup/embedded leaves have no provider.

| Function | File | Description |
|----------|------|-------------|
| `createContentPositions()` | WorkbenchContentHost.tsx | Owns slot/host refs, one ResizeObserver, batched rectangle reads/style writes, and viewport/scroll events |
| `WorkbenchContentProvider(props)` | WorkbenchContentHost.tsx | Keeps geometry ownership stable across desktop/mobile branches and measures committed slot, host or `layout` changes before paint |
| `WorkbenchContentSlot(props)` | WorkbenchContentHost.tsx | Registers one expanded pane content rectangle without mounting the tab |
| `WorkbenchContentLayer(props)` | WorkbenchContentHost.tsx | Portals the stable content list to a fixed document-body target in the same DND context |
| `useContentBeforeResize(callback)` | contentResize.ts | Registers one mounted leaf's pre-resize capture and returns a layout-readiness query; independent leaf roots are immediately ready |
| `WorkbenchContentHost(props)` | WorkbenchContentHost.tsx | Positions one tab-keyed content instance and projects its current pane header/actions, focus, drop overlays, and boundary |

## Dependencies and integration

App builds one stable host per admitted tab, keyed by tab ID rather than pane ID. The shared geometry manager owns no layout or tab state. Pane chrome provides slots; the same `PaneDropTargets` component supplies expanded overlays in the positioned content region and collapsed/empty overlays in chrome. Sole-tab headers reuse `WorkbenchTabHeaderProvider`, `WorkbenchPaneToolbar`, and `useWorkbenchTabMenu`. `WorkbenchTabErrorBoundary` encloses the real content evaluator. Chat alone consumes the lightweight pre-resize callback to preserve its own viewport; Terminal retains its own sizing observer and Code retains App's per-Node bridge controllers.

### D-workbench-stable-content

**Derived design; adopted to satisfy [independent mounted/visible/running lifetimes](../behaviors/workbench-and-chat.md#mounted-visible-and-running-are-independent).** Stable content hosts preserve resource identity across layout changes. Positioning, resize hooks and clipping implement that continuity; they cannot redefine Chat reading intent or convert hide/collapse into Close.

[2026-10-13] Layout chrome and content instances have separate owners. App admits content by tab/layout/presentation facts, not by the availability of a DOM slot. Its tab-keyed content list has stable React ancestry beside the changing desktop/mobile shell inside the same DND context, with one fixed portal target. A visible tab therefore retains its component, DOM, subscriptions, loaded Timeline range/disclosures/scroll intent, draft, iframe browsing context, or Terminal attachment through splits, last-sibling normalization, cross-pane tab moves, and whole-pane docking. A temporary slot unregister/register only changes geometry; it is not Close or semantic hiding. Pane identity only updates projected props/context, never the content or error-boundary key.

[Mounted/visible/running behavior](../behaviors/workbench-and-chat.md#mounted-visible-and-running-are-independent) owns the per-surface lifetime table. App admission encodes semantic hiding separately from temporary slot loss, and releases Close/popout/preview instances through existing resource paths. Popup/embedded roots do not share the full host. Per-Node Code bridge ownership stays in App so an initial request can queue before lazy iframe creation.

A single geometry manager measures the fixed content-layer origin and every visible slot rectangle before writing any host style. Host coordinates are slot coordinates relative to that measured layer, not an assumed viewport origin of zero; this keeps the body portal aligned when keyboard/focus or viewport panning shifts the fixed-position origin. Width/height and pane-drop deltas retain their actual slot/pane measurements. The existing entry-point visual-viewport height/top-offset shell remains authoritative; content positioning adds no second offset policy, forced page scroll, focus loop, or gesture suppression. Layout commits and newly mounted drag overlays measure synchronously after their refs settle; shared ResizeObserver, viewport/visual-viewport resize, and captured scroll events coalesce continuous updates into a single animation frame. Changed-size detection compares the measured host and slot rectangles, not CSSOM dimension strings: fractional-pixel serialization must not rearm a viewport snapshot when layout did not resize. Hosts publish visible geometry only after assigning their slot dimensions; the leaf readiness query follows that same publication, so prepared Chat restoration cannot acknowledge a scroll write in an initially unpositioned host. Before changed-size writes, a lightweight leaf callback lets Chat capture and retain its local message anchor through its existing observer and width-band commit; new user scroll input cancels that correction. Geometry never enters App React state, recomputes split percentages, reparents an iframe, or polls per host. The host follows its actual pane-sized slot, including desktop corner clipping, so Chat retains its own width/container-query boundary. Hidden hosts are inert and pointer-disabled; the viewport layer's empty regions never intercept input. Pointer/focus entering content explicitly activates its current pane, including iframe focus; pane/Close/menu controls retain their own navigation rather than queuing an activation that undoes Collapse. Expanded pane drop overlays follow the measured whole-pane rectangle, including its tab strip, above a separately clipped content region; collapsed/empty targets remain in layout chrome. Both use the same existing pane IDs, sensors, collision rules, and DragOverlay. Iframe pointer events are disabled during dragging.

The tab-owned host supplies sole-tab header/menu callbacks and pane-movement eligibility for its current pane, and wraps the real renderer in a tab-keyed error boundary. Blank header drag targets belong to the existing pane DND path rather than content-focus navigation; their contract is [Whole-pane dragging](./webui-workbench.md#d-workbench-pane-drag). Moving a tab does not reset a failure; explicit Retry or a genuinely different tab instance does. Full-page dialogs owned by content portal themselves to the stable document-body target, outside the content-layer stacking context, so their backdrops also block Sidebar. Ordinary pane popovers keep their existing owners and the content layer stays below Sidebar. Shared theme tokens and pane-width queries remain unchanged. Iframe focus is checked once in a deferred animation frame after window blur, using current visible, non-inert hosts; disposal cancels the pending check and an already focused pane is not reactivated.

### D-workbench-content-measure-on-change

[2026-11-27] Synchronous positioning after an App commit runs only when that commit changed what places content: a slot, layer or host element, a host's pane or visibility, or App's `layout` value (pane tree, mobile shell and list, focused mobile pane, sidebar width and collapse, first run). Hosts re-register on every commit to refresh callbacks, so an unchanged registration only schedules the next-frame measurement. Size changes inside a slot still arrive through the ResizeObserver, and viewport changes through the resize/scroll listeners. Commits that only change tab content, such as a Session switch inside a pane, no longer force a layout of the new content before paint.

### D-workbench-uniform-content-clip

[2026-10-15] Desktop content slots use a uniform 9px radius for both single-tab and multi-tab panes. The existing slot-to-host projection and inherited inner overflow clip keep the same corners for Chat, Code, Terminal, and other content. Uniform corners avoid a reproduced animation-triggered compositing failure with non-uniform clipping on macOS Chromium; backdrop filters, animations, tab scrolling, content identity, and host geometry remain unchanged.

## Tests

- Actual App browser probes first reproduce the split regression on the prior layout-owned renderer (different Chat DOM plus another initialization history read), then assert stable Chat/Timeline DOM, loaded range, tool disclosure, draft, scroll intent, and uninterrupted logical session presence through split/normalization. The same lifecycle probe checks uniform slot, host, and inner clip corners before splitting, in the split layout, and after normalization. Existing cross-pane and whole-pane probes also check original Chat DOM and initialization reads. Terminal probes assert stable DOM/connection counts during resize/docking plus ordinary explicit DELETE; Code probes check iframe/window/load identity, drag pointer handling, lazy first visibility, initial queued file requests, Close/reopen, and desktop/mobile hiding. The boundary fixture mounts the real shared host and verifies failure/Retry after pane reassignment.
- A successful prepared-Chat App regression saves a native-wheel reading anchor, navigates through an existing away target, and requires the same row and pixel offset after the remounted host's first sizing and bounded catch-up.
- A native-scrollbar App regression uses ordinary fractional split dimensions, scrolls a reader naturally back to the tail, and requires the follow action to disappear. This prevents unchanged geometry from locking an old pre-resize anchor through later native scroll events.
- Actual App modal tests type a New task draft, hit its backdrop over Sidebar, and require no navigation/unmount or draft loss; a Chat attachment-information modal exercises the same Sidebar boundary. The Code focus probe clicks another pane then the iframe and requires the owning pane and route to activate; Firefox also exercises the deferred native-focus path.
- Fixtures serve the real built App with controlled HTTP/WebSocket responses and a real same-origin Code iframe; they do not replace the content components with mount counters.

Desktop navigation can temporarily make the source body inert while retaining it visibly; a delayed compact Opening indicator appears only for slower reads. A prepared target mounts with a short reduced-motion-aware opacity settle. This leaves slot geometry, tab keys and Code/Terminal resource ownership unchanged. See [Session navigation](../threads/webui-session-navigation.md).
