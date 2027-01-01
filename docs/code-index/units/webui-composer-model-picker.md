# Unit: webui-composer-model-picker

Files: packages/webui/src/components/ModelPicker.tsx, packages/webui/src/components/AcpModelPicker.tsx, packages/webui/test/mainHostAcpControls.e2e.mjs, packages/webui/test/fixtures/acp-agent.mjs, packages/webui/src/components/modelFilter.ts, packages/webui/test/mainHostModelPicker.e2e.mjs, packages/webui/src/components/RuntimeSwitch.tsx, packages/webui/src/components/RuntimeSwitchDialog.tsx, packages/webui/src/runtimeSwitch.ts, packages/webui/test/mainHostRuntimeSwitch.e2e.mjs

Split from [webui-chat-composer](./webui-chat-composer.md), which hosts the picker in the composer toolbar.

## Purpose

For external Sessions, `AcpModelPicker` replaces the Foxwarm model/effort picker in administrator Chat. It shows the runtime and reported model until [ACP options or usage](./session-acp-runtime.md#model-and-usage-controls) become available. Its anchored panel uses the shared `Select`, separates the observed values from the next run's settings, and keeps removing an override available even if its choice disappears. The confirmed model's effort menu stays usable after pinning and for correcting an unavailable choice before Continue. After Clear, a saved choice is flagged unavailable only once the runtime has supplied fresh options, including an empty list. It shows the reported context pair, cumulative estimate with unit and optional counts for the last completed turn. Business-tool Node selection stays separate. `mainHostAcpControls.e2e.mjs` covers live updates, scoped identity exclusion, selection across a Main restart and narrow touch layout.

The Foxwarm model and effort picker of the composer (and Setup), with its current and future-child columns.

## Key Exports

- `ModelOption` — type describing a selectable model plus allowed/default effort capability metadata
- `filterModelOptions` / `formatModelLabel` / `resolveModelTriggerDisplayName` / `formatVirtualModelDetail` — exact natural-text filtering plus trigger and virtual-route presentation for model candidates

## Function Index

| Function | Lines (approx) | Description (one phrase) |
|----------|------|-------------|
| `formatModelLabel(option, defaultModelKey)` | ~67 | Formats a model option label with default indicator |
| `resolveModelTriggerDisplayName(key, options)` | modelFilter.ts | Qualifies a concrete trigger label only when its exact actual model ID exists under another provider; a virtual route or string alias (`providerType: "alias"`) is named by its own key |
| `formatVirtualModelDetail(option)` | modelFilter.ts | Formats a string alias's target or ordered session-hash or failover targets for option-row secondary text |
| `filterModelOptions(options, query, defaultModelKey?)` | modelFilter.ts | Case-insensitive visible-label/id substring filter that preserves server order |
| `ModelSelector` | ModelPicker.tsx | Builds the current and future-child columns from the Session and cached model catalog |
| `updatePopupPosition()` | ~97–120 | Calculates fixed positioning for the model selector popup |
| `ModelPicker` | ModelPicker.tsx | Shared trigger, popup, filters, grouped choices and optional effort controls for Chat and Setup |
| `EffortRangeControl` | ModelPicker.tsx | Changes a column’s override or restores its automatic policy |
| `renderCheckbox(checked, label)` | ~150 | Renders a styled checkbox indicator |
| `renderOptionRow` | ModelPicker.tsx | Renders a model or automatic-policy row in either column |
| `RuntimeSwitchProvider` | RuntimeSwitch.tsx | Wraps the Chat composer; owns the available runtimes, the runtime menu and the confirmation dialog |
| `RuntimeSwitchEntry` | RuntimeSwitch.tsx | The picker footer's button naming the current runtime |
| `buildRuntimeSwitchMenu` | runtimeSwitch.ts | Available alternatives and blockers for [runtime switching](../behaviors/sessions-and-agents.md#switch-the-runtime-of-an-existing-session) |
| `RuntimeSwitchDialog` | RuntimeSwitchDialog.tsx | Previews and confirms the change with the returned history stamps |

## Behavior

- Chat passes the optional `compactModelSelector` layout band to the portaled picker: compact explicit-child pickers stack their current/child columns and prefer 360px, while wide ones prefer 720px. Viewport/anchor geometry still clamps fixed positioning; `useAnchorBox` tracks the trigger through pane resizes and content shifts. Standalone composer callers that omit the band retain viewport-responsive defaults. The child-model trigger's text follows the owning Chat container at 420px. Canonical boundary: [D-chat-container-layout](./webui-chat.md#d-chat-container-layout).
- Model selector renders as a portal-based fixed popup with outside-click and Escape dismissal. Opening computes the fixed geometry before mounting the portal and focuses the filter with `preventScroll`, so the popup never enters body flow or moves page/composer scroll while waiting for an effect-time reposition. Later resizes and anchor movement retain the same boundary-aware positioning.
- The model selector uses dialog focus semantics: every open clears and focuses its filter input, while Escape and an outside press return focus to the trigger before the pointer target takes focus. History navigation and hiding the containing view dismiss without reactivating that view. In the console component treatment, that filter focus uses only the manifest's accent focus treatment and explicitly replaces the default blue ring/shadow.
- Current and configured-child summaries are content inside one shrinkable, focusable model-picker trigger. Its full width, including the gap between summaries, shares one hover/focus treatment and toggles the same popup by mouse or keyboard. Opening initially focuses the current filter; child models and effort remain independently selectable inside the popup. Escape returns focus to the one trigger.
- Pending model or effort saves keep the model selector mounted and its geometry stable while disabling mutations. Focus restoration uses `preventScroll`; a layout effect updates an open popup before paint when its geometry inputs change.
- The filter performs a case-insensitive substring match against each candidate's currently visible label and model id without fuzzy reordering. The default/follow row and the server's option order/current/child semantics remain unchanged.
- Concrete trigger labels retain configured display labels and stay short when their configured `modelId` is unique. When that same non-empty ID occurs under another provider in the full unfiltered option set, current and child triggers prepend their backend-supplied provider key; slash-containing model IDs are compared intact rather than parsed from display keys. Provider-grouped concrete rows remain short. Virtual rows show ordered secondary routing text in both columns: a one-target `session-hash` alias shows only its canonical target, while multi-target `session-hash` and `failover` show their strategy prefix and ordered targets with truncation plus the full native tooltip. This is configuration metadata, not the dynamic selected leaf or health state.
- Enter in the filter selects the current model only when exactly one actual candidate remains, reusing the existing current-model callback and closing the popup. Zero/multiple candidates and IME composition Enter are no-ops.
- Opening the model popup reuses the page-lifetime `/api/models` result already requested by Chat; it does not refresh the endpoint. Successful same-context Models saves and the footer’s explicit Refresh action update that shared result without reloading; opening the picker itself never invokes Refresh. Canonical cache scope: [D-webui-model-settings-navigation](../modules/webui.md#d-webui-model-settings-navigation). The footer's icon-only, labeled Configure Models button delegates to App rather than changing location itself. The fixed popup targets 360px with only the current column, 720px with a child column, clamps to the viewport, and stacks its two columns on narrow viewports. [2026-12-19] Its height fits its lists (measured unfiltered, so filtering doesn't move it); the child column is titled Child defaults, like its button; provider headings are captions under a rule. Child-column visibility follows [D-composer-child-policy-column](#d-composer-child-policy-column).
- The trigger shows the effective current effort and shows the future-child pair when either a child model or child effort override exists. It can use up to 30rem for long current/child labels, but its flex owner remains shrinkable and the labels ellipsize in narrow composers without creating horizontal overflow or hiding the Send control. Attachment/audio chips retain their own inner horizontal-scroll area instead of forcing the model trigger wider. Each popup column keeps its own filter, scrollable model rows, and effort footer. The selected effort labels remain compact while titles and accessibility descriptions retain complete effective-default/stale semantics. Each control is limited to the freshly loaded selected/effective model capability (falling back to the session projection); a virtual unset is per-leaf and a stale override stays visibly selected with the authoritative fallback until recovery. Canonical semantics: [D-model-routing-effort](../threads/model-routing.md#d-model-routing-effort).

## Design decisions

### D-composer-model-filter

The model popup provides a fresh autofocus filter on every open while reusing the page-lifetime model list. Filtering is an exact case-insensitive substring match over the current visible candidate label and id and preserves existing order/current/child/default behavior. Enter changes the current model and closes only when exactly one actual candidate remains; zero, multiple, and IME-composition Enter never select. Configure Models remains the same accessible Setup action but is displayed as an icon-only button immediately left of the width-filling filter.

### D-composer-unified-model-trigger

[2026-09-27] A configured child summary shares the current model trigger's one button, hover background, focus ring, hit area, and keyboard tab stop. Clicking anywhere in that button toggles the same popup and begins at the current-model filter. The configured child name and effort use their natural width while the composer has room; only actual width pressure truncates them. Do not retain a percentage max-width from the former sibling button inside the shared trigger. The combined trigger still shrinks within its 30rem owner without displacing Send, and the child keeps its tooltip and mobile icon behavior. The child column keeps independent filter, model, and effort controls inside the popup. Escape returns focus to the shared button, including after child-policy changes. Do not create a second clickable child pill just to change initial filter focus.

[2026-12-29, user decision; moved 2026-12-31] On a phone the model is named in the [Chat header](../threads/webui-mobile-shell.md#d-mobile-chat-header), not in the composer: `subject` gives the picker a one-line trigger with the Agent before the model. The name comes first: the Agent gives way before it, and it is cut at its start (`…opus-5-6`), since versions differ at the end. The effort stays in the accessible name. The choices open as a bottom sheet with the same list, effort and footer, the filter doesn't take the focus, and choosing a model closes it.

### D-composer-model-option-identity

Both picker columns reuse [Setup's bundled marks](./webui-setup-view.md#d-setup-models-brand-marks) and the existing [model list](./dotnet-webui-core.md#contract-and-side-effects). Group headings show the resolved service or a neutral server. Rows use `upstreamModelId` when supplied, otherwise `modelId`. A single-target alias or route looks up the leaf in the full list even when filtered out; other routes show a branch. `mainHostModelPicker.e2e.mjs` covers both columns, selection, filtering, narrow layout and custom endpoints.

[2026-09-22] The selector uses explicit `/api/models` `providerKey` and configured `modelId` metadata for cross-provider trigger disambiguation; it never reconstructs model identity by splitting a canonical key or display label. Compare the complete non-empty model ID, including its slashes, across the full unfiltered concrete option set, and qualify current/child trigger labels only when another provider owns the same ID. Preserve configured display labels after the provider qualifier. Virtual row secondary text comes only from the allowlisted strategy and ordered canonical targets already returned by the API: one-target `session-hash` renders as an alias target, multi-target `session-hash` and `failover` retain their strategy names. Do not present these targets as a live chosen leaf or route-health result.

### D-composer-model-effort-footer

[Rewritten 2026-12-19, user-approved UI review: the effort slider has a visible title] Each popup column ends with its own effort footer below its scrollable model list: a caption naming the control ("Reasoning effort"), then the follow-policy button, the stepped slider and the short resolved value. The caption is visual only; the slider keeps its own accessible name and value text. Do not reintroduce a model-by-effort matrix. Keep full default/virtual/stale meaning in control titles and accessibility descriptions. The controls intentionally use compact desktop typography but retain the global 16px anti-zoom size on true narrow/mobile viewports.

### D-composer-runtime-switch

[2026-12-30, user decision] Switching the runtime belongs in the composer's model picker, not the Session list's row menu: it is the same kind of choice as the model. The entry is secondary. It names the current runtime at the end of the picker's existing footer row, so it adds no height and leaves the model list, filter focus, Enter and keyboard order alone. Choosing it closes the picker and opens the shared `ContextMenu` at the same trigger (a bottom sheet on phones), with the runtimes as radio items; another runtime opens the confirmation dialog.

The place is the same for every runtime:

| Session | Shown in the picker's place | Entry |
| --- | --- | --- |
| Foxwarm | Model picker | End of its footer |
| External, with model options or usage | `AcpModelPicker` panel | Panel footer |
| External, nothing reported yet | Runtime and "Configured model" label | The label is a button that opens the runtime menu |

The entry is absent without an available alternative and for members. An external Session can always return to Foxwarm, so its entry doesn't wait for the list of runtimes. Simple mode has no model picker and so no entry. While the Session is busy, waiting or compacting, the menu still opens; the other runtimes are disabled and a note says why. The menu and dialog live in `RuntimeSwitchProvider`, above the pickers, because the switch replaces the picker they were opened from. After a switch, the new picker's trigger in the same pane takes the focus the old one lost. Without a trigger the pane's input takes it, except with a coarse pointer, where that would raise the keyboard. Focus the user has moved elsewhere stays there. `AcpModelPicker` and `NodePicker` are siblings and need distinct React keys, or the replaced picker stays on screen. `mainHostRuntimeSwitch.e2e.mjs` covers these cases.

### D-composer-child-policy-column

An explicit `childModelDefault` or `childEffortDefault` shows the child summary and child column on open. Otherwise the child column is available through Child defaults. When a [global child model](./model-configuration.md#session-defaults) exists, the first row uses that default and names its target. Otherwise it follows this Session. Clearing a selection restores the corresponding automatic policy; model and effort are independent. `/api/models` refreshes global preferences and option capabilities together after a Models save.

### D-composer-popup-geometry-and-hit-regions

[2026-08-12, updated 2026-09-27] The model selector is a fixed popup: 360px for current-only and 720px for independent current/child columns before viewport clamping. Compute fixed geometry before the portal becomes visible and use prevent-scroll filter focus rather than briefly mounting in body flow. On narrow viewports the child column stacks below current. Current and child summaries share one trigger button and hover/focus/hit region, while popup columns keep independent selection controls. True narrow/mobile filter controls retain 16px anti-zoom behavior. In the console component treatment, the focused model filter uses only the manifest-derived accent border/ring/glow rather than stacking the default blue focus treatment.
