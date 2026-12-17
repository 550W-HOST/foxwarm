# Unit: WebUI Models platform view

Files: packages/webui/src/components/PlatformModelsSection.tsx, packages/webui/src/platformUsage.ts, packages/webui/src/components/ModelKeysCard.tsx, packages/webui/test/setupPlatformModels.e2e.mjs
Secondary files: packages/webui/src/components/SetupView.tsx, packages/webui/src/components/ManagementCenter.tsx, packages/webui/src/management/offered.ts, packages/webui/src/i18n/en/platformModels.ts, packages/webui/src/i18n/zh-CN/platformModels.ts

## Purpose

Management › Models for a hosted tenant whose deployment supplies [platform models](./hosted-platform-models.md): a switch between the read-only platform catalog with its weekly budget and the tenant's own models file, which the [Setup view](./webui-setup-view.md) edits. Without a platform catalog (file mode, or a hosted deployment without one) none of this appears and Models is the Setup view's Overview / YAML pair alone.

## D-setup-models-platform-switch

[2026-12-17, user request] With a platform catalog, Models starts its content with the shared [segmented control](./webui-small-components.md) (the one Management › Sessions uses for List / Timeline): **Platform models** / **Your own models**.

- **Platform view**: the budget card, the **Available models** card and the default model and aliases card. Platform models are read-only.
- **Own view**: the providers card with Add provider, the default model and aliases card, "Also in this file", and the Overview / YAML pair in the section header. That pair concerns only the tenant's file, so it shows only in this view.
- The platform view comes first. The last choice is browser-local (`foxwarm_models_source_v1`, `useModelsSource`), like other WebUI view choices, and also kept in page memory so the switch works when storage refuses the write. Settings search opens the matching half, also while the catalog answer is still pending: Platform models opens the platform view; Add provider and Models YAML open the own view.
- **Default model and aliases** (`ModelKeysCard`) is a tenant setting in the own file whose targets include platform keys, so both views show it. A platform-only user reaches it without visiting the own view. With platform models its default picker starts with **Platform default** (no `default:` in the tenant file). Its own choices come from the current YAML; a `/effective` preview only labels them while it was computed from exactly that text (`modelKeyChoices`), so a renamed or removed own model is never offered or saved.
- **Draft**: the switch unmounts no draft owner. The YAML text, its editor and undo history stay mounted, and [draft protection](./webui-setup-view.md#d-setup-save-feedback) is unchanged. The own view always shows the Save footer. The platform view shows it once the draft differs from the saved file, or while a save is running or its result is shown, so Save stays reachable after a change made in either view.
- Models waits for both `/setup/status` and the `/platform-usage` answer (data, 404 or failure) before rendering its content, so a hosted tenant does not see its own models first and then switch.

**Consistency with the provider cards.** The platform view uses the same `max-w-5xl` column, `rounded-xl` cards with a header row, and table language as the provider cards: a sunken header row, `text-xs` cells, the name in `font-medium` with a 16px family mark beside its first line, the key below it in monospace `text-[11px]`, and the long-context rate line in the same secondary `text-[11px]` style. Platform rows show only the family mark, from the catalog key per [D-setup-models-brand-marks](./webui-setup-view.md#d-setup-models-brand-marks); platform connections show no service mark. Numeric columns (context, input, cached input, output) are right-aligned with tabular figures. Context and long-context thresholds use the own tables' token format (`272K`, `1M`) in every language. The budget card shows the spend against the budget, the reset time (`periodEnd` in the browser's time zone), a thin bar and a used-up notice. A budget of 0 reads as unavailable.

## Behavior

- Management shares `/platform-usage` (`useManagementOffers`) between search, the Models badge and this section. It loads on entry and again on a settings status refresh. 404 or a non-JSON answer means no catalog. Another failure shows one alert above the own models, without the switch. Forced first run never requests it.
- `readPlatformUsage` keeps each model's label, key, context limit, cached/input/output prices and one `longContext` band (threshold, input and output). Other pricing fields are tolerated and not shown. The tenant model sheet preserves explicit cache-write, tool and long-context charges when editing base rates.
- `models.platformNameCollisions` from the status lists the names the platform reserves. The own view shows them, since they concern the own file.
- Models needs no attention when the own file exists without placeholder keys, or, with no own file, when platform models have a nonzero budget. `oobe: false` without an own file starts an empty tenant draft. Platform keys are read-only destinations in model pickers; the provider and alias forms reserve their provider names. Turn errors from an exhausted budget use the ordinary LLM error rendering; the composer shows no budget line, since the error already names the reset time and a line would need its own polling per Chat.
- Strings are in the `platformModels` catalog area.

## Function index

- `PlatformModelsSection` — the platform view's budget card and read-only model card.
- `ModelKeysCard` — default model, advisor and aliases over the tenant file, with own and platform keys as targets; shown by both views and hidden while there is nothing to choose.
- `modelKeyChoices` (`setupModels.ts`) — the card's concrete choices: own models from the current YAML (labelled by a preview only for that text), then platform keys.
- `readPlatformUsage` / `loadPlatformUsage` — parse and load `/platform-usage`; `null` where the deployment has none.
- `useModelsSource` / `readModelsSource` / `writeModelsSource` — the browser-local platform/own choice, kept in step across windows.

## Verification

- `setupPlatformModels.e2e.mjs` mounts the leaf view against a mock API: the platform view first (switch labels, budget, local reset time, prices, long-context line, family marks with no service mark, no own-file controls or Save, the default picker's Platform default), the own view and its editor above Save, the remembered choice across reloads, a default change in the platform view that shows Save and carries over, removing a platform-only file's last alias (saves `providers: {}`, Add alias stays), an exhausted budget with reserved names in Chinese, 404 (no switch, attention badge), a zero budget and a failed load. `FOXWARM_E2E_SCREENSHOT_DIR` saves light and dark screenshots of both views, desktop and narrow, and of file mode.
- `mainHostModelsDraft.e2e.mjs` intercepts `/platform-usage` against a real Main server: the draft, Save and browser-unload protection across switches, a save from the platform view, and the remembered choice. `mainHostSetupModelsOverview.e2e.mjs` checks that file mode shows no switch.
